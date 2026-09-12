"""The LOD ladder: how many levels there are, how much each one may hold, and where a
ranking gets cut.

One ladder shape serves every pipeline. Level 0 is sized in BYTES, not in features,
because bytes are what the reader fetches before it can draw anything: a byte budget is a
property of the network and the format, while a feature count is a guess about someone's
GPU. Each level's budget is `ratio` times the one below it, because one zoom step doubles
linear scale and so quadruples area.

`Ladder` carries the whole shape and both cuts:

* `cut_by_bytes` - the byte-capped ladder every geometry build uses by default.
* `cut_by_counts` - the older cumulative-count ladder, still reachable with
  `level_bytes=None` for anyone who needs unpunctured road classes.
* `point_targets` - the same budget expressed as point counts, which is all the density
  selector needs, since a point is fixed width.

See docs/superpowers/specs/2026-09-03-byte-capped-lod-ladder-design.md and
docs/MEASUREMENTS.md.
"""
import numpy as np


class Ladder:
    """The level budgets a selector cuts its ranking against."""

    #: Raw geometry bytes per vertex: two float64 (x, y). The same unit
    #: `VertexConfig.target_bytes` and `build/rowgroup.py` already budget in, and the same
    #: unit `build/feature_builder.py`'s writer charges a row group for. It is the
    #: RAW size - measured on-disk (zstd + BYTE_STREAM_SPLIT) is 0.76-0.79x raw for both
    #: real CA artifacts, so a byte budget always over-, never under-estimates what is
    #: fetched.
    BYTES_PER_VERTEX = 16

    #: Cumulative geometry-byte budget for level 0. 2 MiB raw lands at 1.6-1.9 MB fetched
    #: (measured across the four real geometry artifacts), which is where the point
    #: pipeline's ladder already sits.
    DEFAULT_LEVEL_BYTES = 2 * 2**20

    #: The factor between consecutive levels' budgets. 4 is the same widening the count
    #: ladder uses, so the byte ladder produces the same five-layer shape - four budgeted
    #: levels plus one remainder - and, because the budget is cumulative bytes rather than
    #: a share of the input, L0 comes out at 8 row groups on every real artifact
    #: regardless of size.
    DEFAULT_LEVEL_RATIO = 4

    #: Budgeted levels before the remainder level.
    DEFAULT_N_LEVELS = 4

    def __init__(self, level_bytes=DEFAULT_LEVEL_BYTES, n_levels=DEFAULT_N_LEVELS,
                 ratio=DEFAULT_LEVEL_RATIO, targets=None):
        """`level_bytes=None` selects the count ladder; a non-positive budget is an error.

        `targets` overrides the count ladder's derived cumulative counts. It is ignored
        when a byte budget is set, since the byte ladder derives its own budgets.
        """
        if level_bytes is not None and int(level_bytes) <= 0:
            raise ValueError(
                f"level_bytes must be a positive byte budget, got {level_bytes!r}; "
                "pass level_bytes=None for the count-based ladder instead")
        self.level_bytes = None if level_bytes is None else int(level_bytes)
        self.n_levels = int(n_levels)
        self.ratio = int(ratio)
        self.targets = None if targets is None else list(targets)

    @property
    def capped(self):
        """True when this ladder cuts by bytes, False when it cuts by feature counts."""
        return self.level_bytes is not None

    def geometry_bytes(self, npoints):
        """Raw geometry bytes per feature, from its stored vertex count.

        `npoints` is the sidecar's `ST_NPoints` (`io/reader.py`'s `feature_metadata`),
        counted independently of the vertex count the written GeoArrow storage itself
        carries (`GeoArrowGeometry.counts`). Those two must agree exactly, ring-closing
        vertices included, or the ladder is charged for different vertices than the
        ones actually written to level 0; `tests/test_byte_capped_lod.py` asserts it.
        """
        return np.asarray(npoints, dtype=np.int64) * self.BYTES_PER_VERTEX

    def byte_budgets(self):
        """Cumulative byte budget per budgeted level: `level_bytes * ratio**L`."""
        return np.array(
            [self.level_bytes * self.ratio ** L for L in range(self.n_levels)],
            dtype=np.int64)

    def cut_by_bytes(self, rank_order, byte_per_feature):
        """Cut a ranking at cumulative geometry-byte budgets.

            level(ranked feature) = the coarsest L whose budget was not already spent
                                    by the features ranked ahead of it, else n_levels

        So there are `n_levels` budgeted levels plus one remainder level, and each level
        overshoots its budget by AT MOST one feature. The "not already spent" formulation
        - the budget is compared against the cumulative bytes BEFORE this feature, not
        including it - is what guarantees the overshoot goes to the coarse side: the
        coarsest-ranked feature always lands in level 0 even when it alone busts the
        budget. Admitting nothing instead would leave L0 empty, which is the failure that
        made a 2.96M-feature artifact render nothing at low zoom (see `cut_by_counts`).

        `rank_order` may be a SUBSET of the features - `ClassSelector` drops unknown
        classes, and both selectors drop unrenderable rows. Anything absent gets the
        remainder level and contributes no bytes to any budget.
        """
        if not self.capped:
            raise ValueError("cut_by_bytes needs a byte budget; this ladder has none")
        byte_per_feature = np.asarray(byte_per_feature, dtype=np.int64)
        order = np.asarray(rank_order, dtype=np.int64)
        lv = np.full(len(byte_per_feature), self.n_levels, dtype=np.uint8)
        if not len(order):
            return lv
        ranked = byte_per_feature[order]
        spent = np.cumsum(ranked) - ranked
        # side="right" -> the first budget STRICTLY greater than what is already spent,
        # i.e. the coarsest level with room left. Monotone in rank, because `spent` is.
        lv[order] = np.minimum(np.searchsorted(self.byte_budgets(), spent, side="right"),
                               self.n_levels).astype(np.uint8)
        return lv

    def count_targets(self, n):
        """Cumulative feature counts per level: a geometric ladder ending at n // ratio.

        The caller's explicit `targets` win when it gave any.
        """
        if self.targets is not None:
            return list(self.targets)
        return [max(1, int(n // (self.ratio ** (self.n_levels - L))))
                for L in range(self.n_levels)]

    def cut_by_counts(self, rank_order, n):
        """Cut a ranking at cumulative feature counts, coarsest first.

        The remainder level is `len(targets)`, which is `n_levels` for a derived ladder
        and the caller's own length when it passed `targets` explicitly.

        An earlier version derived absolute pixel thresholds from a world-scale model. On
        real Los Angeles building footprints that demanded a feature span ~0.4% of the
        earth width to reach level 0 - a threshold 3.2e7x larger than a median building -
        so every one of 2.96M features fell through to the finest level and a low-zoom
        view rendered nothing (the geoparquet-tiling research repo's docs/RESULTS.md
        section 21). LOD levels are not world zoom levels: level 0 is the coarsest view of
        *this* dataset, so the thresholds have to come from its own distribution.
        """
        targets = self.count_targets(n)
        order = np.asarray(rank_order, dtype=np.int64)
        lv = np.full(n, len(targets), dtype=np.uint8)
        for L in range(len(targets) - 1, -1, -1):
            lv[order[:min(int(targets[L]), n)]] = L
        return lv

    def point_targets(self, n_features):
        """The same budget as cumulative POINT counts, for the density selector.

        A point is fixed width - two float64, `BYTES_PER_VERTEX` - so the byte budget
        converts exactly to a count, and no per-dataset measurement is involved:

            level 0 count = level_bytes / BYTES_PER_VERTEX

        The level count then follows rather than being chosen: enough rungs for the top
        one to reach the dataset. The final level absorbs whatever remains, so every
        feature appears exactly once. A dataset at or below the first rung gets `[]`: one
        level holds everything, and a ladder over a file that fits on screen whole is four
        levels of ceremony.

        Each extra level costs storage, because splitting the file by level breaks Hilbert
        continuity and coordinate deltas grow. Fewer, coarser levels are cheaper to store
        and jumpier to look at.
        """
        if not self.capped:
            raise ValueError("point_targets needs a byte budget; this ladder has none")
        n = int(n_features)
        first = max(1, self.level_bytes // self.BYTES_PER_VERTEX)
        if n <= first:
            return []                      # one level holds everything
        out, t = [], first
        while t < n:
            out.append(t)
            t *= self.ratio
        return out

    def __repr__(self):
        return (f"Ladder(level_bytes={self.level_bytes!r}, n_levels={self.n_levels}, "
                f"ratio={self.ratio})")
