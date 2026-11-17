"""Point coordinates are written exactly as they arrived.

The point pipeline used to write the DE-QUANTIZED grid value: ingest dropped the source
geometry, kept `__cogp_x`/`__cogp_y` as int32, and the writer reconstructed lon/lat from
them. That snapped every point to the 18.7mm ORDER=31 grid, so the artifact was never
bit-faithful to its input -- while paying float64 storage for about 31 bits per axis. The
line and polygon path never had this, because `build/geometry_builder.py` reads source
coordinates and quantizes only to derive the Hilbert key.

These tests fail against that old behaviour: a grid round trip leaves ZERO of 20,000 real
coordinates bit-identical, so `assert_array_equal` on the output is a sharp discriminator
rather than a formality.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

import co_geoparquet
from co_geoparquet.core.quantize import lonlat_to_xy, xy_to_lonlat


def _source(path, n=4000, seed=17):
    """GeoParquet points on deliberately un-grid-aligned coordinates."""
    from shapely import Point, to_wkb
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({
        "geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)], pa.binary()),
        "fid": pa.array(np.arange(n), pa.int64()),
    })
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), path)
    return lon, lat


def _written(path):
    t = pq.read_table(path)
    fid = t.column("fid").to_numpy()
    g = t.column("geometry").combine_chunks()
    return fid, np.asarray(g.field("x")), np.asarray(g.field("y"))


def test_the_grid_round_trip_really_does_lose_precision():
    """Guards the premise: if this ever passes, the tests below prove nothing."""
    rng = np.random.default_rng(3)
    lon = rng.uniform(-122.5, -117.9, 20_000)
    lat = rng.uniform(32.6, 38.0, 20_000)
    lon2, lat2 = xy_to_lonlat(*lonlat_to_xy(lon, lat))
    assert int(np.count_nonzero(lon2 == lon)) == 0
    assert np.abs(lon2 - lon).max() > 0


@pytest.mark.parametrize("encoding", ["geoarrow", "wkb"])
def test_written_coordinates_are_bit_identical_to_the_source(tmp_path, encoding):
    src = tmp_path / "src.parquet"
    lon, lat = _source(src)
    out = tmp_path / "out.parquet"
    co_geoparquet.build(str(src), str(out), str(tmp_path / "out.gpqm"),
               encoding=encoding, row_group_size=512)

    if encoding == "wkb":
        from shapely import from_wkb
        t = pq.read_table(out)
        fid = t.column("fid").to_numpy()
        pts = [from_wkb(b) for b in t.column("geometry").to_pylist()]
        gx = np.array([p.x for p in pts])
        gy = np.array([p.y for p in pts])
    else:
        fid, gx, gy = _written(out)

    # Output is Hilbert-sorted, so compare through the identity column.
    np.testing.assert_array_equal(gx, lon[fid])
    np.testing.assert_array_equal(gy, lat[fid])


def test_bbox_bounds_the_written_coordinates(tmp_path):
    """The `geo` bbox must describe what was written, not the grid it was indexed on."""
    src = tmp_path / "src.parquet"
    lon, lat = _source(src)
    out = tmp_path / "out.parquet"
    co_geoparquet.build(str(src), str(out), str(tmp_path / "out.gpqm"), row_group_size=512)

    geo = json.loads(pq.ParquetFile(out).schema_arrow.metadata[b"geo"])
    w, s, e, n = geo["columns"]["geometry"]["bbox"]
    _, gx, gy = _written(out)
    assert w == pytest.approx(gx.min(), abs=0) and e == pytest.approx(gx.max(), abs=0)
    assert s == pytest.approx(gy.min(), abs=0) and n == pytest.approx(gy.max(), abs=0)


def test_a_prequantized_input_still_builds(tmp_path):
    """The legacy direct-call contract: no exact columns, so the grid fallback is used.

    `build()` is documented as callable with a pre-quantized x/y/hilbert file. Such a file
    cannot be bit-faithful -- the exact values are already gone -- but it must still work.
    """
    from co_geoparquet.core.hilbert import xy_to_hilbert
    rng = np.random.default_rng(5)
    lon = rng.uniform(-122.5, -117.9, 500)
    lat = rng.uniform(32.6, 38.0, 500)
    x, y = lonlat_to_xy(lon, lat)
    t = pa.table({"__cogp_x": pa.array(x), "__cogp_y": pa.array(y),
                  "__cogp_hilbert": pa.array(xy_to_hilbert(x, y))})
    ing = tmp_path / "ing.parquet"
    pq.write_table(t, ing)

    from co_geoparquet.build.point_builder import PointBuilder
    from co_geoparquet.pipeline import PointConfig
    r = PointBuilder(PointConfig(out_parquet=str(tmp_path / "o.parquet"), out_manifest=str(tmp_path / "o.gpqm"),
                        row_group_size=128)).build(str(ing))
    assert r["rows"] == 500
    _, gx, gy = None, *(lambda t: (np.asarray(t.column("geometry").combine_chunks().field("x")),
                                   np.asarray(t.column("geometry").combine_chunks().field("y"))))(
        pq.read_table(tmp_path / "o.parquet"))
    # Grid-snapped, as that contract implies: every value lands on the quantiser's lattice.
    back_x, back_y = xy_to_lonlat(*lonlat_to_xy(gx, gy))
    np.testing.assert_array_equal(gx, back_x)
    np.testing.assert_array_equal(gy, back_y)
