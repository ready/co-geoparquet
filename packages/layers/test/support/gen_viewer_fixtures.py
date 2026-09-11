"""Rebuild `viewer/data/{lines,polygons}.{parquet,gpqm}`, read by the layers test suite.

    .venv/bin/python packages/layers/test/support/gen_viewer_fixtures.py

These two were the last manifest-layout-0.1 artifacts in the repo. 0.1 is no longer written
or read, so they are rebuilt here with the current writer: a GeoArrow LineString artifact
and a GeoArrow Polygon one, both carrying the opt-in `lod_level` column the tests expect,
with enough row groups for the footer-free byte-identity tests to have something to compare.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from shapely import LineString, Polygon, to_wkb

from co_geoparquet.pipeline import VertexConfig, VertexPipeline

DATA = Path(__file__).resolve().parents[4] / "viewer" / "data"
GEO = {"version": "1.1.0", "primary_column": "geometry",
       "columns": {"geometry": {"encoding": "WKB", "crs": None}}}


def _source(path: Path, wkb: list[bytes]) -> Path:
    table = pa.table({"geometry": pa.array(wkb, pa.binary())})
    pq.write_table(table.replace_schema_metadata({"geo": json.dumps(GEO)}), path)
    return path


def _lines(n: int = 3000) -> list[bytes]:
    rng = np.random.default_rng(17)
    out = []
    for _ in range(n):
        cx, cy = rng.uniform(-118.35, -118.15), rng.uniform(33.98, 34.12)
        k = int(rng.integers(2, 9))
        xs = cx + np.cumsum(rng.normal(0, 4e-4, k))
        ys = cy + np.cumsum(rng.normal(0, 4e-4, k))
        out.append(to_wkb(LineString(np.column_stack([xs, ys]))))
    return out


def _polygons(n: int = 4000) -> list[bytes]:
    rng = np.random.default_rng(19)
    out = []
    for _ in range(n):
        cx, cy = rng.uniform(-118.35, -118.15), rng.uniform(33.98, 34.12)
        s = float(10 ** rng.uniform(-4, -2.4))
        out.append(to_wkb(Polygon([(cx, cy), (cx, cy + s), (cx + s, cy + s),
                                   (cx + s, cy), (cx, cy)])))
    return out


def main() -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    for name, wkb, rgs in (("lines", _lines(), 300), ("polygons", _polygons(), 400)):
        src = _source(DATA / f"{name}_src.parquet", wkb)
        out = DATA / f"{name}.parquet"
        # `lod_column=True`: the tests read the column off these two, and it is opt-in.
        # `streaming=False`: the in-memory builder, so the fixture is reproducible without
        # a DuckDB spill directory.
        cfg = VertexConfig(out_parquet=out, out_manifest=DATA / f"{name}.gpqm",
                           row_group_size=rgs, lod_column=True, streaming=False)
        VertexPipeline(cfg).run(str(src))
        src.unlink()
        f = pq.ParquetFile(out)
        print(f"wrote {out.name}: {f.metadata.num_rows} rows, "
              f"{f.metadata.num_row_groups} row groups")


if __name__ == "__main__":
    main()
