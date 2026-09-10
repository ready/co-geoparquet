"""Which features appear at which level.

Points use a density quota (co_geoparquet.lod.density). Lines and polygons are RANKED here - by
area for discrete polygons, by class (then length) for networks - and the ladder is cut
against cumulative GEOMETRY BYTES: `rank_by_area`/`rank_by_class` produce the ranking,
`levels_by_bytes` does the cut.

The cut used to be by feature COUNT (`levels_by_area`'s cumulative `area_targets`, or
`levels_by_class`'s whole classes), and those functions remain for `level_bytes=None`.
But the reader always fetches all of level 0 for whatever is on screen, so L0's byte
size IS the first paint, and a count is a poor proxy for it: a California building
averages 25 vertices (~400 B raw) against a road segment's 8 (~125 B), so "the largest
n/256 features" measured 20.2 MB for CA buildings (98 row groups, 63,066 features) and
31.5 MB of whole road classes for CA segments (159 row groups) - 15-25x the point
pipeline's L0, which is 1.16 MB of geometry for the same 10M-point artifact (1.30 MB
when it also carried the opt-in lod_level column), for the same shape of ladder.
Nothing in the writer saw those bytes; `target_bytes` shapes row groups, not levels.

Cutting by bytes instead puts statewide first paint at 1.6-1.9 MB on disk for every
geometry artifact, in line with points: measured on the rebuilt artifacts, L0 is 8 row
groups holding 1.70 MB / 4,370 features (CA buildings), 1.87 MB / 5,250 (CA segments),
1.62 MB / 3,254 (LA buildings) and 1.68 MB / 12,510 (LA segments). See
docs/superpowers/specs/2026-09-03-byte-capped-lod-ladder-design.md and
docs/MEASUREMENTS.md.
"""
import numpy as np

WORLD = float(2**31 - 1)

#: Raw geometry bytes per vertex: two float64 (x, y). The same unit
#: `VertexConfig.target_bytes` and `build/rowgroup.py` already budget in, and the same
#: `build/vertex.py`'s `_write_geometry_artifact` charges a row group for. It is the RAW
#: size - measured on-disk (zstd + BYTE_STREAM_SPLIT) is 0.76-0.79x raw for both real CA
#: artifacts, so a byte budget always over-, never under-estimates what is fetched.
BYTES_PER_VERTEX = 16

#: Cumulative geometry-byte budget for level 0, and the factor between consecutive
#: levels' budgets. 2 MiB raw lands at 1.6-1.9 MB fetched (measured across the four
#: real geometry artifacts), which is where the point pipeline's fixed ladder already
#: sits; ratio 4 is the same widening `area_targets` uses, so the byte ladder produces
#: the same five-layer shape (four budgeted levels plus one remainder) the count ladder
#: produces today - and, because the budget is cumulative bytes rather than a share of
#: the input, L0 comes out at 8 row groups on every one of them regardless of size.
DEFAULT_LEVEL_BYTES = 2 * 2**20
DEFAULT_LEVEL_RATIO = 4


