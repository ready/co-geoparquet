"""Level-of-detail assignment: nested quadtree grids with a sublinear per-cell quota."""
import numpy as np

LAYER_TARGETS = [125_000, 500_000, 2_000_000, 8_000_000]


def derive_targets(n_features, screen_budget=125_000, ratio=4):
    """Cumulative feature targets per LOD level, for any dataset.

    Two inputs, one of which is not a property of the data at all:

      screen_budget  how many features you are willing to DRAW at once. This is a rendering
                     limit, not a data limit - measured at ~52 fps for 80k points and 20 fps
                     for 500k (the geoparquet-tiling research repo's docs/RESULTS.md §8).
                     Level 0 is sized to it, because at the
                     coarsest view the whole of L0 is on screen.
      ratio          how fast detail grows per level. 4 matches a zoom step, which doubles
                     linear scale and so quadruples area.

    The level count then follows rather than being chosen: enough rungs for the top one to
    reach the dataset, i.e. ceil(log_ratio(n / screen_budget)). The final level absorbs
    whatever remains, so every feature appears exactly once.

    Each extra level costs storage: splitting the file by level breaks Hilbert continuity, so
    coordinate deltas grow. Measured at +6.9% for points and +12.7% for polygons (§3, §20).
    Fewer, coarser levels are cheaper to store and jumpier to look at.
    """
    n = int(n_features)
    if n <= screen_budget:
        return []                      # one level holds everything
    targets, t = [], int(screen_budget)
    while t < n:
        targets.append(t)
        t *= ratio
    return targets


def _stable_uniform(x, y, seed=0):
    """A uniform [0,1) value per point, derived from its COORDINATES, not its row index.

    This used to be `rng.random(n)`, i.e. keyed on position in the input. Ingest runs DuckDB
    with preserve_insertion_order=false, which lets it emit rows in a different order on every
    run - verified: three ingests of the same CSV produced three different row orders. Keying
    the tiebreaker on position therefore made the whole artifact irreproducible; the same CSV
    and the same code gave a different bytes-per-point every build (3.644460 / 3.644723 /
    3.644004 across three runs on identical input).

    Deriving it from (x, y) instead makes level assignment invariant to row order, so ingest
    keeps its parallel, memory-lean path and the build becomes reproducible. splitmix64 finalise
    gives well-distributed bits from the packed coordinate pair.
    """
    z = ((x.astype(np.uint64) << np.uint64(32)) ^ y.astype(np.uint64)) + np.uint64(seed)
    z = z + np.uint64(0x9E3779B97F4A7C15)
    z = (z ^ (z >> np.uint64(30))) * np.uint64(0xBF58476D1CE4E5B9)
    z = (z ^ (z >> np.uint64(27))) * np.uint64(0x94D049BB133111EB)
    z = z ^ (z >> np.uint64(31))
    return (z >> np.uint64(11)).astype(np.float64) * (1.0 / 9007199254740992.0)


def _cell_ids(x, y, g, bounds):
    x0, y0, x1, y1 = bounds
    gx = ((x.astype(np.int64) - x0) * g) // max(1, x1 - x0 + 1)
    gy = ((y.astype(np.int64) - y0) * g) // max(1, y1 - y0 + 1)
    np.clip(gx, 0, g - 1, out=gx)
    np.clip(gy, 0, g - 1, out=gy)
    return gx * g + gy


def _rank_and_size(cell, r):
    """Rank within cell (1-based, ordered by r) and the cell's population."""
    order = np.lexsort((r, cell))
    c = cell[order]
    starts = np.empty(len(c), dtype=bool)
    starts[0] = True
    np.not_equal(c[1:], c[:-1], out=starts[1:])
    group_start_idx = np.flatnonzero(starts)
    group_of = np.cumsum(starts) - 1
    rank_sorted = np.arange(len(c), dtype=np.int64) - group_start_idx[group_of] + 1
    sizes = np.diff(np.append(group_start_idx, len(c)))
    size_sorted = sizes[group_of]

    rank = np.empty(len(c), dtype=np.int64)
    size = np.empty(len(c), dtype=np.int64)
    rank[order] = rank_sorted
    size[order] = size_sorted
    return rank, size


def assign_lod_levels(x, y, targets=None, alpha=0.6, base_exp=7, seed=0):
    targets = LAYER_TARGETS if targets is None else targets
    n = len(x)
    bounds = (int(x.min()), int(y.min()), int(x.max()), int(y.max()))

    r = _stable_uniform(x, y, seed)

    level = np.full(n, len(targets), dtype=np.uint8)
    unassigned = np.ones(n, dtype=bool)

    for L, target in enumerate(targets):
        idx = np.flatnonzero(unassigned)
        if len(idx) == 0:
            break
        already = n - len(idx)
        need = target - already
        if need <= 0:
            continue
        if need >= len(idx):
            level[idx] = L
            unassigned[idx] = False
            continue

        # Coarsen until the grid can actually express a quota this small: ceil() gives
        # every non-empty cell >= 1 point, so non-empty cells is the floor on the count.
        g = 1 << (L + base_exp)
        while g > 1:
            cell = _cell_ids(x[idx], y[idx], g, bounds)
            if len(np.unique(cell)) <= need:
                break
            g >>= 1
        cell = _cell_ids(x[idx], y[idx], g, bounds)

        rank, size = _rank_and_size(cell, r[idx])
        base_quota = np.power(size.astype(np.float64), alpha)

        lo, hi = 0.0, float(len(idx))
        for _ in range(60):
            mid = (lo + hi) / 2.0
            if int((rank <= np.ceil(base_quota * mid)).sum()) < need:
                lo = mid
            else:
                hi = mid

        sel = np.flatnonzero(rank <= np.ceil(base_quota * hi))
        if len(sel) > need:
            # Trim by ascending within-cell rank: every cell keeps its first pick
            # before any cell keeps its second. Preserves even coverage.
            #
            # Ties in rank are broken by r, not by position. `kind="stable"` alone breaks
            # them by input order, and ingest does not have a stable input order, so that
            # made the artifact irreproducible. r is derived from the coordinates, so this
            # tie-break is a property of the data.
            sel = sel[np.lexsort((r[idx][sel], rank[sel]))[:need]]
        chosen = idx[sel]
        level[chosen] = L
        unassigned[chosen] = False

    return level
