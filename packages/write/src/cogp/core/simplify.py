"""Douglas-Peucker vertex importance, in the form the LOD pyramid needs.

Each vertex records the perpendicular deviation that caused DP to select it, capped at
its parent's recorded error. The cap makes {v : err[v] >= t} ancestor-closed - if a
vertex is kept its parent is kept - which is exactly what makes a flat threshold
equivalent to running DP at tolerance t, and what bounds the resulting deviation by t.
This is the BLG-tree (van Oosterom 1990) flattened into an array.
"""
import numpy as np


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
