"""Rebuild `viewer/data/attrs.{parquet,gpqm}`, the fixture `attribute-offsets.test.ts` reads.

    .venv/bin/python packages/layers/test/support/gen_attrs.py

A small polygon artifact carrying two flat passthrough columns, built with attribute offsets
on (the default), so its manifest addresses `class` and `height` and a reader can fetch
either without the Parquet footer. Small on purpose: what the test needs is several row
groups and two addressed columns, not volume.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from shapely import Polygon, to_wkb

from co_geoparquet.pipeline import GeometryConfig, GeometryPipeline

DATA = Path(__file__).resolve().parents[4] / "viewer" / "data"


def main() -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(11)
    n = 600
    polys, klass, height = [], [], []
    for i in range(n):
        cx = float(rng.uniform(-118.30, -118.20))
        cy = float(rng.uniform(34.00, 34.10))
        d = 2e-3
        polys.append(to_wkb(Polygon([(cx, cy), (cx + d, cy), (cx + d, cy + d), (cx, cy)])))
        klass.append("residential" if i % 3 else "commercial")
        height.append(float(i % 40))

    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    table = pa.table({"geometry": pa.array(polys, pa.binary()),
                      "class": pa.array(klass), "height": pa.array(height)})
    src = DATA / "attrs_src.parquet"
    pq.write_table(table.replace_schema_metadata({"geo": json.dumps(geo)}), src)

    out = DATA / "attrs.parquet"
    cfg = GeometryConfig(out_parquet=out, out_manifest=DATA / "attrs.gpqm", row_group_size=100)
    GeometryPipeline(cfg).run(str(src))
    src.unlink()
    print(f"wrote {out} and {DATA / 'attrs.gpqm'}")


if __name__ == "__main__":
    main()
