"""Stage 1 of the streaming build: a cheap metadata sidecar.

Verifies `feature_metadata` produces one small row per feature - feature_index,
lod_input, cx, cy, ext - without going through the materialising geoarrow decode
path, and that its `lod_input` for the area selector matches the fixture's known
areas.

`cx`/`cy` are the quantized bounding-box CENTER (matching `io/geometry.py`'s
`GeoArrowGeometry.feature_stats` sort key), not a true centroid and not lon/lat
degrees -- see `feature_metadata`'s own docstring for why. `test_vertex_stream.py`
has the asymmetric-polygon regression test proving this SQL sidecar and that
numpy computation agree on the actual Hilbert value each produces.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.io.reader import GeoParquetReader


def _square_wkb(cx, cy, size):
    from shapely import Polygon, to_wkb
    return to_wkb(Polygon([(cx, cy), (cx, cy + size), (cx + size, cy + size),
                           (cx + size, cy), (cx, cy)]))


@pytest.fixture
def polygons(tmp_path):
    """3 squares of increasing size and increasing offset, `wkb`-named column,
    no `geo` metadata - the plain-Parquet convention test_duckdb.py's own tests use."""
    wkb = [_square_wkb(0, 0, 1.0), _square_wkb(10, 10, 2.0), _square_wkb(20, 20, 3.0)]
    p = tmp_path / "polys.parquet"
    pq.write_table(pa.table({"wkb": pa.array(wkb, type=pa.binary())}), p)
    return p


@pytest.fixture
def polygons_geometry_named(tmp_path):
    """Same 3 squares, but as real GeoParquet: `geometry` column plus `geo` metadata -
    the normal case this package's build path actually reads."""
    wkb = [_square_wkb(0, 0, 1.0), _square_wkb(10, 10, 2.0), _square_wkb(20, 20, 3.0)]
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    t = t.replace_schema_metadata({"geo": json.dumps(meta)})
    p = tmp_path / "polys_geo.parquet"
    pq.write_table(t, p)
    return p


@pytest.fixture
def buildings_with_class(tmp_path):
    from shapely import Polygon, to_wkb
    rng = np.random.default_rng(11)
    wkb, cls = [], []
    classes = ("motorway", "trunk", "primary", "residential")
    for i in range(50):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.5)
        wkb.append(_square_wkb(cx, cy, s))
        cls.append(classes[i % len(classes)])
    p = tmp_path / "b.parquet"
    pq.write_table(pa.table({"wkb": pa.array(wkb, type=pa.binary()),
                             "class": pa.array(cls)}), p)
    return p


def test_sidecar_area_matches_shapely_in_source_order(polygons):
    """`lod_input` (DuckDB's ST_Area) against shapely - a genuinely independent
    oracle, unlike a second DuckDB call - for the fixture's known 1x1, 2x2, 3x3
    squares, in source row order."""
    from shapely import area, from_wkb

    with GeoParquetReader(polygons) as r:
        t = r.sidecar(selector="area")
    assert t.num_rows == 3
    assert t.column("feature_index").to_pylist() == [0, 1, 2]

    wkb = np.asarray(pq.read_table(polygons).column("wkb").to_pylist(), dtype=object)
    want = area(from_wkb(wkb))
    got = np.asarray(t.column("lod_input").to_pylist(), dtype=np.float64)
    assert np.allclose(got, want)
    assert np.allclose(got, [1.0, 4.0, 9.0])


