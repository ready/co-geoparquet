"""Feature LOD: how `lod.assign` ranks shapes and cuts the ranking into levels.

Driven through `assign_levels(sidecar=...)` with made-up Stage-1 rows (the `lod_levels`
fixture), so each rule is checked on exactly the measurements it reads.
"""
import json

import numpy as np
import pytest
from co_geoparquet import lod
from co_geoparquet.columns import STROKE_CODE_COLUMN
from co_geoparquet.core.simplify import quantize_errors

WORLD = float(2**31 - 1)
B = lod.BYTES_PER_VERTEX


def _lv(lut):
    return np.asarray(lut.column("lod_level").to_numpy(), dtype=np.uint8)


def test_big_features_appear_at_level_zero(lod_levels):
    areas = np.arange(1000, dtype=float)
    lv = _lv(lod_levels("area", area=areas, level_bytes=None, n_levels=4))
    assert lv[np.argmax(areas)] == 0


def test_levels_are_monotone_in_area(lod_levels):
    rng = np.random.default_rng(0)
    areas = np.sort(rng.uniform(1, 1e6, 500))[::-1]
    lv = _lv(lod_levels("area", area=areas, level_bytes=None, n_levels=4))
    assert np.all(np.diff(lv.astype(int)) >= 0), "larger features must never appear later"


def test_dtype_and_range(lod_levels):
    lv = _lv(lod_levels("area", area=np.array([1.0, 1e18]), level_bytes=None, n_levels=4))
    assert lv.dtype == np.uint8 and lv.max() <= 4


def test_the_ladder_is_never_degenerate(lod_levels):
    """The failure that made a 2.96M-feature artifact render nothing at low zoom:
    every feature fell through to the finest level (RESULTS §21)."""
    rng = np.random.default_rng(3)
    for scale in (1e-9, 1.0, 1e12):          # area units must not matter
        areas = rng.lognormal(0, 2, 100_000) * scale
        lv = _lv(lod_levels("area", area=areas, level_bytes=None, n_levels=4))
        counts = np.bincount(lv, minlength=5)
        assert counts[0] > 0, f"level 0 empty at scale {scale}"
        assert (counts[:4] > 0).all(), f"an intermediate level is empty at scale {scale}"
        assert counts[0] < counts[4], "the ladder must widen, not invert"


def test_targets_are_hit_exactly(lod_levels):
    areas = np.arange(10_000, dtype=float)
    lv = _lv(lod_levels("area", area=areas, level_bytes=None, targets=[10, 100, 1000, 4000]))
    for i, t in enumerate([10, 100, 1000, 4000]):
        assert int((lv <= i).sum()) == t, f"level {i}"


def test_areas_in_any_unit_give_the_same_ladder(lod_levels):
    """Rank-based, so degrees-squared vs metres-squared must not change anything."""
    rng = np.random.default_rng(5)
    a = rng.lognormal(0, 1.5, 5000)
    assert np.array_equal(_lv(lod_levels("area", area=a, level_bytes=None)),
                          _lv(lod_levels("area", area=a * 3.56e13, level_bytes=None)))


def test_nan_areas_go_last_rather_than_crashing(lod_levels):
    a = np.array([5.0, np.nan, 100.0, 1.0])
    lv = _lv(lod_levels("area", area=a, level_bytes=None, targets=[1, 2, 3]))
    assert lv[2] == 0, "largest real area leads"
    assert lv[1] == 3, "nan sorts to the end"


def test_class_order_maps_to_levels(lod_levels):
    classes = ["motorway", "residential", "trunk", "service"]
    order = ["motorway", "trunk", "primary", "secondary", "residential", "service"]
    lv = _lv(lod_levels("class", classes=classes, class_order=order, level_bytes=None,
                        n_levels=3))
    assert lv[0] == 0
    assert lv[2] < lv[1]
    assert lv[3] >= lv[1]


def test_unknown_classes_go_to_the_finest_level(lod_levels):
    lv = _lv(lod_levels("class", classes=["mystery"], class_order=["motorway"],
                        level_bytes=None, n_levels=4))
    assert lv[0] == 4


def test_class_levels_are_stable_and_uint8(lod_levels):
    classes = ["motorway"] * 3 + ["service"] * 3
    lv = _lv(lod_levels("class", classes=classes, class_order=["motorway", "service"],
                        level_bytes=None, n_levels=2))
    assert lv.dtype == np.uint8
    assert lv[0] == lv[1] == lv[2] and lv[3] == lv[4] == lv[5]


