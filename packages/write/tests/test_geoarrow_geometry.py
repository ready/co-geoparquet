"""`GeoArrowGeometry`: decode once, answer everything.

The nesting walk runs once per streaming batch: `_flatten_with_counts` walks
it, and `_feature_stats` reads the cached `leaf`/`counts` instead of walking
again. These tests pin that behavior, and that every accessor agrees with the
free function behind it.
"""
import numpy as np
import pytest
import shapely
from shapely import LineString, MultiPolygon, Point, Polygon

from co_geoparquet.core.quantize import lonlat_to_xy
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
    g.extents()
    g.counts
    assert len(calls) == 1, f"walked {len(calls)} times, expected 1"


def test_mixed_families_are_refused():
    with pytest.raises(TypeError, match="mixes geometry families"):
        GeoArrowGeometry.from_wkb(_wkb([Point(0, 0), TRI]))


def test_extents_matches_feature_stats():
    """`extents()` is the cheap path for the one value the streaming batch
    prep wants; it must agree with the full computation.

    Both sides of this assertion come from the same `_feature_stats` call
    underneath (`extents()` is `_feature_stats(..., with_hilbert=False)[1]`,
    and `feature_stats()` is the same function with `with_hilbert=True`), so
    on its own this only pins internal self-consistency: mutating a wrong
    value INTO `_feature_stats`'s `ext` array leaves both sides equally wrong
    and the assertion still passes. `test_extents_matches_an_independently_computed_extent`
    below checks against a value computed a different way; this test stays
    to pin that `extents()` and `feature_stats()` don't diverge from each other."""
    g = GeoArrowGeometry.from_wkb(_wkb([TRI, BIG]))
    _h, ext, _keep, _lon, _lat, _finite = g.feature_stats()
    assert np.array_equal(g.extents(), ext)


def _independent_extents(polygons):
    """The quantized bbox extent per feature, computed straight from each
    polygon's own exterior ring coordinates via the same quantize grid
    `GeoArrowGeometry` uses -- independently of `_feature_stats`, so this
    catches a wrong value baked into `_feature_stats` itself, not just
    `extents()` and `feature_stats()` disagreeing with each other."""
    out = []
    for poly in polygons:
        lon, lat = zip(*poly.exterior.coords)
        x, y = lonlat_to_xy(np.asarray(lon, dtype=np.float64),
                            np.asarray(lat, dtype=np.float64))
        out.append(max(int(x.max()) - int(x.min()), int(y.max()) - int(y.min())))
    return out


def test_extents_matches_an_independently_computed_extent():
    """Unlike `test_extents_matches_feature_stats` above, the expected values
    here are computed independently of `_feature_stats` (straight off the
    fixture polygons' own coordinates), so a wrong `ext[i]` baked into
    `_feature_stats` itself -- not just a divergence between `extents()` and
    `feature_stats()` -- makes this fail."""
    g = GeoArrowGeometry.from_wkb(_wkb([TRI, BIG]))
    assert list(g.extents()) == _independent_extents([TRI, BIG])


def test_extents_skips_the_hilbert_index_but_feature_stats_does_not(monkeypatch):
    """`extents()` exists specifically to skip `feature_stats`'s Hilbert
    index (`with_hilbert=False`) -- the streaming batch prep takes `_h` from
    the sidecar instead, so computing one in `extents()` would be work
    nothing reads (see `GeoArrowGeometry.extents`'s docstring). Deleting
    `with_hilbert=False` (routing `extents()` through the same
    `with_hilbert=True` path as `feature_stats()`) leaves every value-based
    assertion in this file green, since the Hilbert index isn't part of
    `extents()`'s return value -- only spying on the call itself pins that
    the optimisation is actually there.

    Patches `co_geoparquet.io.geometry.xy_to_hilbert` (the name `_feature_stats`
    actually calls), not `co_geoparquet.core.hilbert.xy_to_hilbert`: `io/geometry.py`
    imports the function by name (`from ..core.hilbert import xy_to_hilbert`), so
    patching the origin module's attribute after that import leaves `io/geometry.py`'s
    own bound name -- the one `_feature_stats` calls -- untouched, and the spy would
    never see a call at all."""
    import co_geoparquet.io.geometry as geom_mod

    calls = []
    real = geom_mod.xy_to_hilbert
    monkeypatch.setattr(geom_mod, "xy_to_hilbert",
                        lambda *a, **kw: (calls.append(1), real(*a, **kw))[1])

    g = GeoArrowGeometry.from_wkb(_wkb([TRI, BIG]))
    g.extents()
    assert len(calls) == 0, "extents() must not compute the Hilbert index"

    g2 = GeoArrowGeometry.from_wkb(_wkb([TRI, BIG]))
    g2.feature_stats()
    assert len(calls) == 1, "feature_stats() must compute the Hilbert index"
