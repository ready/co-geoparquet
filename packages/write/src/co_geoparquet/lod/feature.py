"""Which features appear at which level: rank the features, then cut the ranking.

Points use a density quota (`lod.density`). Lines and polygons are RANKED here - by area
for discrete polygons, by class then length for networks - and the ranking is cut by
`lod.ladder.Ladder`.

The cut used to be by feature COUNT, and it still is when `level_bytes=None`. But the
reader always fetches all of level 0 for whatever is on screen, so L0's byte size IS the
first paint, and a count is a poor proxy for it: a California building averages 25
vertices (~400 B raw) against a road segment's 8 (~125 B), so "the largest n/256 features"
measured 20.2 MB for CA buildings (98 row groups, 63,066 features) and 31.5 MB of whole
road classes for CA segments (159 row groups) - 15-25x the point pipeline's L0, which is
1.16 MB of geometry for the same 10M-point artifact (1.30 MB when it also carried the
opt-in lod_level column), for the same shape of ladder. Nothing in the writer saw those
bytes; `target_bytes` shapes row groups, not levels.

Cutting by bytes instead puts statewide first paint at 1.6-1.9 MB on disk for every
geometry artifact, in line with points: measured on the rebuilt artifacts, L0 is 8 row
groups holding 1.70 MB / 4,370 features (CA buildings), 1.87 MB / 5,250 (CA segments),
1.62 MB / 3,254 (LA buildings) and 1.68 MB / 12,510 (LA segments). See
docs/superpowers/specs/2026-09-03-byte-capped-lod-ladder-design.md and
docs/MEASUREMENTS.md.
"""
from dataclasses import dataclass

import numpy as np

from .ladder import Ladder


@dataclass
class FeatureStats:
    """The per-feature columns a selector reads, whichever path measured them.

    One shape for both paths deliberately: `pipeline.py` fills it from
    `io.sources.geometry_stats_from_wkb` and `build/vertex_stream.py` from the Stage 1
    sidecar, and the two MUST cut the identical ladder or the byte-identity guarantee
    between the in-memory and streaming builds breaks. Sharing the value object is what
    makes that a single call rather than two hand-kept-in-sync branches.

    Every field is optional because the selectors need different subsets: the area
    selector never looks at `classes`, the class selector never computes `area`, and the
    count ladder needs neither `npoints` nor `renderable`.
    """

    npoints: np.ndarray = None
    renderable: np.ndarray = None
    area: np.ndarray = None
    length: np.ndarray = None
    classes: np.ndarray = None

    def __len__(self):
        """The feature count, from whichever column this build actually measured."""
        for col in (self.npoints, self.area, self.classes, self.length):
            if col is not None:
                return len(col)
        return 0


class FeatureSelector:
    """Assign one LOD level per feature. Rank, then cut.

    Template method: `levels()` is the whole algorithm and subclasses do not override it.
    They supply `rank()`, the ordering, and `count_levels()`, the count ladder - which is
    NOT always a cut of the same ranking, see `ClassSelector`.
    """

    def __init__(self, ladder=None):
        self.ladder = Ladder() if ladder is None else ladder

    @staticmethod
    def for_name(name, class_order=None, ladder=None):
        """The selector a config names, validated before any scan runs.

        Both entry points construct through here, so they reject the same inputs with the
        same message.
        """
        if name == "area":
            return AreaSelector(ladder=ladder)
        if name == "class":
            return ClassSelector(class_order, ladder=ladder)
        raise ValueError(f"unknown selector {name!r}; expected 'area' or 'class'")

    def levels(self, stats):
        """One level per feature, in file row order, as uint8."""
        if self.ladder.capped:
            return self.ladder.cut_by_bytes(
                self.rank(stats, stats.renderable),
                self.ladder.geometry_bytes(stats.npoints))
        return self.count_levels(stats)

    def rank(self, stats, renderable=None):
        """Feature indices, coarsest first. Features excluded by `renderable` are left
        out of the returned order entirely."""
        raise NotImplementedError

    def count_levels(self, stats):
        """This selector's count ladder, used when the ladder carries no byte budget."""
        raise NotImplementedError


