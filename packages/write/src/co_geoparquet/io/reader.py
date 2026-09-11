"""One GeoParquet source file, read through one object.

The read side was five free functions that each took a path and each re-opened
the file. Measured on one streaming line/polygon build: the footer was read
four times, the geometry column resolved three times, and four DuckDB
connections opened. `threads` and `memory_limit` threaded through every one of
those signatures because each connection was built separately.

Holding the file once makes all of that structural rather than remembered: the
geometry column is resolved in `__init__`, the connection is created on first
use and reused, and the CRS is checked from the footer metadata in `__init__`
too - before any row data is read, so it covers every build, not just the ones
that happen to decode geometry along the way.
"""
import numpy as np
import pyarrow.parquet as pq

from .duckdb import connect as _connect
from .geometry import GeoArrowGeometry
from .geoparquet import _check_crs, geometry_column_of
from .sidecar import feature_metadata


class GeoParquetReader:
    """A GeoParquet file: its identity, its connection, and the scans over it.

    Construct one per source file and let it live as long as the build. It is a
    context manager; `close()` releases the DuckDB connection, and a reader that
    was only asked for `schema` or `geometry_column` never opened one.
    """

    def __init__(self, path, *, geometry_column=None, threads=10,
                 memory_limit="24GB"):
        self.path = path
        self._threads = threads
        self._memory_limit = memory_limit
        self._con = None
        self._depth = None

        # The footer, and nothing else: resolving the column and validating the
        # CRS must not cost a scan, because every caller does both. Kept (not
        # discarded) so `depth` and `batches()` reuse this one `ParquetFile`
        # instead of re-opening the footer.
        self._pf = pq.ParquetFile(str(path))
        self.schema = self._pf.schema_arrow
        # `wkb_fallback` is on: a plain Parquet with a `wkb` column and no `geo`
        # metadata is a convention this package's own inputs use.
        self.geometry_column = geometry_column_of(
            self.schema.names, self.schema.metadata, geometry_column,
            wkb_fallback=True)
        _check_crs(self.schema.metadata, self.geometry_column)

    @property
    def connection(self):
        """The DuckDB connection, created on first use and reused after.

        `spatial=True` unconditionally: `sidecar()`'s scan genuinely needs it,
        and it is the only thing left on this class that opens a connection at
        all (`depth` answers itself from the Parquet file directly, no DuckDB
        involved - see `depth`'s docstring).
        """
        if self._con is None:
            self._con = _connect(threads=self._threads,
                                 memory_limit=self._memory_limit, spatial=True)
        return self._con

    @property
    def depth(self):
        """GeoArrow list-nesting depth: 0 points, 1 lines, 2 polygons.

        A single-row batch read directly off the `ParquetFile` already opened
        in `__init__` - the row grain is a property of the column's type, so
        one feature settles it, and decoding the file to find out is exactly
        the cost the streaming path exists to avoid. No DuckDB connection: the
        old implementation routed this through a `LIMIT 1` DuckDB query, which
        meant every point build (`pipeline.build()` calls `depth` before
        picking a pipeline) newly required the `spatial` extension to be
        installable, for a query that never called an ST_* function. This
        needs neither `spatial` nor DuckDB at all.

        Raises a clean `ValueError` on an empty geometry column, rather than
        letting an empty batch reach `GeoArrowGeometry.from_wkb`'s GeoArrow
        decode: that fails with an opaque `AttributeError` ("'DataType' object
        has no attribute 'spec'") on zero rows, since there is no geometry to
        infer a type from.
        """
        if self._depth is None:
            batch = next(self._pf.iter_batches(
                batch_size=1, columns=[self.geometry_column]), None)
            if batch is None or batch.num_rows == 0:
                raise ValueError(
                    f"{self.path}: geometry column {self.geometry_column!r} is empty")
            wkb = np.asarray(batch.column(0).to_pylist(), dtype=object)
            self._depth = GeoArrowGeometry.from_wkb(wkb).depth
        return self._depth

    def sidecar(self, *, selector="area", class_column=None):
        """One small row per feature - see `io/sidecar.py`'s module docstring."""
        return feature_metadata(self.connection, self.path,
                                self.geometry_column, selector=selector,
                                class_column=class_column)

    def batches(self, batch_rows=200_000):
        """Source rows in batches, in file order, geometry column included.

        Reuses the `ParquetFile` opened in `__init__` rather than re-opening
        the footer - `iter_batches` still returns a fresh iterator each call,
        so repeated calls each scan from the start.
        """
        return self._pf.iter_batches(batch_size=batch_rows)

    def close(self):
        if self._con is not None:
            self._con.close()
            self._con = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False
