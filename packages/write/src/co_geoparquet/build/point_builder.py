"""Streaming build: bound peak memory by never materialising the sorted table.

A whole-table build - read everything, then permute it into sorted order - holds the whole
table twice: `pq.read_table` plus the copy `take()` makes, so peak RSS is ~2x the table plus
the permutation. Measured at 10.9 GB for a 10M-row California build during prototyping,
and that is with 28 attribute columns; the same
approach cannot carry attributes at 125M.

Here DuckDB does the ORDER BY with its spilling external sort under an explicit
`memory_limit`, and the sorted rows are streamed out as Arrow batches. pyarrow still writes
the file, because DuckDB's Parquet writer does not emit DELTA_BINARY_PACKED and that encoding
is worth 5.26 -> 3.40 B/point (§3), and because the manifest needs byte offsets from our own
writer.

The input is a `PointSource` - the GeoParquet itself, quantized and Hilbert-indexed by
DuckDB as it is read, so no copy of it is ever written. LOD assignment runs in the same
connection, before the sort: `lod.density_levels` reads the quantized x/y and writes one
level per renderable row, which the sort query then joins back on the row's position.
"""
import json
from contextlib import contextmanager
from dataclasses import dataclass

import geoarrow.pyarrow as ga
import numpy as np
import pyarrow as pa

from .. import lod
from ..core.hilbert import ORDER
from ..core.quantize import xy_to_lonlat
from ..io.duckdb import connect as _connect
from ..io.writer import (COGP_HILBERT, COGP_LAT, COGP_LON, COGP_X, COGP_Y, LEVEL_COLUMN,
                         NULL_LEVEL, WKB_WRITE_OPTS, check_geometry_column_free,
                         check_lod_column_free, geo_metadata, geoarrow_write_opts)
from .builder import HILBERT_COLUMN, ArtifactBuilder, SortedInput, rows_in


def _batches_with_actionable_overflow(reader, batch_rows):
    """Yield `reader`'s batches, translating Arrow's 2 GB string-offset overflow into
    an error that names the workaround.

    DuckDB raises this from its Arrow appender with no indication that `batch_rows` is
    the lever, so the raw message sends a caller looking in the wrong place.
    """
    try:
        for batch in reader:
            yield batch
    except OSError as exc:
        if "string" not in str(exc) or "2147483647" not in str(exc):
            raise
        raise OSError(
            f"{exc}\n\n"
            f"This input has a string column whose total bytes exceed Arrow's 2 GB "
            f"offset limit within a single batch. Rebuild with a smaller batch size - "
            f"batch_rows={batch_rows} was used here; batch_rows=5000 is known to work "
            f"for this shape - so DuckDB emits several smaller Arrow batches instead "
            f"of one oversized one."
        ) from exc

@dataclass(frozen=True)
class PointSource:
    """A GeoParquet point file, quantized as it is read - no copy of it is written.

    `sql()` is the relation `DensityBuilder` reads: every source column but the geometry,
    then the int32 grid (`__cogp_x`/`__cogp_y`), `__cogp_hilbert`, and the exact source
    `__cogp_lon`/`__cogp_lat` for the writer to emit verbatim. A row whose coordinate is
    not finite - NaN, infinite, a null geometry or `POINT EMPTY` - is kept, marked
    unrenderable (`_ok` false, x = y = 0, hilbert -1), and lands in the NULL_LEVEL tail.
    """
    path: str
    geometry_column: str

    def sql(self):
        src = str(self.path).replace("'", "''")
        g = f'ST_GeomFromWKB("{self.geometry_column}")'
        return f"""
            WITH s AS (
                SELECT file_row_number AS _pos,
                       * EXCLUDE (file_row_number, "{self.geometry_column}"),
                       coalesce(ST_X({g}), 'NaN'::DOUBLE) AS {COGP_LON},
                       coalesce(ST_Y({g}), 'NaN'::DOUBLE) AS {COGP_LAT}
                FROM read_parquet('{src}', file_row_number = true)
            ), q AS (
                SELECT *, isfinite({COGP_LON}) AND isfinite({COGP_LAT}) AS _ok,
                       cogp_qx({COGP_LON}) AS _qx, cogp_qy({COGP_LAT}) AS _qy
                FROM s
            )
            SELECT * EXCLUDE ({COGP_LON}, {COGP_LAT}, _qx, _qy),
                   (CASE WHEN _ok THEN _qx ELSE 0 END)::INTEGER AS {COGP_X},
                   (CASE WHEN _ok THEN _qy ELSE 0 END)::INTEGER AS {COGP_Y},
                   CASE WHEN _ok THEN cogp_hilbert(_qx, _qy) ELSE -1 END AS {COGP_HILBERT},
                   {COGP_LON}, {COGP_LAT}
            FROM q
        """


