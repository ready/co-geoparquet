"""A configured DuckDB connection, with the spatial extension loadable.

Area computation itself is exercised through the streaming sidecar
(`test_sidecar.py`), which is the only remaining caller of DuckDB's ST_Area.
"""
from co_geoparquet.io.duckdb import connect


def test_connect_can_load_the_spatial_extension():
    con = connect(spatial=True)
    assert con.execute("SELECT ST_Area(ST_GeomFromText('POLYGON((0 0,0 2,2 2,2 0,0 0))'))"
                       ).fetchone()[0] == 4.0
