"""Douglas-Peucker vertex importance, in the form the LOD pyramid needs.

Each vertex records the perpendicular deviation that caused DP to select it, capped at
its parent's recorded error. The cap makes {v : err[v] >= t} ancestor-closed - if a
vertex is kept its parent is kept - which is exactly what makes a flat threshold
equivalent to running DP at tolerance t, and what bounds the resulting deviation by t.
This is the BLG-tree (van Oosterom 1990) flattened into an array.

`vertex_errors` computes one ring; `vertex_errors_ranges` computes many, producing
BIT-IDENTICAL values (asserted in tests/test_vertex_err_column.py) at ~3.7x the
throughput - which matters because the `vertex_err` column runs this over every
ring of every feature. `quantize_errors` is the wire encoding that column carries;
its formula is a format contract, specified in docs/FORMAT.md.
"""
import numpy as np

#: Codes per octave in `quantize_errors`. 8 gives ~9% tolerance resolution
#: (2**(1/8) - 1), which is finer than any zoom step a reader picks a tolerance
#: for, and leaves 254 finite codes covering 0 .. 2**31.75 grid units - wider
#: than the whole order-31 world, so the clamp is headroom rather than a ceiling.
VERR_LOG2_STEPS = 8

#: Reserved for "never drop this vertex": what `vertex_errors` returns as +inf,
#: i.e. a ring's first and last vertex (and every vertex of a ring too short to
#: have an interior). Distinct from 254 so a reader can tell a mandatory vertex
#: from a merely enormous error.
VERR_INFINITE = 255


def quantize_errors(err):
    """Douglas-Peucker errors in grid units -> the `vertex_err` column's uint8 codes.

        q(err) = 255                                        if err is not finite
               = clip(rint(8 * log2(1 + err_grid)), 0, 254)  otherwise

    Scale-free by construction: the code is a logarithm, so a fixed number of
    codes covers every magnitude a tolerance might take, and a reader converts a
    tolerance to a code rather than the other way round (docs/FORMAT.md's
    "vertex_err" section). `log2(1 + err)` rather than `log2(err)` so that a
    collinear vertex (error exactly 0) lands on code 0 instead of -inf.

    Rounding is numpy's `rint` - round-half-to-even. The tie is unreachable for
    any real error (it needs `8*log2(1+err)` to be exactly k.5), so a reader that
    rounds half away from zero when converting its own tolerance agrees with this
    on every value it will ever meet.

    A non-finite error is 255 whether it is +inf (`vertex_errors`'s "never drop")
    or NaN (which `vertex_errors` cannot produce from finite coordinates, but
    which a caller could hand in): 255 over-keeps, and over-keeping is the safe
    direction for a field a reader uses to DROP vertices.
    """
    err = np.asarray(err, dtype=np.float64)
    finite = np.isfinite(err)
    with np.errstate(invalid="ignore", divide="ignore"):
        q = np.rint(VERR_LOG2_STEPS * np.log2(1.0 + err))
    # Clip before the uint8 cast, and only on the finite entries: casting inf or
    # NaN to uint8 is undefined in numpy (it warns and produces garbage), and
    # every non-finite entry is overwritten with 255 immediately below anyway.
    out = np.full(err.shape, VERR_INFINITE, dtype=np.uint8)
    out[finite] = np.clip(q[finite], 0.0, 254.0).astype(np.uint8)
    return out


def _perp(xs, ys):
    """Perpendicular distance of each point to the chord joining the first and last."""
    x0, y0, x1, y1 = xs[0], ys[0], xs[-1], ys[-1]
    dx, dy = x1 - x0, y1 - y0
    den = float(np.hypot(dx, dy))
    if den == 0.0:
        return np.hypot(xs - x0, ys - y0)
    return np.abs(dy * (xs - x0) - dx * (ys - y0)) / den


def vertex_errors(xs, ys):
    xs = np.asarray(xs, dtype=np.float64)
    ys = np.asarray(ys, dtype=np.float64)
    n = len(xs)
    err = np.zeros(n, dtype=np.float64)
    if n == 0:
        return err
    err[0] = err[-1] = np.inf
    if n <= 2:
        return err

    stack = [(0, n - 1, np.inf)]
    while stack:
        i, j, cap = stack.pop()
        if j <= i + 1:
            continue
        d = _perp(xs[i:j + 1], ys[i:j + 1])
        k_rel = int(np.argmax(d))
        k = i + k_rel
        if k == i or k == j:            # degenerate: no interior maximum
            continue
        err[k] = min(float(d[k_rel]), cap)
        stack.append((i, k, err[k]))
        stack.append((k, j, err[k]))
    return err


