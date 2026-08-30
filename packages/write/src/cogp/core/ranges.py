"""Decompose an axis-aligned bbox into a bounded set of Hilbert index ranges."""
import numpy as np

from .hilbert import ORDER, xy_to_hilbert


def _cell_ranges(cells, order):
    """Exact half-open Hilbert index blocks for aligned quadtree cells.

    Self-similarity: the cell (cx, cy) at depth d is the k-th cell the curve visits,
    where k is its *order-d* Hilbert index, and it owns the contiguous block
    [k * 4**(order-d), (k+1) * 4**(order-d)).  Computing at order d instead of
    order 31, batched per depth, is what makes this cheap enough to run in a loop.
    """
    out = []
    by_depth = {}
    for cx, cy, depth in cells:
        by_depth.setdefault(depth, []).append((cx, cy))
    for depth, pts in by_depth.items():
        arr = np.asarray(pts, dtype=np.int64)
        if depth == 0:
            k = np.zeros(len(arr), dtype=np.int64)
        else:
            k = xy_to_hilbert(arr[:, 0], arr[:, 1], depth)
        span = 1 << (2 * (order - depth))
        base = k * span
        out.extend(zip(base.tolist(), (base + span).tolist()))
    return out


def hilbert_ranges(x0, y0, x1, y1, order=ORDER, max_ranges=32, max_depth=12):
    if x1 < x0 or y1 < y0:
        return []
    limit = (1 << order) - 1
    if x1 < 0 or y1 < 0 or x0 > limit or y0 > limit:
        return []
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(limit, x1), min(limit, y1)

    cells = []
    stack = [(0, 0, 0)]
    while stack:
        cx, cy, depth = stack.pop()
        size = 1 << (order - depth)
        cx0, cy0 = cx * size, cy * size
        cx1, cy1 = cx0 + size - 1, cy0 + size - 1
        if cx1 < x0 or cx0 > x1 or cy1 < y0 or cy0 > y1:
            continue
        if (cx0 >= x0 and cx1 <= x1 and cy0 >= y0 and cy1 <= y1) or depth >= max_depth:
            cells.append((cx, cy, depth))
            continue
        for dx in (0, 1):
            for dy in (0, 1):
                stack.append((cx * 2 + dx, cy * 2 + dy, depth + 1))

    return _merge(_cell_ranges(cells, order), max_ranges)


def _merge(ranges, max_ranges):
    if not ranges:
        return []
    ranges.sort()
    merged = [list(ranges[0])]
    for s, e in ranges[1:]:
        if s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])

    # Collapse the smallest gaps first until the cap is met. Over-fetches, never drops.
    if len(merged) > max_ranges:
        arr = np.array(merged, dtype=np.int64)
        while len(arr) > max_ranges:
            gaps = arr[1:, 0] - arr[:-1, 1]
            i = int(np.argmin(gaps))
            arr[i, 1] = arr[i + 1, 1]
            arr = np.delete(arr, i + 1, axis=0)
        merged = arr.tolist()

    return [(int(s), int(e)) for s, e in merged]