def _relation(source):
    """The SQL `DensityBuilder` reads either input through - a `PointSource`, or a Parquet
    file already carrying the quantized `__cogp_*` columns - with each row's position as
    `_pos` and its renderability as `_ok`."""
    if isinstance(source, PointSource):
        return source.sql()
    src = str(source).replace("'", "''")
    return f"""
        SELECT file_row_number AS _pos, * EXCLUDE (file_row_number),
               {COGP_HILBERT} >= 0 AS _ok
        FROM read_parquet('{src}', file_row_number = true)
    """


def _point_levels(con, rel, targets, alpha, have_exact):
    """Assign every renderable row its level (`lod.density_levels`, into
    `_cogp_point_lv(pos, lod_level)`), keyed by its row position.

    Returns the renderable and unrenderable row counts, the level count, and the lon/lat
    bbox of the renderable rows - from the SOURCE coordinates when the input carries
    them, so it bounds what is actually written rather than the grid the index was built
    on. GeoParquet 1.1 requires that bbox in the `geo` metadata.
    """
    con.execute(f"""
        CREATE OR REPLACE TEMP VIEW _cogp_pts AS
        SELECT _pos AS pos, {COGP_X} AS x, {COGP_Y} AS y FROM ({rel}) WHERE _ok
    """)
    lod.density_levels(con, "_cogp_pts", targets, alpha=alpha)
    lon, lat = (COGP_LON, COGP_LAT) if have_exact else (COGP_X, COGP_Y)
    n_good, n_null, a, b, c, d = con.sql(f"""
        SELECT count(*) FILTER (WHERE _ok), count(*) FILTER (WHERE NOT _ok),
               min({lon}) FILTER (WHERE _ok), min({lat}) FILTER (WHERE _ok),
               max({lon}) FILTER (WHERE _ok), max({lat}) FILTER (WHERE _ok)
        FROM ({rel})
    """).fetchall()[0]
    if not n_good:
        bbox = [0.0, 0.0, 0.0, 0.0]
    elif have_exact:
        bbox = [float(a), float(b), float(c), float(d)]
    else:
        # y grows southwards on the grid, so the smallest y is the largest latitude.
        (lon0, lon1), (lat1, lat0) = xy_to_lonlat(np.array([a, c]), np.array([b, d]))
        bbox = [float(lon0), float(lat0), float(lon1), float(lat1)]
    return int(n_good), int(n_null), bbox


