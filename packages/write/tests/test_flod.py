import numpy as np
import pytest
from co_geoparquet.lod import AreaSelector, ClassSelector, FeatureSelector, FeatureStats, Ladder
from co_geoparquet.lod.feature_selector import StrokeSelector, build_strokes, level_codes

WORLD = float(2**31 - 1)


def test_big_features_appear_at_level_zero():
    areas = np.arange(1000, dtype=float)
    lv = AreaSelector(Ladder(level_bytes=None, n_levels=4)).levels(FeatureStats(area=areas))
    assert lv[np.argmax(areas)] == 0


def test_levels_are_monotone_in_area():
    rng = np.random.default_rng(0)
    areas = np.sort(rng.uniform(1, 1e6, 500))[::-1]
    lv = AreaSelector(Ladder(level_bytes=None, n_levels=4)).levels(FeatureStats(area=areas))
    assert np.all(np.diff(lv.astype(int)) >= 0), "larger features must never appear later"


def test_dtype_and_range():
    lv = AreaSelector(Ladder(level_bytes=None, n_levels=4)).levels(
        FeatureStats(area=np.array([1.0, 1e18])))
    assert lv.dtype == np.uint8 and lv.max() <= 4


def test_the_ladder_is_never_degenerate():
    """The failure that made a 2.96M-feature artifact render nothing at low zoom:
    every feature fell through to the finest level (RESULTS §21)."""
    rng = np.random.default_rng(3)
    for scale in (1e-9, 1.0, 1e12):          # area units must not matter
        areas = rng.lognormal(0, 2, 100_000) * scale
        lv = AreaSelector(Ladder(level_bytes=None, n_levels=4)).levels(FeatureStats(area=areas))
        counts = np.bincount(lv, minlength=5)
        assert counts[0] > 0, f"level 0 empty at scale {scale}"
        assert (counts[:4] > 0).all(), f"an intermediate level is empty at scale {scale}"
        assert counts[0] < counts[4], "the ladder must widen, not invert"


def test_targets_are_hit_exactly():
    areas = np.arange(10_000, dtype=float)
    lv = AreaSelector(Ladder(level_bytes=None, targets=[10, 100, 1000, 4000])).levels(FeatureStats(area=areas))
    for i, t in enumerate([10, 100, 1000, 4000]):
        assert int((lv <= i).sum()) == t, f"level {i}"


def test_areas_in_any_unit_give_the_same_ladder():
    """Rank-based, so degrees-squared vs metres-squared must not change anything."""
    rng = np.random.default_rng(5)
    a = rng.lognormal(0, 1.5, 5000)
    assert np.array_equal(AreaSelector(Ladder(level_bytes=None)).levels(FeatureStats(area=a)), AreaSelector(Ladder(level_bytes=None)).levels(FeatureStats(area=a * 3.56e13)))


def test_nan_areas_go_last_rather_than_crashing():
    a = np.array([5.0, np.nan, 100.0, 1.0])
    lv = AreaSelector(Ladder(level_bytes=None, targets=[1, 2, 3])).levels(FeatureStats(area=a))
    assert lv[2] == 0, "largest real area leads"
    assert lv[1] == 3, "nan sorts to the end"


def test_class_order_maps_to_levels():
    classes = np.array(["motorway", "residential", "trunk", "service"])
    order = ["motorway", "trunk", "primary", "secondary", "residential", "service"]
    lv = ClassSelector(order, Ladder(level_bytes=None, n_levels=3)).levels(FeatureStats(classes=classes))
    assert lv[0] == 0
    assert lv[2] < lv[1]
    assert lv[3] >= lv[1]


def test_unknown_classes_go_to_the_finest_level():
    assert ClassSelector(["motorway"], Ladder(level_bytes=None, n_levels=4)).levels(FeatureStats(classes=np.array(["mystery"])))[0] == 4


def test_class_levels_are_stable_and_uint8():
    classes = np.array(["motorway"] * 3 + ["service"] * 3)
    lv = ClassSelector(["motorway", "service"], Ladder(level_bytes=None, n_levels=2)).levels(FeatureStats(classes=classes))
    assert lv.dtype == np.uint8
    assert lv[0] == lv[1] == lv[2] and lv[3] == lv[4] == lv[5]


def test_empty_class_order_sends_everything_to_the_finest_level():
    lv = ClassSelector([], Ladder(level_bytes=None, n_levels=3)).levels(
        FeatureStats(classes=np.array(["a", "b"])))
    assert np.all(lv == 3)


