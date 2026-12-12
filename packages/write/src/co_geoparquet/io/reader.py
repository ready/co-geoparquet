"""One GeoParquet source file, read through one object.

One GeoParquet source file, read through one object.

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

This module also holds the geometry-column and CRS rules the reader applies
(`geometry_column_of`, `_check_crs`). The Stage-1 per-feature scan it runs for a
line/polygon build (`feature_metadata`) is SQL that lives in `lod.py`, beside the
rules that read it.

--- the geometry-column and CRS rules -------------------------------------------

Geometry-column selection and CRS rules for GeoParquet input.

Input is GeoParquet and nothing else: a geometry column plus `geo` file metadata.
`geometry_column_of` picks the geometry column by one precedence rule, and
`_check_crs`/`_crs_is_crs84` reject anything but lon/lat degrees (OGC:CRS84 /
EPSG:4326). Both are rules the reader applies on every path.
"""
import json

import numpy as np
import pyarrow.parquet as pq

from .. import lod
from .._writer import source_geo_metadata
from .duckdb import connect as _connect
from .geometry import GeoArrowGeometry


GEO_METADATA_KEY = b"geo"

# Substrings that identify a declared CRS as OGC:CRS84 / EPSG:4326 (lon/lat degrees),
# the only CRS this pipeline understands: core/quantize.py's lonlat_to_xy quantizes
# degrees directly, with no reprojection step.
_ACCEPTED_CRS_MARKERS = ("CRS84", "4326")


def geometry_column_of(names, metadata, geometry_column=None, wkb_fallback=False):
    """Which column holds the geometry, by one precedence rule.

    Explicit override, else GeoParquet's declared `primary_column`, else a literal
    `geometry`, else -- only when `wkb_fallback` -- a literal `wkb`, which is the
    plain-Parquet convention for a file with no `geo` metadata at all.

    Takes the names and metadata rather than a table or a path: `GeoParquetReader.__init__`
    resolves this straight from the Parquet footer, before any row data is read or a
    connection opens. The precedence lives here once, checked by that one caller, rather
    than duplicated inline.
    """
    if geometry_column is not None:
        if geometry_column not in names:
            raise ValueError(
                f"geometry column {geometry_column!r} not found; file has {list(names)}")
        return geometry_column

    meta = metadata or {}
    if GEO_METADATA_KEY in meta:
        primary = json.loads(meta[GEO_METADATA_KEY]).get("primary_column")
        if primary and primary in names:
            return primary
    if "geometry" in names:
        return "geometry"
    if wkb_fallback and "wkb" in names:
        return "wkb"
    raise ValueError(
        "no geometry column found: the input must be GeoParquet (a geometry column "
        "plus 'geo' file metadata), or pass geometry_column explicitly. "
        f"File has {list(names)}.")


def _crs_is_crs84(crs):
    """Judge the TOP-LEVEL CRS identity only — never a nested value.

    GeoParquet 1.1 specifies `crs` as PROJJSON, a nested dict. A *projected*
    CRS's PROJJSON embeds its geographic base under `base_crs` — Web Mercator's
    base_crs is literally EPSG:4326 — so a naive substring/recursive search over
    the whole blob would match "4326" inside a projected CRS and wrongly accept
    it. Only the dict's own top-level `id` (or, failing that, `type`/`name`)
    counts; `base_crs`, `conversion`, etc. are never inspected.
    """
    if isinstance(crs, str):
        return any(marker in crs for marker in _ACCEPTED_CRS_MARKERS)

    if isinstance(crs, dict):
        # A projected CRS is precisely what must not pass, regardless of what
        # its base_crs says.
        if crs.get("type") == "ProjectedCRS":
            return False
        ident = crs.get("id")
        if isinstance(ident, dict):
            authority = ident.get("authority")
            code = ident.get("code")
            if authority == "OGC" and code == "CRS84":
                return True
            if authority == "EPSG" and code in (4326, "4326"):
                return True
            return False
        # Lenient fallback: no usable `id`, but a plain geographic CRS whose
        # name says WGS 84.
        if crs.get("type") == "GeographicCRS" and "WGS 84" in str(crs.get("name", "")):
            return True
        return False

    return False


def _check_crs(metadata, col):
    """Reject any declared CRS other than OGC:CRS84 / EPSG:4326.

    Accepts: no `geo` metadata, no per-column entry, an explicit `null`/`None`
    (per the GeoParquet spec, absent-or-null both mean CRS84), a CRS string
    naming CRS84/4326, or a PROJJSON dict whose own top-level identity is
    CRS84/4326 (see `_crs_is_crs84`). Anything else — most commonly a projected
    CRS such as EPSG:3857 — is rejected: this pipeline assumes lon/lat degrees
    (core/quantize.py's lonlat_to_xy does no reprojection) and would otherwise
    silently quantize projected coordinates into garbage.
    """
    meta = metadata or {}
    if GEO_METADATA_KEY not in meta:
        return
    geo = json.loads(meta[GEO_METADATA_KEY])
    crs = geo.get("columns", {}).get(col, {}).get("crs")
    if crs is None:
        return
    if _crs_is_crs84(crs):
        return
    raise ValueError(
        f"input CRS {crs!r} is not supported: co-geoparquet assumes lon/lat degrees "
        "(OGC:CRS84 / EPSG:4326). Reproject before building, e.g. in DuckDB: "
        "ST_Transform(geom, 'EPSG:3857', 'EPSG:4326')."
    )


def feature_metadata(con, src, geom_col, *, selector="area", class_column=None):
    """Stage 1: one small row per feature, in source order - `lod.features_sql`'s columns
    (`feature_index`, `lod_input`, `cx`, `cy`, `ext`, `renderable`, `npoints`, plus
    `length` for the class selector and `end_0`..`end_7` for the stroke selector), as an
    Arrow table. Stroke sidecars also carry `line_paths`, the parts and vertices used
    to measure overview coverage. Older stroke sidecars use fixed-ratio spacing.

    The build itself never calls this - it keeps the same rows in a DuckDB table and
    ranks them there (`build/stages.py`'s `assign_levels`). This is the same
    scan handed back to Python, for a caller that wants to look at it.

    `con` must have the spatial extension loaded and `enable_geoparquet_conversion`
    off (`io/duckdb.py`'s `connect(spatial=True)`).
    """
    lod.prepare(con)
    return con.sql(lod.features_sql(src, geom_col, selector, class_column)
                   + " ORDER BY feature_index").to_arrow_table()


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
        self._geom_type = None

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
        #: The source's `geo` metadata as the writer reads it: completed from the Parquet
        #: GEOMETRY/GEOGRAPHY logical type (GeoParquet 2.0), whose CRS this also checks.
        #: The same rules as the native build (`rust/src/geo_metadata.rs`).
        self.source_geo = source_geo_metadata(str(path), self.geometry_column)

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
            geom = GeoArrowGeometry.from_wkb(wkb)
            self._depth, self._geom_type = geom.depth, geom.geom_type
        return self._depth

    @property
    def geom_type(self):
        """The GeoParquet geometry family of the first feature, e.g. `"LineString"` or
        `"MultiPolygon"`: the same one-row peek as `depth`, which tells a depth-2
        MultiLineString apart from a Polygon."""
        if self._depth is None:
            self.depth
        return self._geom_type

    def sidecar(self, *, selector="area", class_column=None):
        """One small row per feature - see `io/reader.py`'s module docstring."""
        if selector == "auto":
            selector = lod.default_selector(self.geom_type)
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