def _sort(con, rel, exact):
    """The rows in write order: `(level, hilbert, position)`, unrenderable rows last.

    The quantized grid rides through as the hidden `_x`/`_y`, and - when the input
    carries them - the exact source coordinates as `_lon`/`_lat`, for the writer to emit
    verbatim; the reserved `__cogp_*` names are EXCLUDEd from `s.*`, so they never leak
    into the artifact. Hidden names, not bare `x`/`y`/`lon`/`lat`: those are common
    passthrough attribute names, and a source column already called `x` would otherwise
    be duplicated (tests/test_stream_lonlat_passthrough.py, test_column_collision.py).

    The trailing position tie-break is what makes the output reproducible: at ~10M points
    two of them share a 31-bit grid cell often enough to matter (18.7 mm at the equator),
    and plain `ORDER BY (level, hilbert)` may emit such ties in either order
    (tests/test_stream_geoarrow_geoparquet.py's hilbert-ties fixture). It is also what
    the levels join on; an unrenderable row has no level and takes NULL_LEVEL.
    """
    excl = f"{COGP_X}, {COGP_Y}, {COGP_HILBERT}" + (f", {COGP_LON}, {COGP_LAT}" if exact else "")
    lonlat = f"s.{COGP_LON} AS _lon, s.{COGP_LAT} AS _lat," if exact else ""
    return con.sql(f"""
        SELECT s.* EXCLUDE ({excl}, _pos, _ok),
               s.{COGP_X} AS _x, s.{COGP_Y} AS _y, {lonlat}
               coalesce(l.lod_level, {NULL_LEVEL})::UTINYINT AS {LEVEL_COLUMN},
               s.{COGP_HILBERT} AS {HILBERT_COLUMN}
        FROM ({rel}) s
        LEFT JOIN _cogp_point_lv l ON l.pos = s._pos
        ORDER BY {LEVEL_COLUMN}, s.{COGP_HILBERT}, s._pos
    """)


def _chunk_lonlat(chunk):
    """A chunk's output coordinates, and the columns to drop once they are consumed.

    Prefers the source lon/lat the pipeline carries through (`__cogp_lon`/`__cogp_lat`,
    aliased to the hidden `_lon`/`_lat` by the sort query) over de-quantizing the int32
    grid, so the output is bit-faithful to the source rather than lossy through
    quantization (see `io/writer.py`'s `COGP_LON`/`COGP_LAT`). The de-quantize branch
    remains for a pre-quantized input that has no exact columns to offer.

    The grid and source coordinates ride through under the reserved `_x`/`_y`/`_lon`/`_lat`
    names -- not the bare `x`/`y`/`lon`/`lat` this used before -- because those bare names
    are exactly the kind of passthrough attribute a real input carries (the README's DuckDB
    lon/lat recipe keeps both), and aliasing onto a name already present in `s.*` gives the
    projection two fields of that name (`KeyError: 'Field "lon" exists 2 times in schema'`,
    or the `x`/`y` equivalent). See tests/test_stream_lonlat_passthrough.py.
    """
    names = chunk.column_names
    if "_lon" in names and "_lat" in names:
        return chunk.column("_lon").to_numpy(), chunk.column("_lat").to_numpy(), \
            ["_x", "_y", "_lon", "_lat"]
    return (*xy_to_lonlat(chunk.column("_x").to_numpy(), chunk.column("_y").to_numpy()),
            ["_x", "_y"])


def _to_output_chunk(chunk, bbox, encoding):
    """One chunk's hidden `_x`/`_y` (quantized int32, aliased from the sort query -- see
    `DensityBuilder`) converted to the output `geometry` column, and dropped.

    De-quantize-then-convert, applied per row group rather than once over the whole table,
    so this never materialises the full geometry column at once. The two encodings share
    everything up to the last step: GeoParquet 1.1 mandates float64 coordinates, so both
    start from the same `struct<x: double, y: double>`, and `"wkb"` then serialises it.
    """
    lon, lat, drop = _chunk_lonlat(chunk)
    geom = pa.StructArray.from_arrays(
        [pa.array(lon, pa.float64()), pa.array(lat, pa.float64())], names=["x", "y"])
    if encoding == "wkb":
        wkb_arr = ga.as_wkb(ga.point().wrap_array(geom))
        geom = wkb_arr.storage if hasattr(wkb_arr, "storage") else wkb_arr
    out = chunk.drop_columns(drop).append_column("geometry", geom)
    meta = geo_metadata(bbox, encoding="WKB") if encoding == "wkb" else geo_metadata(bbox)
    return out.replace_schema_metadata({"geo": json.dumps(meta)})