def test_empty_class_order_sends_everything_to_the_finest_level(lod_levels):
    lv = _lv(lod_levels("class", classes=["a", "b"], class_order=[], level_bytes=None,
                        n_levels=3))
    assert np.all(lv == 3)


def test_a_null_class_matches_the_string_none(lod_levels):
    """A null class ranks as the string 'None', as it did when classes were str()-ed."""
    lv = _lv(lod_levels("class", classes=[None, "x"], class_order=["None", "x"],
                        level_bytes=None, n_levels=2))
    assert lv.tolist() == [0, 1]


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


def test_every_level_stays_within_its_budget_plus_one_feature(lod_levels):
    """The cut is what bounds first paint, so the overshoot must be bounded by
    ONE feature, not by "roughly the budget"."""
    rng = np.random.default_rng(0)
    npoints = rng.integers(3, 400, 5_000)
    areas = rng.lognormal(0, 2, 5_000)
    level_bytes, ratio, n_levels = 8_192, 4, 4

    lv = _lv(lod_levels("area", area=areas, npoints=npoints, level_bytes=level_bytes,
                        n_levels=n_levels, level_ratio=ratio))
    byte_per_feature = npoints * B
    biggest = int(byte_per_feature.max())
    for L, got in enumerate(_cum_bytes_per_level(lv, byte_per_feature, n_levels)):
        budget = level_bytes * ratio ** L
        assert got <= budget + biggest, f"level {L}: {got} B against a {budget} B budget"


def test_levels_are_monotone_in_rank(lod_levels):
    rng = np.random.default_rng(1)
    areas = np.sort(rng.uniform(1, 1e6, 800))[::-1]
    lv = _lv(lod_levels("area", area=areas, npoints=rng.integers(2, 50, 800),
                        level_bytes=4096))
    assert np.all(np.diff(lv.astype(int)) >= 0), "a larger feature must never appear later"


def test_the_byte_ladder_is_deterministic(lod_levels):
    rng = np.random.default_rng(2)
    areas, npoints = rng.lognormal(0, 2, 2_000), rng.integers(2, 90, 2_000)
    a = _lv(lod_levels("area", area=areas, npoints=npoints, level_bytes=16_384))
    b = _lv(lod_levels("area", area=areas, npoints=npoints, level_bytes=16_384))
    assert np.array_equal(a, b)


def test_n_levels_budgeted_levels_plus_one_remainder(lod_levels):
    """`n_levels` is the number of BUDGETED levels; everything past the coarsest
    budget lands in one remainder level, the same five-layer shape the count
    ladder produces at n_levels=4."""
    rng = np.random.default_rng(3)
    lv = _lv(lod_levels("area", area=rng.lognormal(0, 2, 4_000), npoints=np.full(4_000, 10),
                        level_bytes=10 * B, n_levels=4, level_ratio=4))
    assert lv.max() == 4
    assert sorted(np.unique(lv).tolist()) == [0, 1, 2, 3, 4]


def test_byte_ladder_dtype_and_range(lod_levels):
    lv = _lv(lod_levels("area", area=np.array([1.0, 1e18]), npoints=np.array([3, 3]),
                        level_bytes=64))
    assert lv.dtype == np.uint8 and lv.max() <= 4


def test_level_zero_is_never_empty_when_every_feature_busts_the_budget(lod_levels):
    """A single feature larger than `level_bytes` must still get level 0 - an
    empty L0 is the failure mode that makes a low-zoom view render nothing
    (RESULTS §21, the same failure `test_the_ladder_is_never_degenerate` pins
    down for the count ladder)."""
    areas = np.arange(20, dtype=float)
    lv = _lv(lod_levels("area", area=areas, npoints=np.full(20, 10_000),   # 160 KB each
                        level_bytes=1024))
    assert (lv == 0).sum() == 1, "exactly the coarsest feature is admitted"
    assert lv[np.argmax(areas)] == 0


def test_zero_vertex_features_never_crash_and_carry_no_bytes(lod_levels):
    lv = _lv(lod_levels("area", area=np.arange(50, dtype=float),
                        npoints=np.zeros(50, dtype=np.int64), level_bytes=1024))
    assert np.all(lv == 0), "no bytes consumed, so nothing is pushed off level 0"


