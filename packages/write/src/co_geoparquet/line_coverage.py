"""Choose stroke-prefix boundaries from the first stroke touching each screen cell."""

import numpy as np
import pyarrow.compute as pc

from .core.quantize import lonlat_to_xy

# One cell per 2 px stroke on an 1100 x 820 reference viewport.
_WIDTH, _HEIGHT = 550, 410
_EMPTY = np.iinfo(np.int64).max


def _views(con):
    west, south, east, north = con.sql("""
        SELECT min(lon_min), min(lat_min), max(lon_max), max(lat_max)
        FROM _cogp_features WHERE renderable
    """).fetchall()[0]
    x, y = lonlat_to_xy([west, east], [north, south])
    x0, x1 = map(int, x)
    y0, y1 = map(int, y)
    scale = max((x1 - x0 + 1) / _WIDTH, (y1 - y0 + 1) / _HEIGHT)
    buckets = con.execute("""
        SELECT (cx - ?) * 8 // ? AS gx, (cy - ?) * 8 // ? AS gy,
               avg(cx), avg(cy), count(*) AS population
        FROM _cogp_features WHERE renderable GROUP BY gx, gy
        ORDER BY population DESC, gx, gy
    """, [x0, x1 - x0 + 1, y0, y1 - y0 + 1]).fetchall()
    gx, gy, cx, cy, _ = buckets[0]
    centers = [((x0 + x1) / 2, (y0 + y1) / 2, scale),
               (cx, cy, scale / 4), (cx, cy, scale / 16)]
    for hx, hy, dx, dy, _ in buckets[1:]:
        if max(abs(hx - gx), abs(hy - gy)) > 1:
            centers.append((dx, dy, scale / 16))
            break
    return [(cx - _WIDTH * step / 2, cy - _HEIGHT * step / 2, step)
            for cx, cy, step in centers]


def _paint(grid, view, x, y, ends, ranks):
    # Clip before sampling: a long line crossing a city viewport only costs the
    # visible length, even if both endpoints are far outside it.
    left, top, step = view
    right, bottom = left + step * _WIDTH, top + step * _HEIGHT
    ax, bx = x[ends - 1], x[ends]
    ay, by = y[ends - 1], y[ends]
    hit = ((np.minimum(ax, bx) < right) & (np.maximum(ax, bx) >= left)
           & (np.minimum(ay, by) < bottom) & (np.maximum(ay, by) >= top))
    if not np.any(hit):
        return
    ax, ay = (ax[hit] - left) / step, (ay[hit] - top) / step
    dx, dy = (bx[hit] - left) / step - ax, (by[hit] - top) / step - ay
    ranks = ranks[hit]
    lo, hi = np.zeros(len(ax)), np.ones(len(ax))
    for a, d, size in ((ax, dx, _WIDTH), (ay, dy, _HEIGHT)):
        moves = d != 0
        enter, leave = -a[moves] / d[moves], (size - a[moves]) / d[moves]
        lo[moves] = np.maximum(lo[moves], np.minimum(enter, leave))
        hi[moves] = np.minimum(hi[moves], np.maximum(enter, leave))
    keep = hi >= lo
    ax, ay = (ax + dx * lo)[keep], (ay + dy * lo)[keep]
    dx, dy = (dx * (hi - lo))[keep], (dy * (hi - lo))[keep]
    ranks = ranks[keep]
    steps = np.maximum(1, np.ceil(np.maximum(abs(dx), abs(dy))).astype(int))
    counts = steps + 1
    idx = np.repeat(np.arange(len(steps)), counts)
    t = (np.arange(len(idx)) - np.repeat(counts.cumsum() - counts, counts)) / steps[idx]
    px = np.clip((ax[idx] + dx[idx] * t).astype(int), 0, _WIDTH - 1)
    py = np.clip((ay[idx] + dy[idx] * t).astype(int), 0, _HEIGHT - 1)
    np.minimum.at(grid, py * _WIDTH + px, ranks[idx])


def _first_strokes(con, forced):
    views = _views(con)
    grids = [np.full(_WIDTH * _HEIGHT, _EMPTY, dtype=np.int64) for _ in views]
    batches = con.sql(f"""
        SELECT CASE WHEN {forced} THEN 0 ELSE r.ordinal END AS ordinal, f.line_paths
        FROM _cogp_features f JOIN _cogp_stroke s USING (feature_index)
        JOIN _cogp_stroke_order r USING (sid) WHERE f.renderable
    """).to_arrow_reader(4096)
    try:
        for batch in batches:
            parts = batch.column(1)
            lines = pc.list_flatten(parts)
            coords = pc.list_flatten(lines)
            ranks = np.repeat(batch.column(0).to_numpy(), np.diff(parts.offsets.to_numpy()))
            owners = np.repeat(np.arange(len(lines)), np.diff(lines.offsets.to_numpy()))
            ends = np.flatnonzero(owners[1:] == owners[:-1]) + 1
            x, y = lonlat_to_xy(coords.field("x").to_numpy(), coords.field("y").to_numpy())
            for start in range(0, len(ends), 2048):
                segment = ends[start:start + 2048]
                priority = ranks[owners[segment]]
                for grid, view in zip(grids, views):
                    _paint(grid, view, x, y, segment, priority)
    finally:
        batches.close()
    return [np.sort(grid[grid != _EMPTY]) for grid in grids]


def _last_rank(hits, allowed, last):
    return int(hits[allowed]) - 1 if allowed < len(hits) else last


def boundaries(views, first, last):
    """Largest whole-stroke prefix per step; a single oversized jump stands alone."""
    overview = max(first, _last_rank(views[0], len(views[0]) * 60 // 100, last))
    cuts = [first]
    while cuts[-1] < last:
        previous = cuts[-1]
        end = overview if previous < overview else last
        for hits in views:
            covered = int(np.searchsorted(hits, previous, side="right"))
            end = min(end, _last_rank(hits, covered + len(hits) * 15 // 100, last))
        cuts.append(max(previous + 1, end))
    return cuts, cuts.index(overview)


def assign_strokes(con, ranked, order, byte_budget, oversize_span):
    con.execute(f"""
        CREATE OR REPLACE TEMP TABLE _cogp_stroke_order AS
        SELECT *, row_number() OVER (ORDER BY {order}) AS ordinal,
               sum(cost) OVER (ORDER BY {order} ROWS UNBOUNDED PRECEDING) - cost AS spent
        FROM (SELECT sid AS feature_index, * FROM ({ranked}))
    """)
    first, last = con.execute("""
        SELECT count(*) FILTER (WHERE spent < ?), count(*) FROM _cogp_stroke_order
    """, [byte_budget]).fetchall()[0]
    forced = "false" if oversize_span is None else f"f.ext > {int(oversize_span)}"
    cuts, overview = boundaries(_first_strokes(con, forced), first, last)
    whens = " ".join(f"WHEN ordinal <= {end} THEN {i}" for i, end in enumerate(cuts[:-1]))
    level = f"CASE {whens} ELSE {len(cuts) - 1} END" if whens else "0"
    con.execute(f"CREATE OR REPLACE TEMP TABLE _cogp_lv AS "
                f"SELECT sid AS feature_index, {level} AS level FROM _cogp_stroke_order")
    return overview
