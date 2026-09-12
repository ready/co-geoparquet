"""Point geometries have no list nesting, so per-feature vertex counts cannot come
from walking list offsets. One vertex per feature is the right answer for points.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import LineString, MultiPolygon, Point, Polygon, to_wkb

import co_geoparquet
from co_geoparquet.io.geometry import GeoArrowGeometry


def _wkb(geoms):
    return np.asarray([to_wkb(g) for g in geoms], dtype=object)


def _decode(wkb):
    """Decode a numpy object array of WKB bytes via `GeoArrowGeometry`, the
    public decode path (`_coords_from_array` was a zero-caller duplicate of
    this and has been removed)."""
    geom = GeoArrowGeometry.from_wkb(wkb)
    lon, lat = geom.coords()
    return lon, lat, geom.counts


def test_points_decode_to_one_vertex_per_feature():
    x, y, counts = _decode(
        _wkb([Point(-118.2, 34.0), Point(-122.4, 37.7), Point(-117.1, 32.7)]))
    assert counts.tolist() == [1, 1, 1]
    assert len(x) == 3 and len(y) == 3
    assert np.allclose(x, [-118.2, -122.4, -117.1])


def test_lines_still_decode_to_real_vertex_counts():
    _, _, counts = _decode(
        _wkb([LineString([(0, 0), (1, 1), (2, 2)]), LineString([(3, 3), (4, 4)])]))
    assert counts.tolist() == [3, 2]


def test_polygons_still_decode_to_real_vertex_counts():
    _, _, counts = _decode(
        _wkb([Polygon([(0, 0), (0, 1), (1, 1), (1, 0), (0, 0)])]))
    assert counts.tolist() == [5]


def test_coordinate_total_always_matches_the_sum_of_counts():
    for geoms in ([Point(0, 0), Point(1, 1)],
                  [LineString([(0, 0), (1, 1), (2, 2)])],
                  [Polygon([(0, 0), (0, 1), (1, 1), (1, 0), (0, 0)])]):
        x, _, counts = _decode(_wkb(geoms))
        assert len(x) == counts.sum()


def test_empty_polygon_between_two_real_ones_gets_zero_not_borrowed_count():
    # np.add.reduceat's empty-group trap: an EMPTY polygon must count as 0 vertices,
    # not silently inherit the following feature's count.
    tri = Polygon([(0, 0), (1, 0), (0, 1)])  # closes to 4 coords
    x, _, counts = _decode(_wkb([tri, Polygon(), tri]))
    assert counts.tolist() == [4, 0, 4]
    assert len(x) == counts.sum()


def test_empty_polygon_first_gets_zero_not_borrowed_count():
    tri = Polygon([(0, 0), (1, 0), (0, 1)])
    _, _, counts = _decode(_wkb([Polygon(), tri]))
    assert counts.tolist() == [0, 4]


def test_multipolygon_composes_ring_counts_correctly():
    tri = Polygon([(0, 0), (1, 0), (0, 1)])
    mp = MultiPolygon([tri, tri])
    _, _, counts = _decode(_wkb([mp]))
    assert counts.tolist() == [8]


def test_polygon_plus_multipolygon_composes_correctly():
    tri = Polygon([(0, 0), (1, 0), (0, 1)])
    mp = MultiPolygon([tri, tri])
    _, _, counts = _decode(_wkb([tri, mp]))
    assert counts.tolist() == [4, 8]


def test_all_empty_input_raises_actionable_error_not_geoarrow_internals():
    with pytest.raises(ValueError, match="empty"):
        _decode(_wkb([Polygon(), Polygon()]))


def test_all_empty_geometry_column_raises_actionable_error_through_public_build(tmp_path):
    """An all-empty/null geometry column used to raise a bare
    `AttributeError: 'pyarrow.lib.DataType' object has no attribute 'spec'`
    out of `co_geoparquet.build()` (GeoArrow's own dispatch, `obj.type.spec`,
    called on a plain non-extension DataType when it cannot resolve ANY
    geometry type). The clear message lived only in the dead
    `_coords_from_array`, which no production caller reached. It is now raised
    from `_decode_wkb` itself, so every path through the public API gets it -
    pinned here through `co_geoparquet.build()`, not the decode primitive
    directly."""
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "geometry_types": []}}}
    wkb = pa.array([to_wkb(Polygon()), to_wkb(Polygon())], type=pa.binary())
    table = pa.table({"geometry": wkb, "note": pa.array(["a", "b"])})
    table = table.replace_schema_metadata({b"geo": json.dumps(geo).encode()})
    src = tmp_path / "all_empty.parquet"
    pq.write_table(table, src)

    with pytest.raises(ValueError, match="empty or null"):
        co_geoparquet.build(str(src), str(tmp_path / "out.parquet"), str(tmp_path / "out.gpqm"))


@pytest.mark.parametrize("geoms,depth", [
    ([Point(0, 0)], 0),
    ([LineString([(0, 0), (1, 1)])], 1),
    ([Polygon([(0, 0), (0, 1), (1, 1), (0, 0)])], 2),
])
def test_geometry_depth_discriminates_the_row_grain(geoms, depth):
    assert GeoArrowGeometry.from_wkb(_wkb(geoms)).depth == depth