# ---------------------------------------------------------------------------
# The byte-capped ladder (docs/guide/creating-artifacts.md, "How a feature ends up
# on a level"). The count ladder above cuts at a fraction of the FEATURE
# COUNT; what the reader actually pays for is BYTES, and a building averages
# 25 vertices against a road segment's 8, so the two ladders differ by 15-25x
# in first-paint bytes for the same shape of cut.
# ---------------------------------------------------------------------------


def _cum_bytes_per_level(lv, byte_per_feature, n_levels):
    """Cumulative raw bytes at each budgeted level, i.e. what the reader fetches
    to paint level L (the reader always fetches L0..L inclusive)."""
    byte_per_feature = np.asarray(byte_per_feature, dtype=np.int64)
    return [int(byte_per_feature[np.asarray(lv) <= L].sum()) for L in range(n_levels)]


def test_every_level_stays_within_its_budget_plus_one_feature():
    """The cut is what bounds first paint, so the overshoot must be bounded by
    ONE feature, not by "roughly the budget"."""
    rng = np.random.default_rng(0)
    npoints = rng.integers(3, 400, 5_000)
    areas = rng.lognormal(0, 2, 5_000)
    level_bytes, ratio, n_levels = 8_192, 4, 4

    lv = AreaSelector(Ladder(level_bytes=level_bytes, n_levels=n_levels,
                             ratio=ratio)).levels(
        FeatureStats(area=areas, npoints=npoints))
    byte_per_feature = npoints * Ladder.BYTES_PER_VERTEX
    biggest = int(byte_per_feature.max())
    for L, got in enumerate(_cum_bytes_per_level(lv, byte_per_feature, n_levels)):
        budget = level_bytes * ratio ** L
        assert got <= budget + biggest, f"level {L}: {got} B against a {budget} B budget"


def test_levels_are_monotone_in_rank():
    rng = np.random.default_rng(1)
    areas = np.sort(rng.uniform(1, 1e6, 800))[::-1]
    lv = AreaSelector(Ladder(level_bytes=4096)).levels(
        FeatureStats(area=areas, npoints=rng.integers(2, 50, 800)))
    assert np.all(np.diff(lv.astype(int)) >= 0), "a larger feature must never appear later"


def test_the_byte_ladder_is_deterministic():
    rng = np.random.default_rng(2)
    areas, npoints = rng.lognormal(0, 2, 2_000), rng.integers(2, 90, 2_000)
    stats = FeatureStats(area=areas, npoints=npoints)
    a = AreaSelector(Ladder(level_bytes=16_384)).levels(stats)
    b = AreaSelector(Ladder(level_bytes=16_384)).levels(stats)
    assert np.array_equal(a, b)


def test_n_levels_budgeted_levels_plus_one_remainder():
    """`n_levels` is the number of BUDGETED levels; everything past the coarsest
    budget lands in one remainder level, the same five-layer shape the count
    ladder produces at n_levels=4."""
    rng = np.random.default_rng(3)
    npoints = np.full(4_000, 10)
    lv = AreaSelector(Ladder(level_bytes=10 * Ladder.BYTES_PER_VERTEX, n_levels=4,
                             ratio=4)).levels(
        FeatureStats(area=rng.lognormal(0, 2, 4_000), npoints=npoints))
    assert lv.max() == 4
    assert sorted(np.unique(lv).tolist()) == [0, 1, 2, 3, 4]


def test_byte_ladder_dtype_and_range():
    lv = AreaSelector(Ladder(level_bytes=64)).levels(
        FeatureStats(area=np.array([1.0, 1e18]), npoints=np.array([3, 3])))
    assert lv.dtype == np.uint8 and lv.max() <= 4


def test_level_zero_is_never_empty_when_every_feature_busts_the_budget():
    """A single feature larger than `level_bytes` must still get level 0 - an
    empty L0 is the failure mode that makes a low-zoom view render nothing
    (RESULTS §21, the same failure `test_the_ladder_is_never_degenerate` pins
    down for the count ladder)."""
    npoints = np.full(20, 10_000)                      # 160 KB each
    lv = AreaSelector(Ladder(level_bytes=1024)).levels(
        FeatureStats(area=np.arange(20, dtype=float), npoints=npoints))
    assert (lv == 0).sum() == 1, "exactly the coarsest feature is admitted"
    assert lv[np.argmax(np.arange(20, dtype=float))] == 0