class AreaSelector(FeatureSelector):
    """Discrete polygons: the biggest footprints are the ones worth drawing first."""

    def rank(self, stats, renderable=None):
        """Indices ordered largest area first, stable, NaN areas last.

        The SAME ordering feeds either ladder, shared rather than repeated, so switching
        `level_bytes` on and off can never reorder features for a reason unrelated to the
        budget.

        Features marked False in `renderable` are left OUT. They are forced to
        `io.writer.NULL_LEVEL` downstream regardless of what the ladder says, so their
        possibly large geometry must not consume a level's byte budget.
        """
        areas = np.asarray(stats.area, dtype=np.float64)
        # -nan_to_num(nan=-inf) is +inf, which sorts last: a NaN area (a non-finite or
        # empty geometry) is ranked behind every real one rather than crashing the sort.
        key = -np.nan_to_num(areas, nan=-np.inf)
        if renderable is None:
            return np.argsort(key, kind="stable")
        idx = np.flatnonzero(np.asarray(renderable, dtype=bool))
        return idx[np.argsort(key[idx], kind="stable")]

    def count_levels(self, stats):
        """Rank by area and cut at cumulative count targets.

        Ranked WITHOUT the renderable filter, which the count ladder never applied: it
        counts features, and an unrenderable one costs a count either way.
        """
        n = len(np.asarray(stats.area, dtype=np.float64))
        return self.ladder.cut_by_counts(self.rank(stats), n)


class ClassSelector(FeatureSelector):
    """Networks: whole road classes are what degrade gracefully, not arbitrary subsets."""

    def __init__(self, class_order, ladder=None):
        if class_order is None:
            raise ValueError(
                "selector='class' requires class_order: pass the class names in "
                "priority order, coarsest first. There is no default taxonomy.")
        super().__init__(ladder=ladder)
        self.class_order = list(class_order)

    def _ranks(self, classes):
        """Position of each feature's class in `class_order`, -1 for unknown."""
        rank = {c: i for i, c in enumerate(self.class_order)}
        return np.array([rank.get(str(c), -1) for c in np.asarray(classes)],
                        dtype=np.int64)

    def rank(self, stats, renderable=None):
        """Indices ordered by class rank, then by LENGTH descending within a class.

        Unknown classes are left out entirely: they belong at the finest level, and they
        must not consume a budget to get there.

        The length tie-break is what the byte cap needs and the count ladder never did: a
        budget can now split one class across two levels, and when it does, the segments
        dropped from the coarser level should be the SHORT ones - sub-pixel at the zoom
        where that level is the finest thing on screen - rather than an arbitrary subset.
        `count_levels`'s argument still holds (dropping a whole class degrades a network
        uniformly, dropping individual segments punctures it); the cap trades some
        puncturing for a bounded first paint, and this tie-break keeps the puncturing to
        the least visible segments. `level_bytes=None` restores unpunctured classes.
        """
        r = self._ranks(stats.classes)
        eligible = r >= 0
        if renderable is not None:
            eligible &= np.asarray(renderable, dtype=bool)
        idx = np.flatnonzero(eligible)
        if stats.length is None:
            return idx[np.argsort(r[idx], kind="stable")]
        # lexsort's LAST key is the primary one: class rank ascending, then length
        # descending. NaN becomes -inf and so sorts last within its class.
        keyed = -np.nan_to_num(np.asarray(stats.length, dtype=np.float64)[idx],
                               nan=-np.inf)
        return idx[np.lexsort((keyed, r[idx]))]

    def count_levels(self, stats):
        """Bucket features into levels by their class's rank, whole classes at a time.

        This is NOT a cut of `rank()`: it buckets `class_order` into `n_levels` equal
        chunks and sends every member of a class to the same level, which is what keeps a
        network unpunctured. Unknown classes go to the finest level - better to show them
        late than to drop them.
        """
        classes = np.asarray(stats.classes)
        n_levels = self.ladder.n_levels
        lv = np.full(len(classes), n_levels, dtype=np.uint8)
        if not self.class_order:
            return lv
        per = max(1, int(np.ceil(len(self.class_order) / max(1, n_levels))))
        r = self._ranks(classes)
        known = r >= 0
        lv[known] = np.minimum(r[known] // per, n_levels).astype(np.uint8)
        return lv