def area_targets(n, n_levels=4, ratio=4):
    """Cumulative feature counts per level: a geometric ladder ending at n // ratio."""
    out = []
    for L in range(n_levels):
        out.append(max(1, int(n // (ratio ** (n_levels - L)))))
    return out


def rank_by_area(areas, renderable=None):
    """Feature indices ordered largest area first, stable, NaN areas last.

    The ordering the area selector feeds to EITHER ladder - `levels_by_area` cuts it at
    count targets, `levels_by_bytes` at byte budgets - so switching `level_bytes` on and
    off can never reorder features for a reason unrelated to the budget.

    `renderable` (optional): features marked False are left OUT of the returned order.
    They are forced to `io.writer.NULL_LEVEL` downstream regardless of what the ladder
    says, so their (possibly large) geometry must not consume a level's byte budget.
    """
    areas = np.asarray(areas, dtype=np.float64)
    # -nan_to_num(nan=-inf) is +inf, which sorts last: a NaN area (a non-finite or empty
    # geometry) is ranked behind every real one rather than crashing the sort.
    key = -np.nan_to_num(areas, nan=-np.inf)
    if renderable is None:
        return np.argsort(key, kind="stable")
    idx = np.flatnonzero(np.asarray(renderable, dtype=bool))
    return idx[np.argsort(key[idx], kind="stable")]


def rank_by_class(classes, class_order, lengths=None, renderable=None):
    """Feature indices ordered by class rank in `class_order`, then by LENGTH descending
    within a class. Unknown classes are left out entirely (see `levels_by_class`: they
    belong at the finest level, and they must not consume a budget to get there).

    The length tie-break is what the byte cap needs and the count ladder never did: a
    budget can now split one class across two levels, and when it does, the segments
    dropped from the coarser level should be the SHORT ones - sub-pixel at the zoom where
    that level is the finest thing on screen - rather than an arbitrary subset.
    `levels_by_class`'s argument still holds (dropping a whole class degrades a network
    uniformly, dropping individual segments punctures it); the cap trades some puncturing
    for a bounded first paint, and this tie-break keeps the puncturing to the least
    visible segments. `level_bytes=None` restores unpunctured classes.
    """
    classes = np.asarray(classes)
    rank = {c: i for i, c in enumerate(class_order)}
    r = np.array([rank.get(str(c), -1) for c in classes], dtype=np.int64)
    eligible = r >= 0
    if renderable is not None:
        eligible &= np.asarray(renderable, dtype=bool)
    idx = np.flatnonzero(eligible)
    if lengths is None:
        return idx[np.argsort(r[idx], kind="stable")]
    # lexsort's LAST key is the primary one: class rank ascending, then length
    # descending. NaN becomes -inf and so sorts last within its class.
    keyed = -np.nan_to_num(np.asarray(lengths, dtype=np.float64)[idx], nan=-np.inf)
    return idx[np.lexsort((keyed, r[idx]))]


def levels_by_bytes(rank_order, byte_per_feature, level_bytes, n_levels=4, ratio=4):
    """Cut a ranking at cumulative geometry-byte budgets.

        budget(L) = level_bytes * ratio**L          cumulative, L = 0 .. n_levels-1
        level(ranked feature) = the coarsest L whose budget was not already spent
                                by the features ranked ahead of it, else n_levels

    So there are `n_levels` budgeted levels plus one remainder level, and each level
    overshoots its budget by AT MOST one feature. The "not already spent" formulation
    (the budget is compared against the cumulative bytes BEFORE this feature, not
    including it) is what guarantees the overshoot goes to the coarse side: the
    coarsest-ranked feature always lands in level 0 even when it alone busts the budget.
    Admitting nothing instead would leave L0 empty, which is the failure that made a
    2.96M-feature artifact render nothing at low zoom (see `levels_by_area`).

    `rank_order` may be a SUBSET of the features - `rank_by_class` drops unknown
    classes, and both rankers drop unrenderable rows. Anything absent gets the remainder
    level and contributes no bytes to any budget.
    """
    if not level_bytes or level_bytes <= 0:
        raise ValueError(
            f"level_bytes must be a positive byte budget, got {level_bytes!r}; "
            "pass level_bytes=None to VertexConfig for the count-based ladder instead")

    byte_per_feature = np.asarray(byte_per_feature, dtype=np.int64)
    order = np.asarray(rank_order, dtype=np.int64)
    lv = np.full(len(byte_per_feature), n_levels, dtype=np.uint8)
    if not len(order):
        return lv

    budgets = np.array([int(level_bytes) * int(ratio) ** L for L in range(n_levels)],
                       dtype=np.int64)
    ranked = byte_per_feature[order]
    spent = np.cumsum(ranked) - ranked
    # side="right" -> the first budget STRICTLY greater than what is already spent, i.e.
    # the coarsest level with room left. Monotone in rank, because `spent` is.
    lv[order] = np.minimum(np.searchsorted(budgets, spent, side="right"),
                           n_levels).astype(np.uint8)
    return lv


def levels_by_area_bytes(areas, npoints, *, level_bytes=DEFAULT_LEVEL_BYTES,
                         n_levels=4, ratio=DEFAULT_LEVEL_RATIO, renderable=None):
    """The area selector's byte-capped ladder: `rank_by_area` then `levels_by_bytes`.

    `npoints` is the stored vertex count per feature - DuckDB's `ST_NPoints` on the
    streaming path, `build/vertex.py`'s `_flatten_with_counts` on the in-memory one.
    Those two must agree exactly (ring-closing vertices included) or the paths cut the
    ladder at different features; `tests/test_byte_capped_lod.py` asserts it.
    """
    npoints = np.asarray(npoints, dtype=np.int64)
    return levels_by_bytes(rank_by_area(areas, renderable=renderable),
                           npoints * BYTES_PER_VERTEX, level_bytes,
                           n_levels=n_levels, ratio=ratio)


def levels_by_class_bytes(classes, class_order, npoints, *, lengths=None,
                          level_bytes=DEFAULT_LEVEL_BYTES, n_levels=4,
                          ratio=DEFAULT_LEVEL_RATIO, renderable=None):
    """The class selector's byte-capped ladder: `rank_by_class` then `levels_by_bytes`.

    `lengths` (ST_Length) is the within-class tie-break - see `rank_by_class`. Omitting
    it leaves ties in file order, which is legal but loses the property that a split
    class keeps its longest segments coarse.
    """
    npoints = np.asarray(npoints, dtype=np.int64)
    return levels_by_bytes(
        rank_by_class(classes, class_order, lengths=lengths, renderable=renderable),
        npoints * BYTES_PER_VERTEX, level_bytes, n_levels=n_levels, ratio=ratio)


def levels_by_area(areas, targets=None, n_levels=4, ratio=4):
    """Rank features by area and cut at cumulative count targets, largest first.

    An earlier version derived absolute pixel thresholds from a world-scale model. On real
    Los Angeles building footprints that demanded a feature span ~0.4% of the earth width to
    reach level 0 - a threshold 3.2e7x larger than a median building - so every one of
    2.96M features fell through to the finest level and a low-zoom view rendered nothing
    (the geoparquet-tiling research repo's docs/RESULTS.md §21). LOD levels are not world
    zoom levels: level 0 is the coarsest
    view of *this* dataset, so the thresholds have to come from its own distribution.
    """
    areas = np.asarray(areas, dtype=np.float64)
    n = len(areas)
    if targets is None:
        targets = area_targets(n, n_levels, ratio)
    # Same ordering the byte ladder uses (`rank_by_area`), shared rather than repeated:
    # the two ladders must differ only in where they cut, never in what they rank.
    order = rank_by_area(areas)
    lv = np.full(n, len(targets), dtype=np.uint8)
    for L in range(len(targets) - 1, -1, -1):
        lv[order[:min(int(targets[L]), n)]] = L
    return lv


def levels_by_class(classes, class_order, n_levels):
    """Bucket features into levels by their class's rank in `class_order`.

    Unknown classes go to the finest level: better to show them late than to drop them.
    """
    classes = np.asarray(classes)
    lv = np.full(len(classes), n_levels, dtype=np.uint8)
    if not class_order:
        return lv
    rank = {c: i for i, c in enumerate(class_order)}
    per = max(1, int(np.ceil(len(class_order) / max(1, n_levels))))
    for i, c in enumerate(classes):
        r = rank.get(str(c))
        if r is not None:
            lv[i] = min(n_levels, r // per)
    return lv
