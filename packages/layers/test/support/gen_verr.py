"""Build the small artifacts `test/vertex-err.test.ts` reads, into `viewer/data/`.

    .venv/bin/python packages/layers/test/support/gen_verr.py     # from the repo root

Four fixtures, all 300 features, row groups of 64, three feature levels:

    polygons_verr       12-gons, `--vertex-err`
    polygons_noverr     the same 12-gons WITHOUT the column, so a reader can be asked for
                        one that is not there and get a footer-free no-op (manifest layout
                        0.2, which the shipped `viewer/data/polygons.gpqm` is not)
    polygons_verr_lod   the same 12-gons with BOTH optional columns, which pins the
                        adjacency the reader relies on: `vertex_err` stays IMMEDIATELY
                        before `geometry` even with a `lod_level` chunk in the row group
    lines_verr          24-vertex LineStrings, `--vertex-err`

Mirrors `conformance/generate.py`'s own sources (same construction, fixed seeds) so the
output is reproducible, but with 12-vertex rings and 24-vertex lines rather than that
file's 5-vertex quads: Douglas-Peucker needs interior vertices to rank, and a reader test
that thins geometry needs something that can actually be thinned.

`viewer/data/*.parquet` and `*.gpqm` are gitignored (apart from `tx.*`), so these are NOT
in the repo -- the tests that need them SKIP with a message naming this script when they
are absent, rather than failing on a fresh clone. Run it once and they run.
"""
import json, sys
from pathlib import Path
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / "packages/write/src"))
import co_geoparquet

GEO_META = {
    "version": "1.1.0",
    "primary_column": "geometry",
    "columns": {"geometry": {"encoding": "WKB", "geometry_types": []}},
}

def write_geoparquet(path, wkb):
    table = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    table = table.replace_schema_metadata({"geo": json.dumps(GEO_META)})
    pq.write_table(table, path)
    return path

def polygons_source(path):
    from shapely import Polygon, to_wkb
    rng = np.random.default_rng(20250903)
    wkb = []
    for _ in range(300):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.0)
        # A 12-vertex ring rather than a quad: DP needs interior vertices to rank, and a
        # reader test that thins geometry needs something that can actually be thinned.
        pts = [(cx + s * np.cos(t), cy + s * np.sin(t))
               for t in np.linspace(0, 2 * np.pi, 12, endpoint=False)]
        wkb.append(to_wkb(Polygon(pts + [pts[0]])))
    return write_geoparquet(path, wkb)

def lines_source(path):
    from shapely import LineString, to_wkb
    rng = np.random.default_rng(20250904)
    wkb = []
    for _ in range(300):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        n = 24
        xs = cx + np.linspace(0, 0.01, n)
        ys = cy + rng.normal(0, 0.0002, n).cumsum()
        wkb.append(to_wkb(LineString(list(zip(xs, ys)))))
    return write_geoparquet(path, wkb)

# The WKB inputs are scratch -- only the built artifacts are kept.
work = Path(__import__("tempfile").mkdtemp(prefix="co-geoparquet-gen-verr-"))
data = ROOT / "viewer/data"
data.mkdir(parents=True, exist_ok=True)

# `polygons_noverr` is the SAME 300 polygons built without the column: a manifest layout
# 0.2 artifact that a reader can ask for vertex_err on and get a footer-free no-op, which
# `viewer/data/polygons.gpqm` (still 0.1) cannot test.
# `polygons_verr_lod` carries BOTH optional columns, which is what pins the adjacency the
# reader relies on: `vertex_err` must stay IMMEDIATELY before `geometry` even with a
# `lod_level` chunk also in the row group.
for name, source, verr, lod in (("polygons_verr", polygons_source, True, False),
                                ("polygons_noverr", polygons_source, False, False),
                                ("polygons_verr_lod", polygons_source, True, True),
                                ("lines_verr", lines_source, True, False)):
    src = source(work / f"{name}_src.parquet")
    out = co_geoparquet.build(src, data / f"{name}.parquet", row_group_size=64,
                     n_feature_levels=3, level_bytes=4096, vertex_err=verr,
                     lod_column=lod)
    print(name, out)