def test_unrenderable_features_carry_no_bytes_into_any_budget(lod_levels):
    """An unrenderable feature is forced to NULL_LEVEL, so letting its (possibly huge)
    geometry consume a level's budget would shrink L0 for no rendering benefit."""
    lv = _lv(lod_levels("area", area=np.array([10.0, 9.0, 8.0, 7.0]),
                        npoints=np.array([100_000, 4, 4, 4]),
                        renderable=np.array([False, True, True, True]), level_bytes=200))
    assert lv[1] == lv[2] == lv[3] == 0, "the huge unrenderable feature stole no budget"
    assert lv[0] == 255, "and it is never drawn"


def test_features_left_out_of_the_ranking_take_the_remainder_and_spend_nothing(lod_levels):
    """Unknown classes (and unrenderable rows) are left out of the ranking: they get the
    remainder level and contribute nothing to any budget."""
    lv = _lv(lod_levels("class", classes=["a", "mystery", "a"], length=[1.0, 1.0, 1.0],
                        npoints=np.array([1, 62_500, 1]), class_order=["a"],
                        level_bytes=64, n_levels=3, level_ratio=4))
    assert lv.tolist() == [0, 3, 0]


def test_class_rank_orders_before_length(lod_levels):
    """Class first, then longest first: with one 64 B feature per budget step the levels
    spell out the ranking."""
    lv = _lv(lod_levels("class", classes=["trunk", "motorway", "trunk"],
                        length=[100.0, 1.0, 200.0], npoints=np.full(3, 4),
                        class_order=["motorway", "trunk"],
                        level_bytes=64, n_levels=2, level_ratio=2))
    assert lv.tolist() == [2, 0, 1]


def test_area_ranking_is_largest_first_in_both_ladders(lod_levels):
    """Both ladders rank identically, or switching `level_bytes` on and off would
    reorder features for reasons unrelated to the budget. One feature per count rung
    spells the count ladder's order out; the byte ladder must be monotone in it."""
    rng = np.random.default_rng(4)
    areas = rng.lognormal(0, 2, 200)
    counts = _lv(lod_levels("area", area=areas, level_bytes=None,
                            targets=list(range(1, 200))))
    assert np.array_equal(np.argsort(counts, kind="stable"),
                          np.argsort(-areas, kind="stable"))
    order = np.argsort(-areas, kind="stable")
    by_bytes = _lv(lod_levels("area", area=areas, npoints=np.full(200, 3), level_bytes=96))
    assert np.all(np.diff(by_bytes[order].astype(int)) >= 0)


def test_a_split_class_keeps_its_longest_segments_at_the_coarser_level(lod_levels):
    """The byte cap can split one class across two levels. When it does, the
    segments dropped from the coarser level must be the SHORT ones (sub-pixel
    at the zoom where that level is the finest thing on screen), not an
    arbitrary subset - see the spec's "Ranking within the selector"."""
    lengths = np.array([1.0, 8.0, 2.0, 7.0, 3.0, 6.0, 4.0, 5.0])
    lv = _lv(lod_levels("class", classes=["motorway"] * 8, length=lengths,
                        npoints=np.full(8, 4),                     # 64 B each
                        class_order=["motorway"], level_bytes=128, n_levels=2,
                        level_ratio=4))
    assert lv[1] == 0 and lv[3] == 0, "the two longest segments lead"
    assert lv[0] > 0, "the shortest segment is not in level 0"
    for i in range(8):
        for j in range(8):
            if lengths[i] > lengths[j]:
                assert lv[i] <= lv[j], "a longer segment must never appear later"


def test_unknown_classes_still_go_to_the_finest_level(lod_levels):
    """Unchanged from the count ladder: better to show them late than to drop
    them - and never to promote them into a budgeted level just because the
    dataset happened to be small."""
    lv = _lv(lod_levels("class", classes=["mystery", "motorway"], length=[1.0, 1.0],
                        npoints=np.array([4, 4]), class_order=["motorway"],
                        level_bytes=1 << 20, n_levels=4))
    assert lv[0] == 4
    assert lv[1] == 0


def test_area_selector_on_lines_is_source_order(lod_levels):
    """Why lines need their own selector: ST_Area of a line is 0, so every key ties."""
    with pytest.warns(UserWarning, match="no area"):
        lv = _lv(lod_levels("area", area=np.zeros(10), level_bytes=None, targets=[2]))
    assert lv.tolist() == [0, 0] + [1] * 8


def test_unknown_selectors_and_missing_class_orders_are_refused(lod_levels):
    with pytest.raises(ValueError, match="unknown selector"):
        lod_levels("nope", area=np.ones(2))
    with pytest.raises(ValueError, match="requires class_order"):
        lod_levels("class", classes=["a"])


