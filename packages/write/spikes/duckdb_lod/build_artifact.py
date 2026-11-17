"""Build a real co-geoparquet artifact whose levels come from the SQL spike.

    .venv/bin/python spikes/duckdb_lod/build_artifact.py SRC.parquet OUT.parquet \
        [--class-order motorway,trunk,...] [--same-class-strokes] [--adaptive-ladder]

Levels and Hilbert keys come from duckdb_lod (whole strokes, cut at the byte ladder);
everything after that - the spilling sort, byte-bounded row groups, GeoArrow encoding,
the manifest - is the shipped `FeatureBuilder`, handed the SQL lookup table in place of
`assign_levels`' answer. So the artifact differs from a stock build only in its levels.

Spike shortcuts: `oversize_span` is not applied, and there is no stroke-code column, so
no `--vertex-err`.
"""
import argparse
import sys
import time
from pathlib import Path

import pyarrow as pa

sys.path.insert(0, str(Path(__file__).parent))
import duckdb_lod as d  # noqa: E402

from co_geoparquet.build import feature_builder  # noqa: E402
from co_geoparquet.build.feature_builder import FeatureBuilder  # noqa: E402


def sql_lut(src, class_order, same_class, adaptive):
    con = d.open_connection()
    t = time.perf_counter()
    d.load_features(con, src)
    if adaptive:
        print("budgeted levels:", d.fit_ladder(con), flush=True)
    d.build_strokes(con, same_class=same_class)
    d.whole_stroke_levels(con, class_order=class_order)
    lut = con.sql("""
        SELECT f.fid AS feature_index, w.level::UTINYINT AS lod_level,
               CASE WHEN f.renderable THEN f.hilbert ELSE -1 END AS hilbert
        FROM f JOIN lv_whole w USING (fid) ORDER BY f.fid
    """).to_arrow_table()
    print(f"sql levels: {time.perf_counter() - t:.1f}s", flush=True)
    con.close()
    return lut.cast(pa.schema([("feature_index", pa.int64()), ("lod_level", pa.uint8()),
                               ("hilbert", pa.int64())]))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("out", type=Path)
    ap.add_argument("--class-order", default=None)
    ap.add_argument("--same-class-strokes", action="store_true")
    ap.add_argument("--adaptive-ladder", action="store_true")
    ap.add_argument("--attribute-offsets", default="class,subclass")
    a = ap.parse_args()

    lut = sql_lut(a.src, a.class_order.split(",") if a.class_order else None,
                  a.same_class_strokes, a.adaptive_ladder)
    # The builder asks `assign_levels` for its lookup table; answer with ours.
    feature_builder.assign_levels = lambda **_: lut

    t = time.perf_counter()
    builder = FeatureBuilder(a.out, a.out.with_suffix(".gpqm"), selector="stroke",
                             sort_memory_limit="16GB",
                             attribute_offsets=a.attribute_offsets.split(","))
    stats = builder.build(a.src)
    print(f"write: {time.perf_counter() - t:.1f}s", flush=True)
    print(stats)


if __name__ == "__main__":
    main()
