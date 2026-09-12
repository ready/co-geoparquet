"""A passthrough attribute column named `lon`/`lat` (or `x`/`y`) — extremely
common, e.g. the DuckDB recipe in the README that builds geometry from lon/lat
columns and keeps them — used to crash `co_geoparquet.build(src, out)`:

    KeyError: 'Field "lon" exists 2 times in schema'

`DensityBuilder`'s sort query (build/density_builder.py) aliases the pipeline's exact
source coordinates as `s.__cogp_lon AS lon, s.__cogp_lat AS lat` (and the grid
coordinates as `s.__cogp_x AS x, s.__cogp_y AS y`), while a user's own `lon`/
`lat`/`x`/`y` attribute column rides through unchanged in `s.* EXCLUDE (...)` -
so the projection ends up with two columns of the same name.

This is the counterpart to `tests/test_column_collision.py` (which pins the
`x`/`y`, `lod_level`, and `__cogp_` prefix cases) - same bug class.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from shapely import Point, to_wkb

import co_geoparquet


def _geoparquet_with_lonlat_xy(path, n=500, seed=0):
    """A GeoParquet point file whose attribute columns are literally named
    `lon`, `lat`, `x`, `y` - exactly what the README's DuckDB
    build-geometry-from-lon/lat-and-keep-them recipe produces - plus a
    `geometry` column holding the real coordinates."""
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({
        "lon": pa.array(lon),
        "lat": pa.array(lat),
        "x": pa.array(rng.integers(0, 1000, n)),
        "y": pa.array(rng.integers(0, 1000, n)),
        "geometry": pa.array([to_wkb(Point(lo, la)) for lo, la in zip(lon, lat)], pa.binary()),
    })
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), path)
    return lon, lat


def test_streaming_build_with_lon_lat_x_y_passthrough_columns_succeeds(tmp_path):
    """The exact reproduction case: a build over an input with `lon`/`lat`/
    `x`/`y` attribute columns must not crash with a duplicate-field KeyError."""
    src = tmp_path / "src.parquet"
    _geoparquet_with_lonlat_xy(src, n=500)
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm")
    assert result.rows == 500


def test_passthrough_lon_lat_x_y_retain_their_original_values_streaming(tmp_path):
    """The whole point: the user's `lon`/`lat`/`x`/`y` attributes must survive
    untouched by the streaming path, not get dropped or overwritten."""
    src = tmp_path / "src.parquet"
    lon, lat = _geoparquet_with_lonlat_xy(src, n=500, seed=1)
    original = pq.read_table(src, columns=["lon", "lat", "x", "y"])
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm")

    out_attrs = pq.read_table(result.parquet, columns=["lon", "lat", "x", "y"])
    out_geom = pq.read_table(result.parquet, columns=["geometry.x", "geometry.y"])

    got = sorted(zip(out_attrs.column("lon").to_pylist(), out_attrs.column("lat").to_pylist(),
                     out_attrs.column("x").to_pylist(), out_attrs.column("y").to_pylist()))
    want = sorted(zip(original.column("lon").to_pylist(), original.column("lat").to_pylist(),
                      original.column("x").to_pylist(), original.column("y").to_pylist()))
    assert got == want

    # The geometry leaf really is the geographic coordinate, not a passthrough attribute.
    glon = np.asarray(out_geom.column("x"))
    glat = np.asarray(out_geom.column("y"))
    assert glon.min() >= -122.5 - 1e-6 and glon.max() <= -117.9 + 1e-6
    assert glat.min() >= 32.6 - 1e-6 and glat.max() <= 38.0 + 1e-6


def test_build_with_lonlat_xy_passthrough_columns_is_reproducible(tmp_path):
    """This column-collision shape gets its own determinism check: it once crashed the
    build outright (see the module docstring), so it is exactly the input a future
    regression in the collision-avoidance renaming is most likely to reach only on."""
    src = tmp_path / "src.parquet"
    _geoparquet_with_lonlat_xy(src, n=500, seed=2)

    a = co_geoparquet.build(src, tmp_path / "a.parquet", tmp_path / "a.gpqm")
    b = co_geoparquet.build(src, tmp_path / "b.parquet", tmp_path / "b.gpqm")

    assert a.parquet.read_bytes() == b.parquet.read_bytes()
