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
import pyarrow as pa

from .. import lod
from ..core.hilbert import ORDER
from ..columns import (COGP_HILBERT, COGP_LAT, COGP_LON, COGP_X, COGP_Y, HILBERT_COLUMN,
                       LEVEL_COLUMN, NULL_LEVEL, RESERVED_PREFIX)
from ..io.reader import GeoParquetReader
from ..io.writer import (WKB_WRITE_OPTS, check_geometry_column_free, check_lod_column_free,
                         geo_metadata, geoarrow_write_opts)
from .builder import ArtifactBuilder, SortedInput, rows_in


def _check_source(reader):
    """Refuse what a point build cannot write, before any work: an input column using the
    reserved `__cogp_` prefix, and a geometry column that is not all points - checked per
    row, because the pipeline was picked from the first one."""
    collisions = [n for n in reader.schema.names if n.startswith(RESERVED_PREFIX)]
    if collisions:
        raise ValueError(
            f"input column(s) {collisions} use the {RESERVED_PREFIX!r} prefix, which "
            "co-geoparquet reserves for its own internal columns. Rename them in the "
            "input before building.")
    path = str(reader.path).replace("'", "''")
    other = reader.connection.sql(f"""
        SELECT count(*) FROM read_parquet('{path}')
        WHERE ST_GeometryType(ST_GeomFromWKB("{reader.geometry_column}"))::VARCHAR <> 'POINT'
    """).fetchall()[0][0]
    if other:
        # An artifact is one family by construction: the manifest declares one geometry
        # column of one nesting depth.
        raise TypeError(
            "the geometry column mixes geometry families (e.g. points and lines, or lines "
            "and polygons). An artifact holds one family: split the input by geometry "
            "type and build each separately.")


def _closing(reader):
    """Yield `reader`'s batches, closing it however iteration ends - which releases the
    connection's open result for whoever shares it."""
    try:
        yield from reader
    finally:
        reader.close()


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

    `sql()` is the relation `PointBuilder` reads: every source column but the geometry,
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


def _point_levels(con, rel, targets, alpha):
    """Assign every renderable row its level (`lod.density_levels`, into
    `_cogp_point_lv(pos, lod_level)`), keyed by its row position.

    Returns the renderable and unrenderable row counts, the level count, and the lon/lat
    bbox of the renderable rows - from the SOURCE coordinates, so it bounds what is
    actually written rather than the grid the index was built on. GeoParquet 1.1 requires
    that bbox in the `geo` metadata.
    """
    con.execute(f"""
        CREATE OR REPLACE TEMP VIEW _cogp_pts AS
        SELECT _pos AS pos, {COGP_X} AS x, {COGP_Y} AS y FROM ({rel}) WHERE _ok
    """)
    lod.density_levels(con, "_cogp_pts", targets, alpha=alpha)
    n_good, n_null, a, b, c, d = con.sql(f"""
        SELECT count(*) FILTER (WHERE _ok), count(*) FILTER (WHERE NOT _ok),
               min({COGP_LON}) FILTER (WHERE _ok), min({COGP_LAT}) FILTER (WHERE _ok),
               max({COGP_LON}) FILTER (WHERE _ok), max({COGP_LAT}) FILTER (WHERE _ok)
        FROM ({rel})
    """).fetchall()[0]
    bbox = [float(v) for v in (a, b, c, d)] if n_good else [0.0, 0.0, 0.0, 0.0]
    return int(n_good), int(n_null), bbox


def _sort(con, rel):
    """The rows in write order: `(level, hilbert, position)`, unrenderable rows last.

    The exact source coordinates ride through as the hidden `_lon`/`_lat`, for the writer
    to emit verbatim; the reserved `__cogp_*` names are EXCLUDEd from `s.*`, so they never
    leak into the artifact. Hidden names, not bare `x`/`y`/`lon`/`lat`: those are common
    passthrough attribute names, and a source column already called `x` would otherwise
    be duplicated (tests/test_stream_lonlat_passthrough.py, test_column_collision.py).

    The trailing position tie-break is what makes the output reproducible: at ~10M points
    two of them share a 31-bit grid cell often enough to matter (18.7 mm at the equator),
    and plain `ORDER BY (level, hilbert)` may emit such ties in either order
    (tests/test_stream_geoarrow_geoparquet.py's hilbert-ties fixture). It is also what
    the levels join on; an unrenderable row has no level and takes NULL_LEVEL.
    """
    return con.sql(f"""
        SELECT s.* EXCLUDE ({COGP_X}, {COGP_Y}, {COGP_HILBERT}, {COGP_LON}, {COGP_LAT},
                            _pos, _ok),
               s.{COGP_LON} AS _lon, s.{COGP_LAT} AS _lat,
               coalesce(l.lod_level, {NULL_LEVEL})::UTINYINT AS {LEVEL_COLUMN},
               s.{COGP_HILBERT} AS {HILBERT_COLUMN}
        FROM ({rel}) s
        LEFT JOIN _cogp_point_lv l ON l.pos = s._pos
        ORDER BY {LEVEL_COLUMN}, s.{COGP_HILBERT}, s._pos
    """)


