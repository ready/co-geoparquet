"""Which features appear at which level.

Points use a density quota (cogp.lod.density). Discrete polygons use rank by area, against
cumulative count targets - the same shape as the point ladder. Networks use class rank,
which is legal because dropping a whole class degrades the network uniformly instead of
puncturing it - unlike dropping individual segments.
"""
import numpy as np

WORLD = float(2**31 - 1)


def area_targets(n, n_levels=4, ratio=4):
    """Cumulative feature counts per level: a geometric ladder ending at n // ratio."""
    out = []
    for L in range(n_levels):
        out.append(max(1, int(n // (ratio ** (n_levels - L)))))
    return out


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
    order = np.argsort(-np.nan_to_num(areas, nan=-np.inf), kind="stable")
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