def _seg(x0, y0, x1, y1):
    """Stage-1 `end_0`..`end_7` for a straight 2-vertex segment."""
    return [x0, y0, x1, y1, x0, y0, x1, y1]


def test_strokes_continue_straight_through_a_crossing(stroke_ids):
    # A + crossing at (10, 10): west, east, south, north arms.
    s = stroke_ids([_seg(0, 10, 10, 10), _seg(10, 10, 20, 10),
                    _seg(10, 0, 10, 10), _seg(10, 10, 10, 20)])
    assert s[0] == s[1] and s[2] == s[3] and s[0] != s[2]


def test_a_t_junction_keeps_the_through_road_and_ends_the_stem(stroke_ids):
    s = stroke_ids([_seg(0, 10, 10, 10), _seg(10, 10, 20, 10), _seg(10, 10, 10, 0)])
    assert s[0] == s[1] != s[2]


def test_a_sharp_turn_breaks_the_stroke(stroke_ids):
    ends = [_seg(0, 0, 10, 0), _seg(10, 0, 0, 3)]      # ~163 degree turn
    s = stroke_ids(ends)
    assert s[0] != s[1]
    assert stroke_ids(ends, max_deflection=180.0).tolist() == [0, 0]


def test_strokes_chain_transitively_and_skip_non_lines(stroke_ids):
    ends = [_seg(0, 0, 1, 0), _seg(1, 0, 2, 0), _seg(2, 0, 3, 0), [-1] * 8]
    assert stroke_ids(ends).tolist() == [0, 0, 0, 3]


def test_tied_continuations_resolve_by_position_at_the_node(stroke_ids):
    """Two identical segments meeting a third straight on tie exactly; the first one at
    the node (by end side, then index) wins - the order the matching always used."""
    ends = [_seg(0, 0, 1, 0), _seg(1, 0, 2, 0), _seg(1, 0, 2, 0)]
    assert stroke_ids(ends).tolist() == [0, 0, 2]


def _grid_network(n=20, step=100):
    """An n x n street grid of unit segments: 2n straight strokes of n segments each."""
    ends = []
    for i in range(n + 1):
        for j in range(n):
            ends.append(_seg(j * step, i * step, (j + 1) * step, i * step))
            ends.append(_seg(i * step, j * step, i * step, (j + 1) * step))
    ends = np.array(ends) + 1_000
    return dict(ends=ends, length=np.full(len(ends), float(step)),
                npoints=np.full(len(ends), 2))


def test_stroke_selector_assigns_whole_strokes_to_a_level(lod_levels, stroke_ids):
    net = _grid_network()
    lv = _lv(lod_levels("stroke", level_bytes=10 * 20 * 2 * B, **net))
    sid = stroke_ids(net["ends"])
    for s in np.unique(sid):
        assert len(np.unique(lv[sid == s])) == 1, "a stroke is never split"


def test_stroke_levels_hold_contiguous_code_ranges(lod_levels):
    rng = np.random.default_rng(20)
    n = 3_000
    x = rng.integers(0, 10**6, n)
    ends = np.column_stack([x, x, x + 5, x, x, x, x + 5, x])      # isolated segments
    lut = lod_levels("stroke", ends=ends, length=rng.lognormal(8, 2, n),
                     npoints=rng.integers(2, 30, n), level_bytes=4096)
    ranges = json.loads(lut.schema.metadata[b"level_codes"])
    for (lo, _hi), (_lo2, hi2) in zip(ranges, ranges[1:]):
        assert hi2 <= lo, f"levels out of code order {ranges}"
    assert (_lv(lut) == 0).sum() > 0


def test_stroke_level_zero_stays_within_budget_plus_one_stroke(lod_levels):
    budget = 2_000 * B
    lv = _lv(lod_levels("stroke", level_bytes=budget, **_grid_network(40)))
    one_stroke = 40 * 2 * B
    assert 0 < (lv == 0).sum() * 2 * B <= budget + one_stroke


def test_stroke_code_is_the_tolerance_where_the_stroke_is_min_pixels_long(lod_levels):
    lut = lod_levels("stroke", ends=np.array([_seg(0, 0, 1, 0), _seg(1, 0, 2, 0)]) + 5,
                     length=np.array([800.0, 800.0]), npoints=np.array([2, 2]))
    codes = lut.column(STROKE_CODE_COLUMN).to_pylist()
    assert codes == [int(quantize_errors(1600.0 / lod.MIN_PIXELS))] * 2


