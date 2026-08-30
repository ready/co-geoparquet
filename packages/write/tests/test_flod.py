import numpy as np
import pytest
from cogp.lod.feature import levels_by_area, levels_by_class

WORLD = float(2**31 - 1)


def test_big_features_appear_at_level_zero():
    areas = np.arange(1000, dtype=float)
    lv = levels_by_area(areas, n_levels=4)
    assert lv[np.argmax(areas)] == 0


def test_levels_are_monotone_in_area():
    rng = np.random.default_rng(0)
    areas = np.sort(rng.uniform(1, 1e6, 500))[::-1]
    lv = levels_by_area(areas, n_levels=4)
    assert np.all(np.diff(lv.astype(int)) >= 0), "larger features must never appear later"


def test_dtype_and_range():
    lv = levels_by_area(np.array([1.0, 1e18]), n_levels=4)
    assert lv.dtype == np.uint8 and lv.max() <= 4


def test_the_ladder_is_never_degenerate():
    """The failure that made a 2.96M-feature artifact render nothing at low zoom:
    every feature fell through to the finest level (RESULTS §21)."""
    rng = np.random.default_rng(3)
    for scale in (1e-9, 1.0, 1e12):          # area units must not matter
        areas = rng.lognormal(0, 2, 100_000) * scale
        lv = levels_by_area(areas, n_levels=4)
        counts = np.bincount(lv, minlength=5)
        assert counts[0] > 0, f"level 0 empty at scale {scale}"
        assert (counts[:4] > 0).all(), f"an intermediate level is empty at scale {scale}"
        assert counts[0] < counts[4], "the ladder must widen, not invert"


def test_targets_are_hit_exactly():
    areas = np.arange(10_000, dtype=float)
    lv = levels_by_area(areas, targets=[10, 100, 1000, 4000])
    for i, t in enumerate([10, 100, 1000, 4000]):
        assert int((lv <= i).sum()) == t, f"level {i}"


def test_areas_in_any_unit_give_the_same_ladder():
    """Rank-based, so degrees-squared vs metres-squared must not change anything."""
    rng = np.random.default_rng(5)
    a = rng.lognormal(0, 1.5, 5000)
    assert np.array_equal(levels_by_area(a), levels_by_area(a * 3.56e13))


def test_nan_areas_go_last_rather_than_crashing():
    a = np.array([5.0, np.nan, 100.0, 1.0])
    lv = levels_by_area(a, targets=[1, 2, 3])
    assert lv[2] == 0, "largest real area leads"
    assert lv[1] == 3, "nan sorts to the end"


def test_class_order_maps_to_levels():
    classes = np.array(["motorway", "residential", "trunk", "service"])
    order = ["motorway", "trunk", "primary", "secondary", "residential", "service"]
    lv = levels_by_class(classes, order, n_levels=3)
    assert lv[0] == 0
    assert lv[2] < lv[1]
    assert lv[3] >= lv[1]


def test_unknown_classes_go_to_the_finest_level():
    assert levels_by_class(np.array(["mystery"]), ["motorway"], n_levels=4)[0] == 4


def test_class_levels_are_stable_and_uint8():
    classes = np.array(["motorway"] * 3 + ["service"] * 3)
    lv = levels_by_class(classes, ["motorway", "service"], n_levels=2)
    assert lv.dtype == np.uint8
    assert lv[0] == lv[1] == lv[2] and lv[3] == lv[4] == lv[5]


def test_empty_class_order_sends_everything_to_the_finest_level():
    assert np.all(levels_by_class(np.array(["a", "b"]), [], n_levels=3) == 3)