def _to_output_chunk(chunk, bbox, encoding):
    """One row group's hidden `_lon`/`_lat` - the SOURCE coordinates, bit for bit - turned
    into the output `geometry` column, and dropped. Hidden names rather than bare
    `lon`/`lat`, which are common passthrough attributes and would otherwise collide
    (tests/test_stream_lonlat_passthrough.py).

    Per row group, so the full geometry column is never materialised. Both encodings start
    from the same `struct<x: double, y: double>` (GeoParquet 1.1 mandates float64), and
    `"wkb"` then serialises it.
    """
    lon, lat, drop = chunk.column("_lon").to_numpy(), chunk.column("_lat").to_numpy(), \
        ["_lon", "_lat"]
    geom = pa.StructArray.from_arrays(
        [pa.array(lon, pa.float64()), pa.array(lat, pa.float64())], names=["x", "y"])
    if encoding == "wkb":
        wkb_arr = ga.as_wkb(ga.point().wrap_array(geom))
        geom = wkb_arr.storage if hasattr(wkb_arr, "storage") else wkb_arr
    out = chunk.drop_columns(drop).append_column("geometry", geom)
    meta = geo_metadata(bbox, encoding="WKB") if encoding == "wkb" else geo_metadata(bbox)
    return out.replace_schema_metadata({"geo": json.dumps(meta)})


class PointBuilder(ArtifactBuilder):
    """Writes a point artifact, as its `PointConfig` says: a `geometry` column -
    GeoArrow-native `struct<x: double, y: double>` by default, or a flat binary WKB leaf
    with `encoding="wkb"` - carrying the SOURCE coordinates verbatim, plus `geo` metadata.

    `lod_column=False` (the default) keeps the per-row level out of the output; it still
    decides the sort and the row-group boundaries either way.
    """

    @contextmanager
    def _sorted(self, src):
        """`src` - a GeoParquet point file, or an open `GeoParquetReader` (left open) -
        quantized as it is read (`PointSource`), leveled by `lod.density_levels` and
        sorted, on the reader's one connection."""
        cfg = self.config
        reader = src if isinstance(src, GeoParquetReader) else GeoParquetReader(
            src, threads=cfg.threads, memory_limit=cfg.memory_limit)
        con = lod.prepare(reader.connection)
        rows = batches = None
        try:
            _check_source(reader)
            rel = PointSource(str(reader.path), reader.geometry_column).sql()
            names = [r[0] for r in con.sql(f"DESCRIBE ({rel})").fetchall()
                     if r[0] not in ("_pos", "_ok")]
            check_geometry_column_free(names)
            check_lod_column_free(names, cfg.lod_column)
            n_rows = con.sql(f"SELECT count(*) FROM ({rel})").fetchall()[0][0]
            if n_rows == 0:
                # Before level assignment and the bbox, rather than left to surface as
                # something that says nothing about the input. Same message the geometry
                # build gives.
                raise ValueError("no rows to write: the input stream was empty")
            targets = (list(cfg.targets) if cfg.targets is not None
                       else lod.point_targets(n_rows))
            if cfg.spill_dir:
                con.execute(f"SET temp_directory='{cfg.spill_dir}';")
            n_good, n_null, bbox = _point_levels(con, rel, targets, cfg.alpha)
            rows = _closing(_sort(con, rel).to_arrow_reader(cfg.batch_rows))
            batches = _batches_with_actionable_overflow(rows, cfg.batch_rows)
            yield SortedInput(
                batches=batches, bbox=bbox, geometry_type="Point",
                info={"targets": targets, "renderable": n_good, "null": n_null})
        finally:
            for gen in (batches, rows):
                if gen is not None:
                    gen.close()
            con.execute("DROP TABLE IF EXISTS _cogp_point_lv; DROP TABLE IF EXISTS _cogp_un; "
                        "DROP TABLE IF EXISTS _cogp_rk")
            if reader is not src:
                reader.close()

    def _geometry(self, chunk, run):
        return _to_output_chunk(chunk, run.bbox, self.config.encoding)

    def _write_options(self, schema):
        # Read off the written schema rather than spelled: pyarrow ignores an unmatched
        # column path silently.
        return (geoarrow_write_opts(schema) if self.config.encoding == "geoarrow"
                else WKB_WRITE_OPTS)

    def _header(self, run, groups, spans):
        cfg = self.config
        return ({"version": "0.2", "order": ORDER, "row_group_size": cfg.row_group_size,
                 "alpha": cfg.alpha, "targets": list(run.info["targets"]),
                 "rows": rows_in(groups), "renderable_rows": run.info["renderable"]}, {})

    def _stats(self, run, groups, spans):
        return {"null_geom_rows": run.info["null"],
                "geom_bytes_per_point": spans.geometry_bytes() / max(1, run.info["renderable"])}