def test_cx_cy_are_the_quantized_bbox_center_not_a_lonlat_centroid(polygons):
    """cx/cy must be `io/geometry.py`'s `GeoArrowGeometry.feature_stats` sort key
    -- the QUANTIZED bounding-box center, `core.quantize`'s int32 grid -- not lon/lat
    degrees and not a true centroid. Checked two ways: the values are on the
    quantized grid (order of 1e8-1e9, not small lon/lat-sized numbers), and
    they land inside the independently-quantized bbox for each square."""
    from co_geoparquet.core.quantize import lonlat_to_xy

    with GeoParquetReader(polygons) as r:
        t = r.sidecar(selector="area")
    cx = np.asarray(t.column("cx").to_pylist())
    cy = np.asarray(t.column("cy").to_pylist())
    assert (np.abs(cx) > 1000).all(), "cx looks like a lon/lat degree, not a quantized int"
    assert (np.abs(cy) > 1000).all(), "cy looks like a lon/lat degree, not a quantized int"

    # squares at (0,0)-(1,1), (10,10)-(12,12), (20,20)-(23,23)
    bboxes = [(0, 0, 1, 1), (10, 10, 12, 12), (20, 20, 23, 23)]
    for (lon_lo, lat_lo, lon_hi, lat_hi), x, y in zip(bboxes, cx, cy):
        x0, y1 = lonlat_to_xy(np.array([lon_lo]), np.array([lat_lo]))  # y DEcreases with lat
        x1, y0 = lonlat_to_xy(np.array([lon_hi]), np.array([lat_hi]))
        assert x0[0] <= x <= x1[0]
        assert y0[0] <= y <= y1[0]


def test_class_selector_carries_class_column_without_computing_area(buildings_with_class):
    with GeoParquetReader(buildings_with_class) as r:
        t = r.sidecar(selector="class", class_column="class")
    src_classes = pq.read_table(buildings_with_class).column("class").to_pylist()
    assert t.column("lod_input").to_pylist() == src_classes


def test_geometry_named_column_works(polygons_geometry_named):
    with GeoParquetReader(polygons_geometry_named) as r:
        t = r.sidecar(selector="area")
    assert t.column("feature_index").to_pylist() == [0, 1, 2]
    got = np.asarray(t.column("lod_input").to_pylist(), dtype=np.float64)
    assert np.allclose(got, [1.0, 4.0, 9.0])


def test_row_order_is_preserved(tmp_path):
    """feature_index must align with source row order - a later stage joins on it.
    Areas are strictly decreasing here, so a sort-scrambled feature_index would be
    caught even if the *set* of values were still {0,1,2,...,9}."""
    from shapely import Polygon, to_wkb
    wkb = [to_wkb(Polygon([(i, i), (i, i + (10 - i)), (i + (10 - i), i + (10 - i)),
                            (i + (10 - i), i), (i, i)])) for i in range(10)]
    p = tmp_path / "ordered.parquet"
    pq.write_table(pa.table({"wkb": pa.array(wkb, type=pa.binary())}), p)

    with GeoParquetReader(p) as r:
        t = r.sidecar(selector="area")
    assert t.column("feature_index").to_pylist() == list(range(10))
    areas = t.column("lod_input").to_pylist()
    assert areas == sorted(areas, reverse=True)


def test_ext_is_the_quantized_bbox_extent(tmp_path):
    """`ext` - what the manifest's `max_extent` and the oversize rule read - is the
    feature's quantized bbox extent, `max(x1 - x0, y1 - y0)`, computed here straight off
    each polygon's own coordinates."""
    import numpy as np
    from shapely import Polygon, to_wkb
    from co_geoparquet.core.quantize import lonlat_to_xy

    polys = [Polygon([(-118.3, 34.0), (-118.29, 34.0), (-118.3, 34.001)]),
             Polygon([(-120.0, 35.0), (-119.0, 35.0), (-119.0, 35.5), (-120.0, 35.5)])]
    src = tmp_path / "ext.parquet"
    pq.write_table(pa.table({"wkb": pa.array([to_wkb(p) for p in polys], pa.binary())}), src)
    with GeoParquetReader(src) as r:
        got = r.sidecar(selector="area").column("ext").to_pylist()
    want = []
    for poly in polys:
        lon, lat = zip(*poly.exterior.coords)
        x, y = lonlat_to_xy(np.asarray(lon), np.asarray(lat))
        want.append(max(int(x.max()) - int(x.min()), int(y.max()) - int(y.min())))
    assert got == want
