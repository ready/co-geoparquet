"""`GeoArrowGeometry`: decode once, answer everything.

The nesting walk runs once per streaming batch: `_flatten_with_counts` walks it,
and every accessor after the first reads the cached `leaf`/`counts`. These tests
pin that behavior.
"""
import numpy as np
import pytest
import shapely
from shapely import LineString, MultiPolygon, Point, Polygon

from co_geoparquet.io.geometry import GeoArrowGeometry


def _wkb(geoms):
    return np.asarray(shapely.to_wkb(np.asarray(geoms, dtype=object)), dtype=object)


TRI = Polygon([(0, 0), (1, 0), (1, 1), (0, 0)])
BIG = Polygon([(5, 5), (7, 5), (7, 7), (5, 5)])


@pytest.mark.parametrize("geoms,geom_type,depth", [
    ([Point(0, 0), Point(1, 1)], "Point", 0),
    ([LineString([(0, 0), (1, 1)])], "LineString", 1),
    ([TRI, BIG], "Polygon", 2),
    ([MultiPolygon([TRI, BIG])], "MultiPolygon", 3),
])
def test_depth_comes_from_the_type_not_a_nesting_walk(geoms, geom_type, depth):
    """`_decode_wkb` already resolves the type from the extension name, so
    depth is a dict lookup on a value the decode produced for free."""
    g = GeoArrowGeometry.from_wkb(_wkb(geoms))
    assert g.geom_type == geom_type
    assert g.depth == depth


def test_counts_are_per_feature_vertices():
    g = GeoArrowGeometry.from_wkb(_wkb([TRI, BIG]))
    assert list(g.counts) == [4, 4]


def test_an_empty_geometry_gets_zero_not_its_neighbours_count():
    """Deliberately not np.add.reduceat: for an empty group its start index
    equals the next one and it returns that element instead of 0."""
    g = GeoArrowGeometry.from_wkb(_wkb([Polygon(), TRI]))
    assert list(g.counts) == [0, 4]


def test_the_nesting_is_walked_once(monkeypatch):
    import co_geoparquet.io.geometry as mod
    calls = []
    real = mod._flatten_with_counts
    monkeypatch.setattr(mod, "_flatten_with_counts",
                        lambda cur: (calls.append(1), real(cur))[1])

    g = GeoArrowGeometry.from_wkb(_wkb([TRI, BIG]))
    g.counts
    g.coords()
    g.counts
    assert len(calls) == 1, f"walked {len(calls)} times, expected 1"


def test_mixed_families_are_refused():
    with pytest.raises(TypeError, match="mixes geometry families"):
        GeoArrowGeometry.from_wkb(_wkb([Point(0, 0), TRI]))
