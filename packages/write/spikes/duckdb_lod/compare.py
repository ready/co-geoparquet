"""Run the SQL LOD spike against the current Python path on one line dataset.

    .venv/bin/python spikes/duckdb_lod/compare.py SRC.parquet OUT_DIR [--min-px 3 --max-gap-px 6]

Checks that the SQL path reproduces the current writer (Hilbert key, strokes, whole-
stroke levels), then reports what the gestalt cut changes, and writes
`levels.parquet` (fid, hilbert, sid, whole, gestalt) for render.py.
"""
import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import duckdb_lod as d  # noqa: E402

from co_geoparquet.core.hilbert import xy_to_hilbert  # noqa: E402
from co_geoparquet.io.reader import GeoParquetReader  # noqa: E402
from co_geoparquet.lod import FeatureStats, Ladder, StrokeSelector  # noqa: E402


def baseline(src):
    """The current writer's answer: StrokeSelector over the reader's sidecar."""
    with GeoParquetReader(src) as r:
        sc = r.sidecar(selector="stroke")
    col = lambda n, t: np.asarray(sc.column(n).to_pylist(), dtype=t)  # noqa: E731
    stats = FeatureStats(npoints=col("npoints", np.int64),
                         renderable=col("renderable", bool),
                         length=col("lod_input", np.float64),
                         ends=np.column_stack([col(f"end_{k}", np.int64) for k in range(8)]))
    sel = StrokeSelector(ladder=Ladder())
    level = sel.levels(stats).astype(np.int64)
    level[~stats.renderable] = 255
    return {"level": level, "stroke": sel.strokes, "renderable": stats.renderable,
            "hilbert": xy_to_hilbert(col("cx", np.int64), col("cy", np.int64))}


def same_partition(a, b):
    """True when two labelings group the items identically (labels may differ)."""
    pairs = np.unique(np.stack([a, b], axis=1), axis=0)
    return len(pairs) == len(np.unique(a)) == len(np.unique(b))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("out", type=Path)
    ap.add_argument("--view-px", type=int, default=1024)
    ap.add_argument("--min-px", type=float, default=3.0)
    ap.add_argument("--max-gap-px", type=float, default=6.0)
    ap.add_argument("--class-order", default=None,
                    help="comma-separated road classes, coarsest first: rank strokes by "
                         "class, then length (breaks parity with the current writer)")
    ap.add_argument("--adaptive-ladder", action="store_true",
                    help="add x4 rungs until the data is covered, instead of four "
                         "budgets plus a remainder (breaks parity on large inputs)")
    ap.add_argument("--same-class-strokes", action="store_true",
                    help="chain only segments of the same class into a stroke")
    ap.add_argument("--stage", choices=["both", "python", "sql"], default="both",
                    help="python: run only the current writer's path and save it; "
                         "sql: run only the SQL path, checking against a saved baseline")
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)

    t = {}
    saved = a.out / "baseline.npz"
    if a.stage == "sql":
        base = dict(np.load(saved))
    else:
        base = d.timed("python: sidecar + StrokeSelector", lambda: baseline(a.src), t)
        if a.stage == "python":
            np.savez(saved, **base)
            print(json.dumps({k: round(v, 2) for k, v in t.items()}))
            return

    con = d.open_connection()
    d.timed("sql: features + hilbert", lambda: d.load_features(con, a.src), t)
    if a.adaptive_ladder:
        print("budgeted levels:", d.fit_ladder(con))
    rounds, iters = d.timed("sql: strokes", lambda: d.build_strokes(con, same_class=a.same_class_strokes), t)
    d.timed("sql: whole-stroke cut", lambda: d.whole_stroke_levels(
        con, class_order=a.class_order.split(",") if a.class_order else None), t)
    res, promoted = d.timed("sql: gestalt cut", lambda: d.gestalt_levels(
        con, view_px=a.view_px, min_px=a.min_px, max_gap_px=a.max_gap_px), t)

    got = con.sql("""
        SELECT f.fid, f.renderable, f.hilbert, st.sid, w.level AS whole, g.level AS gestalt
        FROM f JOIN stroke st USING (fid) JOIN lv_whole w USING (fid)
               JOIN lv_gest g USING (fid)
        ORDER BY f.fid
    """).fetchnumpy()

    rend = base["renderable"]
    checks = {
        "renderable identical": bool((got["renderable"] == rend).all()),
        "hilbert identical (renderable rows)":
            bool((got["hilbert"][rend] == base["hilbert"][rend]).all()),
        "strokes identical (as a partition)": same_partition(got["sid"], base["stroke"]),
        "whole-stroke levels identical": bool((got["whole"] == base["level"]).all()),
        "whole-stroke levels differing": int((got["whole"] != base["level"]).sum()),
    }

    reports = {name: d.level_report(con, table, res)
               for name, table in [("whole", "lv_whole"), ("gestalt", "lv_gest")]}

    out = {"src": str(a.src), "rows": int(len(rend)),
           "params": {"view_px": a.view_px, "min_px": a.min_px, "max_gap_px": a.max_gap_px},
           "matching_rounds": rounds, "component_iterations": iters,
           "promoted_by_gap_cap": promoted, "checks": checks,
           "seconds": {k: round(v, 2) for k, v in t.items()}, "levels": reports}
    (a.out / "report.json").write_text(json.dumps(out, indent=2))
    con.execute(f"""COPY (
        SELECT f.fid, f.hilbert, st.sid, w.level AS whole, g.level AS gestalt,
               f.x0, f.y0, f.x1, f.y1
        FROM f JOIN stroke st USING (fid) JOIN lv_whole w USING (fid)
               JOIN lv_gest g USING (fid)) TO '{a.out / "levels.parquet"}'""")

    print(json.dumps({k: out[k] for k in ("rows", "matching_rounds",
                                           "component_iterations", "promoted_by_gap_cap",
                                           "checks", "seconds")}, indent=2))
    for name, rows in reports.items():
        print(f"\n{name}:  L  rows      MB    strokes  drawn  max_gap_px")
        for r in rows:
            print(f"        {r['level']}  {r['rows']:>7} {r['bytes'] / 2**20:>7.2f} "
                  f"{r['strokes']:>8}  {r['drawn']:.3f}  {r['max_gap_px']:.1f}")


if __name__ == "__main__":
    t0 = time.perf_counter()
    main()
    print(f"\ntotal {time.perf_counter() - t0:.1f}s")
