import numpy as np
import pytest
from shapely import LineString, Point, Polygon, get_coordinates, get_num_coordinates, from_wkb, to_wkb
from co_geoparquet.io.prepare import features_from_wkb
from co_geoparquet.core.quantize import lonlat_to_xy


def _wkb(geoms):
    return np.asarray([to_wkb(g) for g in geoms], dtype=object)


def test_coordinates_match_a_per_feature_shapely_decode():
    """GeoArrow is only usable if it is exactly equivalent to the obvious slow route."""
    geoms = [Polygon([(-118 + i*0.01, 34), (-118 + i*0.01, 34.02),
                      (-117.98 + i*0.01, 34.02), (-118 + i*0.01, 34)]) for i in range(50)]
    feats, _, nv = features_from_wkb(_wkb(geoms), np.zeros(50, int))
    for i, gg in enumerate(geoms):
        c = get_coordinates(gg)
        x, y = lonlat_to_xy(c[:, 0], c[:, 1])
        assert np.array_equal(feats[i]["xs"], x), f"feature {i} xs"
        assert np.array_equal(feats[i]["ys"], y), f"feature {i} ys"


def test_vertex_counts_match_shapely_for_polygons_and_lines():
    """Counts come from composing GeoArrow's nested offsets, not from shapely."""
    for geoms in ([Polygon([(-118, 34), (-118, 34.01), (-117.99, 34.01), (-118, 34)]),
                   Polygon([(-117, 33), (-117, 33.02), (-116.98, 33.02),
                            (-116.98, 33), (-117, 33)])],
                  [LineString([(-118, 34 + j*0.001) for j in range(k)]) for k in (2, 5, 9, 30)]):
        w = _wkb(geoms)
        _, _, nv = features_from_wkb(w, np.zeros(len(geoms), int))
        assert np.array_equal(nv, get_num_coordinates(from_wkb(w)))


def test_mixed_polygon_and_multipolygon_takes_the_fast_path():
    """Real building data is Polygon plus a few MultiPolygon; GeoArrow promotes both to
    one homogeneous type, so this must not be rejected."""
    from shapely import MultiPolygon
    p = Polygon([(-118, 34), (-118, 34.01), (-117.99, 34.01), (-118, 34)])
    q = Polygon([(-117, 33), (-117, 33.01), (-116.99, 33.01), (-117, 33)])
    geoms = [p, MultiPolygon([p, q]), q]
    feats, _, nv = features_from_wkb(_wkb(geoms), np.zeros(3, int))
    assert len(feats) == 3
    assert np.array_equal(nv, get_num_coordinates(from_wkb(_wkb(geoms))))


def test_a_genuinely_mixed_column_is_rejected_loudly():
    """Silently falling back would hide a 2.4x regression behind correct output."""
    geoms = [Point(-118, 34), Polygon([(-118, 34), (-118, 34.01), (-117.99, 34.01), (-118, 34)])]
    with pytest.raises(TypeError, match="split it by geometry type"):
        features_from_wkb(_wkb(geoms), np.zeros(2, int))


def test_degenerate_features_are_dropped_without_shifting_ids():
    geoms = [LineString([(-118, 34), (-117, 35)]),
             LineString([(-116, 33), (-115, 32)]),
             LineString([(-114, 31), (-113, 30)])]
    feats, _, _ = features_from_wkb(_wkb(geoms), np.array([0, 1, 2]), min_vertices=3)
    assert feats == []
    feats, _, _ = features_from_wkb(_wkb(geoms), np.zeros(3, int),
                                    ids=np.array([5, 6, 7]))
    assert [f["id"] for f in feats] == [5, 6, 7]


def test_importance_levels_travel_with_their_features():
    geoms = [LineString([(-118, 34), (-117, 35)]),
             LineString([(-118, 34), (-117, 35), (-116, 36)])]
    feats, _, _ = features_from_wkb(_wkb(geoms), np.array([2, 3]))
    assert [f["importance_level"] for f in feats] == [2, 3]