def vertex_errors_ranges(xs, ys, offsets):
    """`vertex_errors` over many consecutive rings at once, into one flat array.

    `offsets` is the ring boundary array (len(rings) + 1, ascending, last entry
    len(xs)) - exactly the offsets a GeoArrow geometry's innermost list level
    already carries, so the caller hands over what it has.

    Why this exists rather than a loop over `vertex_errors`: real data is many
    tiny rings, not a few big ones - Los Angeles building footprints average 12.4
    vertices per ring - and at that size `vertex_errors` is entirely numpy
    call overhead. `_perp` alone issues eight array operations on 12-element
    arrays per DP step. Measured on 100,000 real LA footprints (1,256,780
    vertices in 101,494 rings): 252,833 vertices/s through per-ring
    `vertex_errors` (4.97 s), 951,390 vertices/s here (1.32 s) - 3.8x. (Same walk,
    same stack: this is NOT a different algorithm, and recursion was never
    involved - `vertex_errors` has always been iterative, so ring size is bounded
    by nothing but memory. A 4,057-vertex road segment is fine in both.)

    The values are BIT-IDENTICAL to `vertex_errors`, which is a requirement, not
    a hope: they are the wire values of the `vertex_err` column, so two entry
    points that disagreed in the last bit could quantise to different codes at a
    rounding boundary. What makes them identical is that the arithmetic is the
    same operations in the same order on the same float64s - the interior
    deviation is still `abs(dy*(x-x0) - dx*(y-y0)) / den` evaluated per point,
    just in Python scalars instead of a numpy temporary, and `den` is still
    `np.hypot`, whose last bit is not reproducible from `math.hypot` or
    `sqrt(dx*dx+dy*dy)`. The zero-length-chord branch stays in numpy for the
    same reason: it needs `np.hypot` per point. `tests/test_vertex_err_column.py`
    asserts the equality over random, closed, collinear and all-duplicate rings.
    """
    xs = np.asarray(xs, dtype=np.float64)
    ys = np.asarray(ys, dtype=np.float64)
    offsets = np.asarray(offsets, dtype=np.int64)
    err = np.zeros(len(xs), dtype=np.float64)
    inf = float("inf")

    bounds = offsets.tolist()
    for r in range(len(bounds) - 1):
        base, end = bounds[r], bounds[r + 1]
        n = end - base
        if n == 0:
            continue
        err[base] = err[end - 1] = inf
        if n <= 2:
            continue
        # One small Python list per ring rather than one huge one for the file:
        # list indexing is ~3x faster than numpy scalar indexing in the inner
        # loop, but `xs.tolist()` over a 34M-vertex artifact would cost ~1 GB of
        # float objects. Per ring it is a few hundred bytes, live for one ring.
        rx = xs[base:end].tolist()
        ry = ys[base:end].tolist()
        stack = [(0, n - 1, inf)]
        while stack:
            i, j, cap = stack.pop()
            if j <= i + 1:
                continue
            x0 = rx[i]
            y0 = ry[i]
            dx = rx[j] - x0
            dy = ry[j] - y0
            den = float(np.hypot(dx, dy))
            if den == 0.0:
                # Coincident chord endpoints - which is EVERY closed ring's first
                # step, not an edge case. `_perp`'s own fallback: distance from
                # the shared endpoint. np.hypot per point, so numpy it stays.
                d = np.hypot(xs[base + i:base + j + 1] - x0,
                             ys[base + i:base + j + 1] - y0)
                k_rel = int(np.argmax(d))
                if k_rel == 0 or k_rel == j - i:
                    continue
                k = i + k_rel
                best = float(d[k_rel])
            else:
                best = -1.0
                k = -1
                for t in range(i + 1, j):
                    v = abs(dy * (rx[t] - x0) - dx * (ry[t] - y0)) / den
                    if v > best:
                        best = v
                        k = t
                # `_perp` computes the deviation for the chord endpoints too, and
                # both are exactly 0 there (index i trivially; index j because
                # `dy*dx - dx*dy` cancels exactly). So when no interior point
                # beats 0, np.argmax returns index 0 and `vertex_errors` bails on
                # `k == i`. Same bail, same condition.
                if best == 0.0:
                    continue
            e = cap if cap < best else best      # min(best, cap), same value
            err[base + k] = e
            stack.append((i, k, e))
            stack.append((k, j, e))
    return err
