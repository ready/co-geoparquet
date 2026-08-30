"""Point geometries have no list nesting, so per-feature vertex counts cannot come
from walking list offsets. One vertex per feature is the right answer for points.
"""
import numpy as np
import pytest
from shapely import LineString, Point, Polygon, to_wkb

from cogp.io.prepare import _coords_and_counts, geometry_depth


def _wkb(geoms):
    return np.asarray([to_wkb(g) for g in geoms], dtype=object)


def test_points_decode_to_one_vertex_per_feature():
    x, y, counts = _coords_and_counts(
        _wkb([Point(-118.2, 34.0), Point(-122.4, 37.7), Point(-117.1, 32.7)]))
    assert counts.tolist() == [1, 1, 1]
    assert len(x) == 3 and len(y) == 3
    assert np.allclose(x, [-118.2, -122.4, -117.1])


def test_lines_still_decode_to_real_vertex_counts():
    _, _, counts = _coords_and_counts(
        _wkb([LineString([(0, 0), (1, 1), (2, 2)]), LineString([(3, 3), (4, 4)])]))
    assert counts.tolist() == [3, 2]


def test_polygons_still_decode_to_real_vertex_counts():
    _, _, counts = _coords_and_counts(
        _wkb([Polygon([(0, 0), (0, 1), (1, 1), (1, 0), (0, 0)])]))
    assert counts.tolist() == [5]


def test_coordinate_total_always_matches_the_sum_of_counts():
    for geoms in ([Point(0, 0), Point(1, 1)],
                  [LineString([(0, 0), (1, 1), (2, 2)])],
                  [Polygon([(0, 0), (0, 1), (1, 1), (1, 0), (0, 0)])]):
        x, _, counts = _coords_and_counts(_wkb(geoms))
        assert len(x) == counts.sum()


@pytest.mark.parametrize("geoms,depth", [
    ([Point(0, 0)], 0),
    ([LineString([(0, 0), (1, 1)])], 1),
    ([Polygon([(0, 0), (0, 1), (1, 1), (0, 0)])], 2),
])
def test_geometry_depth_discriminates_the_row_grain(geoms, depth):
    assert geometry_depth(_wkb(geoms)) == depth