def test_zero_vertex_features_never_crash_and_carry_no_bytes():
    npoints = np.zeros(50, dtype=np.int64)
    lv = AreaSelector(Ladder(level_bytes=1024)).levels(
        FeatureStats(area=np.arange(50, dtype=float), npoints=npoints))
    assert np.all(lv == 0), "no bytes consumed, so nothing is pushed off level 0"


def test_unrenderable_features_carry_no_bytes_into_any_budget():
    """An unrenderable feature is forced to NULL_LEVEL downstream, so letting
    its (possibly huge) geometry consume a level's budget would shrink L0 for
    no rendering benefit."""
    areas = np.array([10.0, 9.0, 8.0, 7.0])
    npoints = np.array([100_000, 4, 4, 4])
    renderable = np.array([False, True, True, True])
    lv = AreaSelector(Ladder(level_bytes=200)).levels(
        FeatureStats(area=areas, npoints=npoints, renderable=renderable))
    assert lv[1] == lv[2] == lv[3] == 0, "the huge unrenderable feature stole no budget"


def test_cut_by_bytes_assigns_the_remainder_level_to_unranked_features():
    """`rank_order` may be a SUBSET of the features (unknown classes, and
    unrenderable rows, are left out); anything absent gets the remainder level
    and contributes nothing to any budget."""
    lv = Ladder(level_bytes=64, n_levels=3, ratio=4).cut_by_bytes(
        np.array([2, 0]), np.array([16, 1_000_000, 16]))
    assert lv.tolist() == [0, 3, 0]


def test_class_rank_orders_before_length():
    order = ["motorway", "trunk"]
    classes = np.array(["trunk", "motorway", "trunk"])
    lengths = np.array([100.0, 1.0, 200.0])
    ranked = ClassSelector(order).rank(
        FeatureStats(classes=classes, length=lengths))
    assert ranked.tolist() == [1, 2, 0]


def test_area_ranking_matches_the_count_ladders_own_ordering():
    """Both ladders must rank identically, or switching `level_bytes` on and off
    would reorder features for reasons unrelated to the budget."""
    rng = np.random.default_rng(4)
    areas = rng.lognormal(0, 2, 500)
    order = AreaSelector().rank(FeatureStats(area=areas))
    assert np.array_equal(order, np.argsort(-areas, kind="stable"))


def test_a_split_class_keeps_its_longest_segments_at_the_coarser_level():
    """The byte cap can split one class across two levels. When it does, the
    segments dropped from the coarser level must be the SHORT ones (sub-pixel
    at the zoom where that level is the finest thing on screen), not an
    arbitrary subset - see the spec's "Ranking within the selector"."""
    classes = np.array(["motorway"] * 8)
    lengths = np.array([1.0, 8.0, 2.0, 7.0, 3.0, 6.0, 4.0, 5.0])
    npoints = np.full(8, 4)                     # 64 B each
    lv = ClassSelector(["motorway"], Ladder(level_bytes=128, n_levels=2,
                                            ratio=4)).levels(
        FeatureStats(classes=classes, npoints=npoints, length=lengths))
    assert lv[1] == 0 and lv[3] == 0, "the two longest segments lead"
    assert lv[0] > 0, "the shortest segment is not in level 0"
    for i in range(8):
        for j in range(8):
            if lengths[i] > lengths[j]:
                assert lv[i] <= lv[j], "a longer segment must never appear later"


def test_unknown_classes_still_go_to_the_finest_level():
    """Unchanged from the count ladder: better to show them late than to drop
    them - and never to promote them into a budgeted level just because the
    dataset happened to be small."""
    lv = ClassSelector(["motorway"], Ladder(level_bytes=1 << 20, n_levels=4)).levels(
        FeatureStats(classes=np.array(["mystery", "motorway"]),
                     npoints=np.array([4, 4]), length=np.array([1.0, 1.0])))
    assert lv[0] == 4
    assert lv[1] == 0


def test_area_selector_on_lines_is_source_order():
    """Why lines need their own selector: ST_Area of a line is 0, so every key ties."""
    lv = AreaSelector(Ladder(level_bytes=None, targets=[2])).levels(
        FeatureStats(area=np.zeros(10)))
    assert lv.tolist() == [0, 0] + [1] * 8


