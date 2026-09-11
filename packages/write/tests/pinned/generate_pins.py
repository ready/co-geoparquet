"""Regenerate tests/pinned/checksums.json.

The byte-level pin on build output. Run ONLY when a change is intended to
alter output bytes, and say so in the commit — a silent regeneration defeats
the point of the file.

    ../../.venv/bin/python tests/pinned/generate_pins.py
"""
import hashlib
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import shapely

import co_geoparquet

HERE = Path(__file__).parent


def _points_src(path, n=400):
    rng = np.random.default_rng(11)
    lon = rng.uniform(-122.0, -121.0, n)
    lat = rng.uniform(37.0, 38.0, n)
    geoms = shapely.points(np.stack([lon, lat], axis=1))
    _write(path, geoms, {"cls": pa.array(rng.integers(0, 4, n))})
    return path


def _polygons_src(path, n=300):
    rng = np.random.default_rng(12)
    cx = rng.uniform(-122.0, -121.0, n)
    cy = rng.uniform(37.0, 38.0, n)
    d = 0.001
    geoms = shapely.polygons(np.stack([
        np.stack([cx, cy], 1), np.stack([cx + d, cy], 1),
        np.stack([cx + d, cy + d], 1), np.stack([cx, cy + d], 1),
        np.stack([cx, cy], 1)], axis=1))
    _write(path, geoms, {"cls": pa.array(rng.integers(0, 4, n))})
    return path


def _write(path, geoms, extra):
    wkb = pa.array(shapely.to_wkb(geoms), type=pa.binary())
    table = pa.table({"geometry": wkb, **extra})
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "geometry_types": []}}}
    table = table.replace_schema_metadata({b"geo": json.dumps(geo).encode()})
    pq.write_table(table, path)


#: One point input and one polygon input - the two row grains, which route to
#: FeaturePipeline and VertexPipeline respectively.
PINS = {
    "points": (_points_src, dict(row_group_size=100)),
    "polygons": (_polygons_src, dict(row_group_size=100, level_bytes=320,
                                     level_ratio=4)),
}


def _sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def build_all(work: Path):
    out = {}
    for name, (make_src, kw) in PINS.items():
        src = make_src(work / f"{name}_src.parquet")
        parquet = work / f"{name}.parquet"
        manifest = work / f"{name}.gpqm"
        co_geoparquet.build(src, parquet, manifest, **kw)
        out[name] = {"parquet": _sha(parquet), "gpqm": _sha(manifest)}
    return out


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        sums = build_all(Path(tmp))
    (HERE / "checksums.json").write_text(json.dumps(sums, indent=2, sort_keys=True) + "\n")
    print(json.dumps(sums, indent=2, sort_keys=True))
