"""A passthrough attribute column named `lon`/`lat` (or `x`/`y`) — extremely
common, e.g. the DuckDB recipe in the README that builds geometry from lon/lat
columns and keeps them — used to crash `co_geoparquet.build(src, out, streaming=True)`:

    KeyError: 'Field "lon" exists 2 times in schema'

`build_streaming`'s sort query (build/stream.py) aliases the pipeline's exact
source coordinates as `s.__cogp_lon AS lon, s.__cogp_lat AS lat` (and the grid
coordinates as `s.__cogp_x AS x, s.__cogp_y AS y`), while a user's own `lon`/
`lat`/`x`/`y` attribute column rides through unchanged in `s.* EXCLUDE (...)` -
so the projection ends up with two columns of the same name. The in-memory
path (`build/feature.py`) never hits this: it looks its coordinates up under
the reserved `__cogp_*` names directly and never renames a passthrough column.

This is the streaming counterpart to `tests/test_column_collision.py` (which
pins the in-memory path for `x`/`y`, `lod_level`, and the `__cogp_` prefix
itself) - same bug class, `streaming=True` code path.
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
    """The exact reproduction case: `streaming=True` on an input with `lon`/
    `lat`/`x`/`y` attribute columns must not crash with a duplicate-field
    KeyError."""
    src = tmp_path / "src.parquet"
    _geoparquet_with_lonlat_xy(src, n=500)
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm",
                        streaming=True)
    assert result.rows == 500


def test_non_streaming_build_with_lon_lat_x_y_passthrough_columns_succeeds(tmp_path):
    """Same input through the in-memory path - already worked, pinned here so
    the byte-identity test below has a known-good baseline on both sides."""
    src = tmp_path / "src.parquet"
    _geoparquet_with_lonlat_xy(src, n=500)
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm",
                        streaming=False)
    assert result.rows == 500


def test_passthrough_lon_lat_x_y_retain_their_original_values_streaming(tmp_path):
    """The whole point: the user's `lon`/`lat`/`x`/`y` attributes must survive
    untouched by the streaming path, not get dropped or overwritten."""
    src = tmp_path / "src.parquet"
    lon, lat = _geoparquet_with_lonlat_xy(src, n=500, seed=1)
    original = pq.read_table(src, columns=["lon", "lat", "x", "y"])
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm",
                        streaming=True)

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


def test_streaming_and_in_memory_outputs_are_byte_identical_with_lonlat_xy_passthrough(
        tmp_path):
    """The repo's existing byte-identity guarantee (see
    tests/test_stream_geoarrow_geoparquet.py) must hold for this input shape
    too: streaming and in-memory builds of the same source produce the exact
    same Parquet bytes, and manifests whose layer arrays agree (the manifest
    *header* legitimately differs - the streaming path stamps `"streaming":
    True` into it - so header bytes are not part of the byte-identity
    guarantee; see `build/stream.py`'s `build_streaming` docstring)."""
    from co_geoparquet.manifest.format import read_manifest

    src = tmp_path / "src.parquet"
    _geoparquet_with_lonlat_xy(src, n=500, seed=2)

    (tmp_path / "mem").mkdir()
    (tmp_path / "stream").mkdir()
    mem_parquet = tmp_path / "mem" / "out.parquet"
    mem_manifest = tmp_path / "mem" / "out.gpqm"
    stream_parquet = tmp_path / "stream" / "out.parquet"
    stream_manifest = tmp_path / "stream" / "out.gpqm"

    co_geoparquet.build(src, mem_parquet, mem_manifest, streaming=False)
    co_geoparquet.build(src, stream_parquet, stream_manifest, streaming=True)

    pb_mem = mem_parquet.read_bytes()
    pb_stream = stream_parquet.read_bytes()
    assert pb_mem == pb_stream, (
        f"Parquet bytes differ: in-memory {len(pb_mem)} B vs streaming {len(pb_stream)} B")

    m_mem = read_manifest(str(mem_manifest))
    m_stream = read_manifest(str(stream_manifest))
    assert len(m_mem.layers) == len(m_stream.layers)
    assert len(m_mem.layers) >= 1
    fields = ("hilbert_start", "row_start", "row_count",
              "byte_offset_geom", "byte_length_geom")
    for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
        for field in fields:
            va, vb = getattr(la, field), getattr(lb, field)
            assert np.array_equal(va, vb), f"layer {i} field {field!r} differs"
