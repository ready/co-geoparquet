"""Which features appear at which level: rank the features, then cut the ranking.

Points use a density quota (`lod.density_selector`). Lines and polygons are RANKED here - by area
for discrete polygons, by class then length for networks, or as whole strokes for lines - and
the ranking is cut by `lod.ladder.Ladder`.

The cut used to be by feature COUNT, and it still is when `level_bytes=None`. But the
reader always fetches all of level 0 for whatever is on screen, so L0's byte size IS the
first paint, and a count is a poor proxy for it: a California building averages 25
vertices (~400 B raw) against a road segment's 8 (~125 B), so "the largest n/256 features"
measured 20.2 MB for CA buildings (98 row groups, 63,066 features) and 31.5 MB of whole
road classes for CA segments (159 row groups) - 15-25x the point pipeline's L0, which is
1.16 MB of geometry for the same 10M-point artifact (1.30 MB when it also carried the
opt-in lod_level column), for the same shape of ladder. Nothing in the writer saw those
bytes; `target_bytes` shapes row groups, not levels.

"""
from dataclasses import dataclass

import numpy as np

from ..core.simplify import quantize_errors
from .ladder import Ladder
from .selector import Selector


@dataclass
class FeatureStats:
    """The per-feature columns a selector reads, whichever path measured them.

    `build/feature_builder.py` fills it from the Stage 1 sidecar - one DuckDB scan
    producing `lod_input`, `npoints` and `renderable` per feature - and hands it to a
    selector, which is the only thing that reads these columns.

    Every field is optional because the selectors need different subsets: the area
    selector never looks at `classes`, the class selector never computes `area`, only the
    stroke selector reads `ends`, and the count ladder needs neither `npoints` nor
    `renderable`.
    """

    npoints: np.ndarray = None
    renderable: np.ndarray = None
    area: np.ndarray = None
    length: np.ndarray = None
    classes: np.ndarray = None
    #: (n, 8) int64 per line, on the quantized grid: first vertex, second vertex,
    #: second-to-last vertex, last vertex, each as x, y. -1 where the feature is not a
    #: LineString. Only the stroke selector reads it.
    ends: np.ndarray = None

    def __len__(self):
        """The feature count, from whichever column this build actually measured."""
        for col in (self.npoints, self.area, self.classes, self.length):
            if col is not None:
                return len(col)
        return 0


class FeatureSelector(Selector):
    """Assign one LOD level per feature. Rank, then cut.

    Template method: `levels()` is the whole algorithm and subclasses do not override it.
    They supply `rank()`, the ordering, and `count_levels()`, the count ladder - which is
    NOT always a cut of the same ranking, see `ClassSelector`.
    """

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
        if name == "stroke":
            return StrokeSelector(ladder=ladder)
        raise ValueError(f"unknown selector {name!r}; expected one of {SELECTOR_NAMES}")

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

        Lines have an `ST_Area` of exactly 0, so on a line input every key ties and this
        ranking is source row order. Use `StrokeSelector` for lines.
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