class DensityBuilder(ArtifactBuilder):
    """Writes GeoParquet, streaming: a `geometry` column - GeoArrow-native
    `struct<x: double, y: double>` by default, or a flat binary WKB leaf when
    `encoding="wkb"` - plus `geo` file metadata. Both branches de-quantize
    the int32 grid back to float64 lon/lat per row group rather than publishing
    the quantized grid directly, which is what this path used to do for
    `encoding="geoarrow"` - that quantized-grid output was never valid
    GeoParquet (no `geo` metadata, integer coordinates) and is not produced
    any more.

    `lod_column=False` (the default) keeps the per-row `lod_level` column out of
    the output - the ORDER BY still sorts on the level (it rides through the
    sort as `_lv`, a hidden column like `_h`), and row groups still never
    straddle one, so turning the column on changes nothing else about the
    output.
    """

    def __init__(self, out_parquet, out_manifest, *, targets=None, alpha=0.6,
                 row_group_size=10_000, memory_limit="8GB", threads=10,
                 batch_rows=200_000, spill_dir=None, encoding="geoarrow",
                 lod_column=False, attribute_offsets=None):
        super().__init__(out_parquet, out_manifest, encoding=encoding,
                         row_group_size=row_group_size, lod_column=lod_column,
                         attribute_offsets=attribute_offsets, threads=threads)
        #: Cumulative per-level feature counts; `None` derives them from the input size.
        self.targets = targets
        #: Density-quota exponent - see `lod.density_levels`.
        self.alpha = alpha
        self.memory_limit = memory_limit
        self.batch_rows = batch_rows
        self.spill_dir = spill_dir

    @contextmanager
    def _sorted(self, source):
        """`source` - a `PointSource` (a GeoParquet point file, quantized as it is read)
        or a Parquet file already carrying the quantized `__cogp_*` columns - leveled by
        `lod.density_levels` and sorted, on one DuckDB connection."""
        # The shared factory, not a local connection: it also sets
        # `enable_geoparquet_conversion=false`, without which DuckDB would decode a real
        # GeoParquet's geometry column itself and collide with `ST_GeomFromWKB`.
        con = lod.prepare(_connect(threads=self.threads, memory_limit=self.memory_limit))
        try:
            rel = _relation(source)
            names = [r[0] for r in con.sql(f"DESCRIBE ({rel})").fetchall()
                     if r[0] not in ("_pos", "_ok")]
            check_geometry_column_free(names)
            check_lod_column_free(names, self.lod_column)
            n_rows = con.sql(f"SELECT count(*) FROM ({rel})").fetchall()[0][0]
            if n_rows == 0:
                # Before level assignment and the bbox, rather than left to surface as
                # something that says nothing about the input. Same message the geometry
                # build gives.
                raise ValueError("no rows to write: the input stream was empty")
            targets = (list(self.targets) if self.targets is not None
                       else lod.point_targets(n_rows))
            if self.spill_dir:
                con.execute(f"SET temp_directory='{self.spill_dir}';")
            exact = {COGP_LON, COGP_LAT}.issubset(names)
            n_good, n_null, bbox = _point_levels(con, rel, targets, self.alpha, exact)
            yield SortedInput(
                batches=_batches_with_actionable_overflow(
                    _sort(con, rel, exact).to_arrow_reader(self.batch_rows),
                    self.batch_rows),
                bbox=bbox, geometry_type="Point",
                info={"targets": targets, "renderable": n_good, "null": n_null})
        finally:
            con.close()

    def _geometry(self, chunk, run):
        return _to_output_chunk(chunk, run.bbox, self.encoding)

    def _write_options(self, schema):
        # Read off the written schema rather than spelled: pyarrow ignores an unmatched
        # column path silently.
        return geoarrow_write_opts(schema) if self.encoding == "geoarrow" else WKB_WRITE_OPTS

    def _header(self, run, groups, spans):
        return ({"version": "0.2", "order": ORDER, "row_group_size": self.row_group_size,
                 "alpha": self.alpha, "targets": list(run.info["targets"]),
                 "rows": rows_in(groups), "renderable_rows": run.info["renderable"]}, {})

    def _stats(self, run, groups, spans):
        return {"null_geom_rows": run.info["null"],
                "geom_bytes_per_point": spans.geometry_bytes() / max(1, run.info["renderable"])}
