"""Build `viewer/data/statewide.{parquet,gpqm}`, the large-manifest fixture.

    .venv/bin/python packages/layers/test/support/gen_statewide.py

`layout_A.test.ts` and `query.test.ts` used to read a manifest-layout-0.1 file from a path
on one machine, so they failed everywhere else. This replaces it with a committed 0.2
artifact carrying the same properties those tests need:

  * many row groups across several LOD layers, so `planView` has something real to plan;
  * points spread over a statewide extent, so the viewports those tests use select
    meaningfully different subsets;
  * `hilbert_start` values past 2^53, which is the 64-bit-precision claim the whole
    TypeScript port rests on -- a `number`-backed decode would lose them silently.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from shapely import Point, to_wkb

from co_geoparquet.pipeline import FeatureConfig, FeaturePipeline

DATA = Path(__file__).resolve().parents[4] / "viewer" / "data"


def main() -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(31)
    n = 400_000
    # California's bounding box, the extent `query.test.ts`'s viewports sit inside.
    lon = rng.uniform(-124.4, -114.1, n)
    lat = rng.uniform(32.5, 42.0, n)
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    table = pa.table({"geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                           pa.binary())})
    src = DATA / "statewide_src.parquet"
    pq.write_table(table.replace_schema_metadata({"geo": json.dumps(geo)}), src)

    out = DATA / "statewide.parquet"
    # Explicit targets rather than the derived ladder: a small fixture with a REAL ladder
    # is what `planView` needs to exercise level selection, and deriving one from 400k rows
    # would give a single rung.
    cfg = FeatureConfig(out_parquet=out, out_manifest=DATA / "statewide.gpqm",
                        row_group_size=2_000, streaming=False,
                        targets=(5_000, 20_000, 80_000, 320_000))
    FeaturePipeline(cfg).run(str(src))
    src.unlink()
    # Only the manifest is committed: both tests decode the `.gpqm` and never open the
    # Parquet, and a 4.9 MB file nothing reads has no business in the repo.
    out.unlink()

    from co_geoparquet.manifest.format import read_manifest
    m = read_manifest(str(DATA / "statewide.gpqm"))
    big = max(int(v) for layer in m.layers for v in layer.hilbert_start)
    print(f"wrote statewide: {len(m.layers)} layers, "
          f"{sum(l.rowGroupCount if hasattr(l, 'rowGroupCount') else len(l.row_count) for l in m.layers)}"
          f" row groups, max hilbert_start {big:,} ({'>' if big > 2**53 else '<='} 2^53)")


if __name__ == "__main__":
    main()
