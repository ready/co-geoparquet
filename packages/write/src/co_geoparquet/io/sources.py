"""DuckDB access to source files.

Areas for the feature-selection ladder come from ST_Area rather than shapely,
keeping the runtime stack to duckdb + geoarrow (see the benchmark in io/prepare.py
that rejected shapely for coordinate decode).

`geometry_stats_from_wkb` is the byte-capped ladder's single scan: the selector's
ranking key AND the vertex count the budget is charged against AND renderability,
in one query, because the in-memory path (pipeline.VertexPipeline) has no cheap
second pass to fall back on the way the streaming path's sidecar does.
"""
import duckdb
import numpy as np


def connect(threads=10, memory_limit="24GB", spatial=False):
    """A configured DuckDB connection, optionally with the spatial extension."""
    con = duckdb.connect()
    con.execute(f"SET threads={threads}; SET memory_limit='{memory_limit}';")
    con.execute("SET preserve_insertion_order=true;")
    # We decode geometry ourselves via geoarrow (measured 1.5x faster than
    # DuckDB - see io/prepare.py), so DuckDB's own auto-conversion of GeoParquet
    # geometry columns on read is unwanted here: it collides with an explicit
    # ST_GeomFromWKB(wkb_col) call, raising "Geoparquet column '<col>' does not
    # have geometry types" specifically when the file's geo metadata omits the
    # optional `geometry_types` key - legal GeoParquet that this package must
    # still accept. Read the raw WKB bytes ourselves. Unconditional (not just
    # under `spatial`): a plain SELECT of a `geometry`-named column hits the
    # same auto-conversion even when no ST_* function is ever called - this bug
    # was independently hit and locally worked around three times before being
    # fixed here, once, for every connection.
    con.execute("SET enable_geoparquet_conversion=false;")
    if spatial:
        try:
            con.execute("INSTALL spatial; LOAD spatial;")
        except Exception as exc:
            raise RuntimeError(
                "the DuckDB 'spatial' extension is required to compute feature "
                "areas; install it or pass precomputed areas instead"
            ) from exc
    return con


#: `build/vertex.py`'s `_feature_stats` unrenderable threshold, in SQL's copy of
#: that rule. Not a parameter there either - see its signature.
_MIN_VERTICES = 2


def renderable_expr(geom_expr, min_vertices=_MIN_VERTICES):
    """SQL for `build/vertex.py`'s `_feature_stats` unrenderable rule - fewer than
    `min_vertices` vertices, or any non-finite coordinate - as one per-row scalar
    expression over `geom_expr`.

    Defined ONCE here and used by both DuckDB callers (`geometry_stats_from_wkb`
    for the in-memory ladder, `io/sidecar.py`'s `feature_metadata` for the
    streaming one). The two paths must agree row-for-row on which features are
    renderable: the byte ladder excludes an unrenderable feature's geometry from
    every budget, so a disagreement here would cut the ladder at different
    features and break the streaming/in-memory byte-identity guarantee.

    See io/sidecar.py's module docstring for why the finiteness half is
    ST_Area/ST_Length rather than the bbox corners (DuckDB's bbox aggregation
    silently swallows a NaN vertex) and why a per-vertex explosion is the wrong
    trade even though it would also be correct.
    """
    return (f"(ST_NPoints({geom_expr}) >= {min_vertices}"
            f" AND isfinite(ST_Area({geom_expr}))"
            f" AND isfinite(ST_Length({geom_expr})))")


def _stats_select(geom_expr, *, area, length):
    """The SELECT list for `geometry_stats_from_wkb`/`..._array`, so both entry
    points issue the identical query and can only differ in how DuckDB is fed."""
    cols = [f"ST_NPoints({geom_expr}) AS npoints",
            f"{renderable_expr(geom_expr)} AS renderable"]
    if area:
        cols.insert(0, f"ST_Area({geom_expr}) AS area")
    if length:
        cols.append(f"ST_Length({geom_expr}) AS length")
    return ", ".join(cols)


