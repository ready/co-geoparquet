"""DuckDB access to source files.

Areas for the feature-selection ladder come from ST_Area rather than shapely,
keeping the runtime stack to duckdb + geoarrow (see the benchmark in io/prepare.py
that rejected shapely for coordinate decode).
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
