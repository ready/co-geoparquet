"""Draw what a reader would draw at each level, whole strokes against the gestalt cut.

    uv run --with matplotlib --with shapely python spikes/duckdb_lod/render.py \
        SRC.parquet OUT_DIR [--levels 0 1 2] [--crop x0 y0 x1 y1]

Reads OUT_DIR/levels.parquet from compare.py, writes OUT_DIR/levels.png (whole dataset)
and, with --crop (fractions of the extent), OUT_DIR/crop.png.
"""
import argparse
from pathlib import Path

import duckdb
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import shapely  # noqa: E402
from matplotlib.collections import LineCollection  # noqa: E402


def load(src, levels, max_level):
    con = duckdb.connect()
    con.execute("SET enable_geoparquet_conversion=false")
    t = con.sql(f"""
        SELECT l.whole, l.gestalt, s.wkb
        FROM (SELECT file_row_number AS fid, wkb
              FROM read_parquet('{src}', file_row_number = true)) s
        JOIN (SELECT * FROM read_parquet('{levels}')
              WHERE least(whole, gestalt) <= {max_level}) l USING (fid)
        ORDER BY fid
    """).fetchnumpy()
    geoms = shapely.from_wkb([bytes(b) for b in t["wkb"]])
    lon, lat = shapely.get_coordinates(geoms).T
    x = np.radians(lon)
    y = np.log(np.tan(np.pi / 4 + np.radians(lat) / 2))
    parts = shapely.get_parts(geoms, return_index=True)[1]
    counts = shapely.get_num_coordinates(shapely.get_parts(geoms))
    starts = np.r_[0, np.cumsum(counts)[:-1]]
    return t["whole"], t["gestalt"], parts, starts, counts, x, y


def draw(ax, mask, parts, starts, counts, x, y, title, lw):
    sel = np.flatnonzero(mask[parts])
    segs = [np.column_stack([x[s:s + c], y[s:s + c]]) for s, c in zip(starts[sel], counts[sel])]
    ax.add_collection(LineCollection(segs, linewidths=lw, colors="#1d3557"))
    ax.set_title(title, fontsize=9)
    ax.set_xticks([])
    ax.set_yticks([])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("out", type=Path)
    ap.add_argument("--levels", type=int, nargs="+", default=[0, 1, 2])
    ap.add_argument("--crop", type=float, nargs=4)
    a = ap.parse_args()
    whole, gest, parts, starts, counts, x, y = load(a.src, a.out / "levels.parquet", max(a.levels))
    box = (x.min(), y.min(), x.max(), y.max())

    for name, crop in [("levels", None), ("crop", a.crop)]:
        if name == "crop" and crop is None:
            continue
        if crop:
            w, h = box[2] - box[0], box[3] - box[1]
            lim = (box[0] + crop[0] * w, box[1] + crop[1] * h,
                   box[0] + crop[2] * w, box[1] + crop[3] * h)
        else:
            lim = box
        fig, axes = plt.subplots(2, len(a.levels), figsize=(6 * len(a.levels), 12),
                                 squeeze=False)
        for j, L in enumerate(a.levels):
            for i, (label, lv) in enumerate([("whole strokes", whole), ("gestalt", gest)]):
                ax = axes[i][j]
                n = int((lv <= L).sum())
                draw(ax, lv <= L, parts, starts, counts, x, y,
                     f"{label} - level {L} ({n:,} segments)", lw=0.5 if crop else 0.3)
                ax.set_xlim(lim[0], lim[2])
                ax.set_ylim(lim[1], lim[3])
                ax.set_aspect("equal")
        fig.tight_layout()
        fig.savefig(a.out / f"{name}.png", dpi=110)
        print(a.out / f"{name}.png")


if __name__ == "__main__":
    main()