def _stats_arrays(table, *, area, length):
    """Decode the stats query's Arrow table into plain numpy arrays.

    Via `to_pylist()` rather than `fetchnumpy()` because these columns are
    nullable and their nulls are meaningful: a null geometry yields a null
    npoints/area/renderable, and it must land as 0 vertices / NaN area / not
    renderable - exactly the substitution `build/vertex_stream.py`'s
    `assign_levels` makes for the same columns off the sidecar, so both paths
    agree on a degenerate row.
    """
    out = {"npoints": np.asarray(table.column("npoints").fill_null(0).to_pylist(),
                                 dtype=np.int64),
           "renderable": np.asarray(table.column("renderable").to_pylist(), dtype=bool)}
    if area:
        out["area"] = np.asarray(table.column("area").to_pylist(), dtype=np.float64)
    if length:
        out["length"] = np.asarray(table.column("length").to_pylist(), dtype=np.float64)
    return out


def geometry_stats_from_wkb(src_path, wkb_col="wkb", *, area=True, length=False,
                            threads=10, memory_limit="24GB"):
    """Per-feature ladder inputs, in file row order: `npoints`, `renderable`, and
    whichever of `area`/`length` the selector ranks by - all from ONE scan.

    `area=True` (the area selector) is ST_Area, the same value `areas_from_wkb`
    returns for the same file. `length=True` (the class selector) is ST_Length,
    the within-class tie-break `lod.feature.rank_by_class` needs. Both are
    computed by `renderable_expr` regardless, for the finiteness check, so asking
    for them costs nothing beyond carrying one more column out.

    `preserve_insertion_order=true` in connect() is what makes these arrays align
    with the rows the build will decode.
    """
    con = connect(threads=threads, memory_limit=memory_limit, spatial=True)
    src = str(src_path).replace("'", "''")
    geom = f'ST_GeomFromWKB("{wkb_col}")'
    t = con.execute(f"SELECT {_stats_select(geom, area=area, length=length)} "
                    f"FROM read_parquet('{src}')").to_arrow_table()
    return _stats_arrays(t, area=area, length=length)


def geometry_stats_from_wkb_array(wkb, *, area=True, length=False, threads=10,
                                  memory_limit="24GB"):
    """Same statistics as `geometry_stats_from_wkb`, for WKB already decoded into
    memory (a `GeoSource.table` column) rather than a file on disk - the same
    split `areas_from_wkb`/`areas_from_wkb_array` already has, and for the same
    reason: there is no path left to hand DuckDB, so the array is registered as a
    view instead of read with `read_parquet`.
    """
    import pyarrow as pa

    con = connect(threads=threads, memory_limit=memory_limit, spatial=True)
    tbl = pa.table({"wkb": pa.array(list(wkb), type=pa.binary())})
    con.register("_geometry_stats_from_wkb_array", tbl)
    geom = 'ST_GeomFromWKB("wkb")'
    t = con.execute(f"SELECT {_stats_select(geom, area=area, length=length)} "
                    "FROM _geometry_stats_from_wkb_array").to_arrow_table()
    return _stats_arrays(t, area=area, length=length)


def areas_from_wkb(src_path, wkb_col="wkb", threads=10, memory_limit="24GB"):
    """Planar area per feature, in source coordinate units, in file row order.

    `preserve_insertion_order=true` in connect() is what makes the returned array
    align with the rows features_from_wkb will decode.
    """
    con = connect(threads=threads, memory_limit=memory_limit, spatial=True)
    src = str(src_path).replace("'", "''")
    rows = con.execute(
        f"SELECT ST_Area(ST_GeomFromWKB({wkb_col})) AS a FROM read_parquet('{src}')"
    ).fetchnumpy()
    return np.asarray(rows["a"], dtype=np.float64)


def areas_from_wkb_array(wkb, threads=10, memory_limit="24GB"):
    """Planar area per feature, in source coordinate units, in array row order.

    Same ST_Area computation as `areas_from_wkb`, but for WKB already decoded into
    memory (a `GeoSource.table` column) rather than a file on disk — there is no
    path left to hand DuckDB, so the array is registered as a view instead of read
    with `read_parquet`.
    """
    import pyarrow as pa

    con = connect(threads=threads, memory_limit=memory_limit, spatial=True)
    tbl = pa.table({"wkb": pa.array(list(wkb), type=pa.binary())})
    con.register("_areas_from_wkb_array", tbl)
    rows = con.execute(
        "SELECT ST_Area(ST_GeomFromWKB(wkb)) AS a FROM _areas_from_wkb_array"
    ).fetchnumpy()
    return np.asarray(rows["a"], dtype=np.float64)