def _seg(x0, y0, x1, y1):
    """`FeatureStats.ends` row for a straight 2-vertex segment."""
    return [x0, y0, x1, y1, x0, y0, x1, y1]


def test_strokes_continue_straight_through_a_crossing():
    # A + crossing at (10, 10): west, east, south, north arms.
    ends = np.array([_seg(0, 10, 10, 10), _seg(10, 10, 20, 10),
                     _seg(10, 0, 10, 10), _seg(10, 10, 10, 20)])
    s = build_strokes(ends)
    assert s[0] == s[1] and s[2] == s[3] and s[0] != s[2]


def test_a_t_junction_keeps_the_through_road_and_ends_the_stem():
    ends = np.array([_seg(0, 10, 10, 10), _seg(10, 10, 20, 10), _seg(10, 10, 10, 0)])
    s = build_strokes(ends)
    assert s[0] == s[1] != s[2]


def test_a_sharp_turn_breaks_the_stroke():
    ends = np.array([_seg(0, 0, 10, 0), _seg(10, 0, 0, 3)])      # ~163 degree turn
    s = build_strokes(ends)
    assert s[0] != s[1]
    assert build_strokes(ends, max_deflection=180.0).tolist() == [0, 0]


def test_strokes_chain_transitively_and_skip_non_lines():
    ends = np.array([_seg(0, 0, 1, 0), _seg(1, 0, 2, 0), _seg(2, 0, 3, 0),
                     [-1] * 8])
    assert build_strokes(ends).tolist() == [0, 0, 0, 3]


def _grid_network(n=20, step=100):
    """An n x n street grid of unit segments: 2n straight strokes of n segments each."""
    ends, length = [], []
    for i in range(n + 1):
        for j in range(n):
            ends.append(_seg(j * step, i * step, (j + 1) * step, i * step))
            ends.append(_seg(i * step, j * step, i * step, (j + 1) * step))
    ends = np.array(ends) + 1_000
    return FeatureStats(ends=ends, length=np.full(len(ends), float(step)),
                        npoints=np.full(len(ends), 2))


def test_stroke_selector_assigns_whole_strokes_to_a_level():
    stats = _grid_network()
    sel = StrokeSelector(Ladder(level_bytes=10 * 20 * 2 * Ladder.BYTES_PER_VERTEX))
    lv = sel.levels(stats)
    for sid in np.unique(sel.strokes):
        assert len(np.unique(lv[sel.strokes == sid])) == 1, "a stroke is never split"


def test_stroke_levels_hold_contiguous_code_ranges():
    rng = np.random.default_rng(20)
    n = 3_000
    x = rng.integers(0, 10**6, n)
    ends = np.column_stack([x, x, x + 5, x, x, x, x + 5, x])      # isolated segments
    stats = FeatureStats(ends=ends, length=rng.lognormal(8, 2, n),
                         npoints=rng.integers(2, 30, n))
    sel = StrokeSelector(Ladder(level_bytes=4096))
    lv = sel.levels(stats)
    ranges = level_codes(lv, sel.codes)
    for (lo, _hi), (_lo2, hi2) in zip(ranges, ranges[1:]):
        assert hi2 <= lo, f"levels out of code order {ranges}"
    assert (lv == 0).sum() > 0


def test_stroke_level_zero_stays_within_budget_plus_one_stroke():
    stats = _grid_network(40)
    budget = 2_000 * Ladder.BYTES_PER_VERTEX
    sel = StrokeSelector(Ladder(level_bytes=budget))
    lv = sel.levels(stats)
    one_stroke = 40 * 2 * Ladder.BYTES_PER_VERTEX
    assert 0 < (lv == 0).sum() * 2 * Ladder.BYTES_PER_VERTEX <= budget + one_stroke


def test_stroke_code_is_the_tolerance_where_the_stroke_is_min_pixels_long():
    from co_geoparquet.core.simplify import quantize_errors
    stats = FeatureStats(ends=np.array([_seg(0, 0, 1, 0), _seg(1, 0, 2, 0)]) + 5,
                         length=np.array([800.0, 800.0]), npoints=np.array([2, 2]))
    sel = StrokeSelector(Ladder())
    sel.levels(stats)
    assert sel.codes.tolist() == [quantize_errors(1600.0 / 8)] * 2


def test_for_name_builds_the_stroke_selector():
    assert isinstance(FeatureSelector.for_name("stroke"), StrokeSelector)