def build_strokes(ends, max_deflection=45.0):
    """Group line segments into strokes: chains that continue through their junctions in
    the straightest direction (Thomson & Richardson 1999, "good continuation").

    At every node - a grid point where segment ends coincide exactly - each pair of ends
    is scored by its deflection: 0 degrees when one segment carries straight on into the
    other. Pairs are accepted best first while neither end is taken yet, and only below
    `max_deflection`, so a T-junction's through road pairs up and its stem ends there.
    No attribute is consulted. The accepted pairs join segments, and their connected
    components are the strokes.

    `ends` is `FeatureStats.ends`. Returns one stroke id per feature, the smallest
    feature index in the stroke; a feature that is not a LineString is a stroke of one.
    """
    ends = np.asarray(ends, dtype=np.int64)
    n = len(ends)
    label = np.arange(n, dtype=np.int64)
    valid = np.all(ends >= 0, axis=1)
    feat = np.flatnonzero(valid)
    if len(feat) < 2:
        return label

    # Two incidences per line: (node, direction INTO the line from that node).
    e = ends[feat]
    node = np.concatenate([(e[:, 0] << 32) | e[:, 1], (e[:, 6] << 32) | e[:, 7]])
    dx = np.concatenate([e[:, 2] - e[:, 0], e[:, 4] - e[:, 6]]).astype(np.float64)
    dy = np.concatenate([e[:, 3] - e[:, 1], e[:, 5] - e[:, 7]]).astype(np.float64)
    owner = np.concatenate([feat, feat])
    norm = np.hypot(dx, dy)
    ok = norm > 0
    node, dx, dy, owner, norm = node[ok], dx[ok], dy[ok], owner[ok], norm[ok]
    dx /= norm
    dy /= norm

    order = np.argsort(node, kind="stable")
    node, dx, dy, owner = node[order], dx[order], dy[order], owner[order]
    starts = np.flatnonzero(np.r_[True, node[1:] != node[:-1]])
    degree = np.diff(np.r_[starts, len(node)])

    # Every pair of ends at every node, built one degree at a time.
    pa_, pb_ = [], []
    for d in np.unique(degree[degree >= 2]).tolist():
        base = starts[degree == d]
        i, j = np.triu_indices(d, 1)
        pa_.append((base[:, None] + i).ravel())
        pb_.append((base[:, None] + j).ravel())
    if not pa_:
        return label
    a = np.concatenate(pa_)
    b = np.concatenate(pb_)
    # Straight on means the two directions point AWAY from each other: deflection is
    # 180 degrees minus the angle between them.
    cos = np.clip(dx[a] * dx[b] + dy[a] * dy[b], -1.0, 1.0)
    deflection = 180.0 - np.degrees(np.arccos(cos))
    keep = (deflection <= max_deflection) & (owner[a] != owner[b])
    a, b, deflection = a[keep], b[keep], deflection[keep]

    # Best pair first. At a node of degree 2 the one pair cannot conflict with anything,
    # so only higher-degree nodes go through the greedy loop.
    simple = degree[np.searchsorted(starts, a, side="right") - 1] == 2
    ea, eb = list(owner[a[simple]]), list(owner[b[simple]])
    hard = np.flatnonzero(~simple)
    hard = hard[np.argsort(deflection[hard], kind="stable")]
    used = np.zeros(len(node), dtype=bool)
    for k, (x, y) in zip(hard.tolist(), zip(a[hard].tolist(), b[hard].tolist())):
        if used[x] or used[y]:
            continue
        used[x] = used[y] = True
        ea.append(owner[x])
        eb.append(owner[y])
    if not ea:
        return label
    ea = np.asarray(ea, dtype=np.int64)
    eb = np.asarray(eb, dtype=np.int64)

    # Connected components by min-label propagation with pointer jumping.
    while True:
        m = np.minimum(label[ea], label[eb])
        before = label.copy()
        np.minimum.at(label, ea, m)
        np.minimum.at(label, eb, m)
        while True:
            jumped = label[label]
            if np.array_equal(jumped, label):
                break
            label = jumped
        if np.array_equal(label, before):
            return label