# ---------------------------------------------------------------------------
# The adaptive ladder: `n_levels=None` (the default) adds budgets until one holds
# everything, so no level is a catch-all for what four budgets left over.
# ---------------------------------------------------------------------------


def test_the_default_ladder_grows_until_a_budget_holds_everything(lod_levels):
    """4_000 features x 160 B is 640 KB: 160 B x 4**L first reaches it at L = 6, so seven
    budgeted levels - where a fixed four would have dumped all but 40 KB in one remainder
    level - and every level within its budget plus one feature."""
    rng = np.random.default_rng(6)
    npoints = np.full(4_000, 10)
    lv = _lv(lod_levels("area", area=rng.lognormal(0, 2, 4_000), npoints=npoints,
                        level_bytes=10 * B, level_ratio=4))
    assert lv.max() == 6
    for L, got in enumerate(_cum_bytes_per_level(lv, npoints * B, 7)):
        assert got <= 10 * B * 4 ** L + 10 * B, f"level {L} over budget"


def test_an_explicit_level_count_keeps_the_remainder_level(lod_levels):
    rng = np.random.default_rng(6)
    lv = _lv(lod_levels("area", area=rng.lognormal(0, 2, 4_000), npoints=np.full(4_000, 10),
                        level_bytes=10 * B, level_ratio=4, n_levels=4))
    assert lv.max() == 4 and int((lv == 4).sum()) > 3_000


def test_a_small_input_gets_one_level(lod_levels):
    lv = _lv(lod_levels("area", area=np.arange(10, dtype=float), npoints=np.full(10, 4)))
    assert lv.tolist() == [0] * 10


# ---------------------------------------------------------------------------
# Class-first strokes: with a `class_order`, the stroke selector ranks by class before
# length and chains segments only within one class.
# ---------------------------------------------------------------------------


def _stroke_table(lod_levels, classes, ends, length, **kw):
    """`lod_levels` for the stroke selector with a class per segment."""
    import pyarrow as pa
    from co_geoparquet.build.stages import assign_levels
    n = len(ends)
    e = np.asarray(ends, np.int64)
    cols = {"feature_index": np.arange(n), "lod_input": np.asarray(length, float),
            "cx": np.zeros(n, np.int64), "cy": np.zeros(n, np.int64),
            "ext": np.zeros(n, np.int64), "renderable": np.ones(n, bool),
            "npoints": np.full(n, 2), "cls": pa.array(classes, pa.string())}
    cols.update({f"end_{k}": e[:, k] for k in range(8)})
    return assign_levels(sidecar=pa.table(cols), selector="stroke", **kw)


def test_class_ranks_strokes_before_length(lod_levels):
    """A short motorway outranks a long residential street once class leads; without a
    class order the long street wins."""
    ends = [_seg(0, 0, 10, 0), _seg(0, 100, 5000, 100)]
    kw = dict(level_bytes=2 * B, n_levels=2, level_ratio=2)     # one 2-vertex stroke
    by_class = _lv(_stroke_table(lod_levels, ["motorway", "residential"], ends,
                                 [10.0, 5000.0], class_order=["motorway", "residential"],
                                 **kw))
    by_length = _lv(_stroke_table(lod_levels, ["motorway", "residential"], ends,
                                  [10.0, 5000.0], **kw))
    assert by_class.tolist() == [0, 1]
    assert by_length.tolist() == [1, 0]


def test_class_order_keeps_strokes_within_one_class(stroke_ids):
    """Straight on through a node, but motorway into residential: one stroke by
    geometry, two once class is asked about."""
    import pyarrow as pa
    from co_geoparquet import lod
    from co_geoparquet.io.duckdb import connect
    ends = np.asarray([_seg(0, 0, 10, 0), _seg(10, 0, 20, 0)], np.int64)
    con = lod.prepare(connect(spatial=True))
    con.register("_t", pa.table({"feature_index": np.arange(2), "cls": ["motorway", "residential"],
                                 **{f"end_{k}": ends[:, k] for k in range(8)}}))
    lod.strokes(con, "_t", same_class=True)
    split = con.sql("SELECT sid FROM _cogp_stroke ORDER BY feature_index").fetchnumpy()["sid"]
    assert split.tolist() == [0, 1]
    assert stroke_ids(ends).tolist() == [0, 0]
