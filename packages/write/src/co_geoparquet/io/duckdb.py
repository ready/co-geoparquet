"""A configured DuckDB connection.

`connect()` is the one place that sets up a connection for every caller that
scans a source file through DuckDB: `io/reader.py`'s `GeoParquetReader`,
`build/density_builder.py`'s `DensityBuilder`, and `build/feature_builder.py`'s
`stream_sorted` and `_geometry_summary`. Nothing here reads a source file
itself - that is each caller's own query, built with whatever columns and
predicates it needs.
"""
import duckdb


def connect(threads=10, memory_limit="24GB", spatial=False):
    """A configured DuckDB connection, optionally with the spatial extension."""
    con = duckdb.connect()
    con.execute(f"SET threads={threads}; SET memory_limit='{memory_limit}';")
    con.execute("SET preserve_insertion_order=true;")
    # We decode geometry ourselves via geoarrow (measured 3.5x faster than
    # DuckDB - see io/geometry.py's benchmark table), so DuckDB's own auto-conversion of GeoParquet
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
            # Generic on purpose: `spatial=True` connections back every ST_*
            # scan in this package (sidecar area/bbox, geometry summary, and
            # `GeoParquetReader`'s own depth peek, which shares this connection
            # even though its own query needs no spatial function) - naming
            # just one of those callers here would mislead about the others.
            raise RuntimeError(
                "the DuckDB 'spatial' extension is required for this scan; "
                "install it, or use a code path that does not need one (e.g. "
                "passing precomputed areas instead of the area selector)"
            ) from exc
    return con
