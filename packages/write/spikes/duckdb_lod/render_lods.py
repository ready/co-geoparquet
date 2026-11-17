"""Draw what a reader would fetch at each level: the whole dataset at the coarse levels,
then a zoom into one place with each level at its own scale.

    uv run --no-project --with matplotlib --with shapely --with duckdb==2.0.0 --with numpy \
        python spikes/duckdb_lod/render_lods.py SRC.parquet OUT_DIR \
        [--variant whole] [--full 0 1 2 3] [--zoom 2 3 4 5 6] [--center -87.63 41.88]

Reads OUT_DIR/levels.parquet (compare.py, which carries each row's grid bbox) and writes
OUT_DIR/<variant>_full.png and OUT_DIR/<variant>_zoom.png. Level L's view is the dataset
extent / 2**L wide - the same assumption compare.py's gestalt cut makes - so a zoom panel
shows every row with level <= L whose bbox meets that window, which is what the reader
would download for it.
"""
import argparse
import math
from pathlib import Path

import duckdb
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import shapely  # noqa: E402
from matplotlib.collections import LineCollection  # noqa: E402

SCALE = 2**31 - 1
#: Road classes, coarsest first, with how each is drawn.
STYLE = [
    ("motorway", "#b2182b", 1.4), ("trunk", "#d6604d", 1.2), ("primary", "#f4a582", 1.0),
    ("secondary", "#4393c3", 0.8), ("tertiary", "#2166ac", 0.6),
]
OTHER = ("#7f7f7f", 0.35)


def grid(lon, lat):
    x = (np.asarray(lon) / 360.0 + 0.5) * SCALE
    lat = np.clip(np.asarray(lat), -85.051129, 85.051129)
    y = (0.5 - np.log(np.tan(np.pi / 4 + np.radians(lat) / 2)) / (2 * np.pi)) * SCALE
    return x, y


def fetch(con, src, levels, col, L, box):
    """Rows with level <= L whose bbox meets `box` (grid units), as drawable parts."""
    x0, y0, x1, y1 = box
    t = con.sql(f"""
        WITH keep AS (
            SELECT fid FROM read_parquet('{levels}')
            WHERE {col} <= {L} AND x1 >= {x0} AND x0 <= {x1} AND y1 >= {y0} AND y0 <= {y1})
        SELECT s.class, s.wkb
        FROM read_parquet('{src}', file_row_number = true) s
        SEMI JOIN keep ON s.file_row_number = keep.fid
    """).fetchnumpy()
    geoms = shapely.from_wkb([bytes(b) for b in t["wkb"]])
    parts, idx = shapely.get_parts(geoms, return_index=True)
    coords = shapely.get_coordinates(parts)
    counts = shapely.get_num_coordinates(parts)
    x, y = grid(coords[:, 0], coords[:, 1])
    starts = np.r_[0, np.cumsum(counts)[:-1]]
    cls = np.asarray(t["class"], dtype=object)[idx]
    return x, y, starts, counts, cls, len(t["wkb"])


def draw(ax, data, box, title):
    x, y, starts, counts, cls, nrows = data
    styled = {c for c, _, _ in STYLE}
    # Minor classes first so the major ones sit on top.
    for name, colour, lw in [(None, *OTHER)] + STYLE[::-1]:
        sel = np.flatnonzero(~np.isin(cls, list(styled)) if name is None else cls == name)
        if not len(sel):
            continue
        segs = [np.column_stack([x[s:s + c], y[s:s + c]])
                for s, c in zip(starts[sel], counts[sel])]
        ax.add_collection(LineCollection(segs, colors=colour, linewidths=lw))
    ax.set_xlim(box[0], box[2])
    ax.set_ylim(box[3], box[1])          # grid y grows southwards
    ax.set_aspect("equal")
    ax.set_xticks([])
    ax.set_yticks([])
    ax.set_title(f"{title}  -  {nrows:,} rows", fontsize=10)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("out", type=Path)
    ap.add_argument("--variant", default="whole", choices=["whole", "gestalt"])
    ap.add_argument("--full", type=int, nargs="*", default=[0, 1, 2, 3])
    ap.add_argument("--zoom", type=int, nargs="*", default=[2, 3, 4, 5, 6])
    ap.add_argument("--center", type=float, nargs=2, default=[-87.63, 41.88])  # Chicago
    a = ap.parse_args()
    levels = a.out / "levels.parquet"
    con = duckdb.connect()
    con.execute("SET enable_geoparquet_conversion=false")
    ext = con.sql(f"SELECT min(x0), min(y0), max(x1), max(y1) FROM read_parquet('{levels}') "
                  f"WHERE {a.variant} <> 255").fetchall()[0]
    full = tuple(float(v) for v in ext)
    width = max(full[2] - full[0], full[3] - full[1])

    if a.full:
        cols = 2
        rows = math.ceil(len(a.full) / cols)
        fig, axes = plt.subplots(rows, cols, figsize=(11 * cols, 6.5 * rows), squeeze=False)
        for ax, L in zip(axes.flat, a.full):
            draw(ax, fetch(con, a.src, levels, a.variant, L, full), full, f"level {L}")
            print("full", L, flush=True)
        for ax in list(axes.flat)[len(a.full):]:
            ax.axis("off")
        fig.tight_layout()
        fig.savefig(a.out / f"{a.variant}_full.png", dpi=100)

    if a.zoom:
        cx, cy = (float(v) for v in grid(*a.center))
        cols = min(3, len(a.zoom))
        rows = math.ceil(len(a.zoom) / cols)
        fig, axes = plt.subplots(rows, cols, figsize=(7 * cols, 7 * rows), squeeze=False)
        for ax, L in zip(axes.flat, a.zoom):
            h = width / 2 ** L / 2
            box = (cx - h, cy - h, cx + h, cy + h)
            km = 2 * h / SCALE * 40075 * math.cos(math.radians(a.center[1]))
            draw(ax, fetch(con, a.src, levels, a.variant, L, box), box,
                 f"level {L} at its own scale (~{km:,.0f} km wide)")
            print("zoom", L, flush=True)
        for ax in list(axes.flat)[len(a.zoom):]:
            ax.axis("off")
        fig.tight_layout()
        fig.savefig(a.out / f"{a.variant}_zoom.png", dpi=100)


if __name__ == "__main__":
    main()