class StrokeSelector(FeatureSelector):
    """Lines as whole strokes: a road is drawn entirely or not at all.

    Ranking single segments - by length, class or a per-cell quota - keeps some pieces of
    a road and drops the rest, so low and mid zooms show scattered dashes. Road-network
    generalisation selects strokes instead (Thomson & Richardson 1999; Benz & Weibel
    2014): `build_strokes` chains segments that continue each other, and every segment of
    a stroke takes the stroke's level. No class column is needed.

    A stroke's importance is a `vertex_err` code, on the same log2 scale as the per-vertex
    errors:

        code = quantize_errors(stroke length in grid units / MIN_PIXELS)

    i.e. the tolerance at which the stroke would be shorter than `MIN_PIXELS` pixels,
    since a reader's tolerance `t` is one screen pixel in grid units. Strokes are ranked by
    code, longest first, and cut whole at the ladder's byte budgets. Because the cut walks
    codes in descending order, each level holds a contiguous code range - adjacent levels
    share at most the one code the budget split - and `level_codes` describes it: every
    stroke with code `>= qMin` lies in a level whose maximum is `>= qMin`. `codes` is the
    per-feature code the writer caps `vertex_err` at, so one `qMin` both thins vertices
    and hides whole strokes.
    """

    #: A stroke stops mattering once it is shorter than this many pixels.
    MIN_PIXELS = 8

    def __init__(self, ladder=None, max_deflection=45.0, min_pixels=MIN_PIXELS):
        super().__init__(ladder=ladder)
        self.max_deflection = float(max_deflection)
        self.min_pixels = float(min_pixels)
        self.strokes = None
        self.codes = None

    def stroke_codes(self, stats):
        """Stroke id and stroke importance code per feature; also stored on `self`."""
        strokes = build_strokes(stats.ends, self.max_deflection)
        length = np.nan_to_num(np.asarray(stats.length, dtype=np.float64), nan=0.0)
        total = np.bincount(strokes, weights=length, minlength=len(strokes))
        self.strokes = strokes
        self.codes = quantize_errors(total[strokes] / self.min_pixels)
        return strokes, self.codes

    def levels(self, stats):
        """Whole strokes, highest code first, cut at the ladder."""
        strokes, codes = self.stroke_codes(stats)
        n = len(strokes)
        lv = np.full(n, self.ladder.n_levels, dtype=np.uint8)
        eligible = np.ones(n, dtype=bool) if stats.renderable is None else \
            np.asarray(stats.renderable, dtype=bool)
        if not eligible.any():
            return lv

        # One row per stroke: its code, its length and its cost.
        ids, inv = np.unique(strokes[eligible], return_inverse=True)
        length = np.nan_to_num(np.asarray(stats.length, dtype=np.float64), nan=0.0)
        s_len = np.bincount(inv, weights=length[eligible])
        s_code = codes[eligible][np.unique(inv, return_index=True)[1]]
        if self.ladder.capped:
            cost = np.bincount(inv, weights=self.ladder.geometry_bytes(
                np.asarray(stats.npoints)[eligible])).astype(np.int64)
        else:
            cost = np.ones(len(ids), dtype=np.int64)
        order = np.lexsort((ids, -s_len, -s_code.astype(np.int64)))

        spent = np.cumsum(cost[order]) - cost[order]
        budgets = (self.ladder.byte_budgets() if self.ladder.capped else
                   np.asarray(self.ladder.count_targets(len(ids)), dtype=np.int64))
        per_stroke = np.empty(len(ids), dtype=np.uint8)
        per_stroke[order] = np.minimum(np.searchsorted(budgets, spent, side="right"),
                                       len(budgets))
        lv[eligible] = per_stroke[inv]
        return lv

    def rank(self, stats, renderable=None):
        raise NotImplementedError("StrokeSelector cuts whole strokes in levels()")

    def count_levels(self, stats):
        return self.levels(stats)


def level_codes(levels, codes, renderable=None):
    """`[min, max]` stroke code per level present, in level order: what a reader compares
    `qMin` against to decide which levels a view needs."""
    levels = np.asarray(levels)
    codes = np.asarray(codes)
    if renderable is not None:
        keep = np.asarray(renderable, dtype=bool)
        levels, codes = levels[keep], codes[keep]
    out = []
    for L in np.unique(levels).tolist():
        c = codes[levels == L]
        out.append([int(c.min()), int(c.max())])
    return out


def default_selector(geom_type):
    """The feature selector a line/polygon build uses when none is given: whole strokes for
    lines, area for polygons. Points never reach a feature selector; they always go through
    the density quota."""
    return "stroke" if "LineString" in str(geom_type) else "area"


#: Every name `FeatureSelector.for_name` accepts, in the order the CLI lists them.
SELECTOR_NAMES = ("area", "class", "stroke")
