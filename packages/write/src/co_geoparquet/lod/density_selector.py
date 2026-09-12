"""Which points appear at which level: nested quadtree grids with a sublinear per-cell
quota.

Points are not ranked and cut the way shapes are (`lod.feature_selector`) - every point is the same
size, so there is nothing to rank by. What matters instead is even coverage: level 0 should
look like the dataset, not like its densest corner. Each level lays a grid over the
still-unassigned points and admits a sublinear share of every cell, so a dense cell gives
up proportionally more than a sparse one.

The ladder itself is shared with the geometry pipeline: `Ladder.point_targets` converts the
same level-0 byte budget into a point count, which is what makes the two pipelines one rule
instead of two.
"""
import numpy as np

from .ladder import Ladder
from .selector import Selector


class DensitySelector(Selector):
    """Assign one LOD level per point from a quadtree quota."""

    #: Exponent on a cell's population for its quota. Below 1 it is sublinear, so dense
    #: cells thin out faster than sparse ones and coverage stays even.
    DEFAULT_ALPHA = 0.6

    #: Level 0's grid is 2**base_exp on a side, doubling per level.
    DEFAULT_BASE_EXP = 7

    def __init__(self, ladder=None, alpha=DEFAULT_ALPHA, base_exp=DEFAULT_BASE_EXP,
                 seed=0):
        super().__init__(ladder)
        self.alpha = float(alpha)
        self.base_exp = int(base_exp)
        self.seed = int(seed)

    def targets(self, n_features, targets=None):
        """The ladder to use: the caller's if given, otherwise derived from the dataset.

        The ladder was once a fixed list of four cumulative counts, sized for a ~10M-point
        artifact and applied to every input regardless. `Ladder.point_targets` computes it
        instead, from the geometry pipeline's own level-0 byte budget, so a dataset of any
        size gets a ladder with the right number of rungs and both pipelines start from one
        number.

        Pure, so a caller may resolve once against the full row count and pass the result
        to `levels()` for a subset - which `build/density_builder.py` does, because the manifest
        header records the ladder for every row while levels are only assigned to the
        rows with usable coordinates.
        """
        if targets is not None:
            return list(targets)
        return list(self.ladder.point_targets(n_features))

    def levels(self, x, y, targets=None):
        """One LOD level per point, in input order, as uint8."""
        targets = self.targets(len(x), targets)
        n = len(x)
        bounds = (int(x.min()), int(y.min()), int(x.max()), int(y.max()))

        r = self.uniform(x, y, self.seed)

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
            g = 1 << (L + self.base_exp)
            while g > 1:
                cell = self._cell_ids(x[idx], y[idx], g, bounds)
                if len(np.unique(cell)) <= need:
                    break
                g >>= 1
            cell = self._cell_ids(x[idx], y[idx], g, bounds)

            rank, size = self._rank_and_size(cell, r[idx])
            base_quota = np.power(size.astype(np.float64), self.alpha)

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
                # Ties in rank are broken by r, not by position. `kind="stable"` alone
                # breaks them by input order, and ingest does not have a stable input
                # order, so that made the artifact irreproducible. r is derived from the
                # coordinates, so this tie-break is a property of the data.
                sel = sel[np.lexsort((r[idx][sel], rank[sel]))[:need]]
            chosen = idx[sel]
            level[chosen] = L
            unassigned[chosen] = False

        return level

    @staticmethod
    def uniform(x, y, seed=0):
        """A uniform [0,1) value per point, derived from its COORDINATES, not its row
        index.

        This used to be `rng.random(n)`, i.e. keyed on position in the input. Ingest runs
        DuckDB with preserve_insertion_order=false, which lets it emit rows in a different
        order on every run - verified: three ingests of the same CSV produced three
        different row orders. Keying the tiebreaker on position therefore made the whole
        artifact irreproducible; the same CSV and the same code gave a different
        bytes-per-point every build (3.644460 / 3.644723 / 3.644004 across three runs on
        identical input).

        Deriving it from (x, y) instead makes level assignment invariant to row order, so
        ingest keeps its parallel, memory-lean path and the build becomes reproducible.
        splitmix64 finalise gives well-distributed bits from the packed coordinate pair.
        """
        z = ((x.astype(np.uint64) << np.uint64(32)) ^ y.astype(np.uint64)) + np.uint64(seed)
        z = z + np.uint64(0x9E3779B97F4A7C15)
        z = (z ^ (z >> np.uint64(30))) * np.uint64(0xBF58476D1CE4E5B9)
        z = (z ^ (z >> np.uint64(27))) * np.uint64(0x94D049BB133111EB)
        z = z ^ (z >> np.uint64(31))
        return (z >> np.uint64(11)).astype(np.float64) * (1.0 / 9007199254740992.0)

    @staticmethod
    def _cell_ids(x, y, g, bounds):
        x0, y0, x1, y1 = bounds
        gx = ((x.astype(np.int64) - x0) * g) // max(1, x1 - x0 + 1)
        gy = ((y.astype(np.int64) - y0) * g) // max(1, y1 - y0 + 1)
        np.clip(gx, 0, g - 1, out=gx)
        np.clip(gy, 0, g - 1, out=gy)
        return gx * g + gy

    @staticmethod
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
