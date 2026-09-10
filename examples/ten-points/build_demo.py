#!/usr/bin/env python
"""Build a 10-point co-geoparquet artifact and print exactly what landed on disk.

Ten points is small enough to read every row, and enough to show the three things
that matter: the pyramid layout, the manifest that indexes it, and the fact that
LOD levels are cumulative and disjoint rather than coarser copies of each other.

Targets are [2, 5, 10] instead of the production LAYER_TARGETS so ten points
actually spread across three levels; row_group_size=3 so a level has more than
one row group to choose between.

    python examples/ten-points/build_demo.py [outdir]
"""
import json
import sys
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

import co_geoparquet
from co_geoparquet.core.hilbert import xy_to_hilbert
from co_geoparquet.core.quantize import lonlat_to_xy
from co_geoparquet.manifest.format import read_manifest

# Six around downtown LA, four around SF, deliberately NOT in Hilbert order.
PTS = [
    ("LA-a", -118.240, 34.050), ("LA-b", -118.238, 34.052),
    ("LA-c", -118.242, 34.048), ("LA-d", -118.235, 34.055),
    ("LA-e", -118.245, 34.045), ("LA-f", -118.250, 34.040),
    ("SF-a", -122.420, 37.770), ("SF-b", -122.418, 37.772),
    ("SF-c", -122.422, 37.768), ("SF-d", -122.415, 37.775),
]
TARGETS = [2, 5, 10]
ROW_GROUP_SIZE = 3


def write_source(path):
    from shapely import Point, to_wkb
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({
        "geometry": pa.array([to_wkb(Point(lo, la)) for _, lo, la in PTS], pa.binary()),
        "name": pa.array([n for n, _, _ in PTS], pa.string()),
    })
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), path)


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/co-geoparquet-ten-points")
    out.mkdir(parents=True, exist_ok=True)
    src, parquet, manifest = out / "src.parquet", out / "out.parquet", out / "out.gpqm"

    write_source(src)
    # `lod_column=True`: this demo PRINTS each row's LOD level next to its Hilbert index,
    # so it needs the level in the file. It is opt-in (a normal build leaves it out -- the
    # manifest's layer index is the level, and no reader reads the column; see
    # docs/FORMAT.md "Output encoding").
    r = co_geoparquet.build(str(src), str(parquet), str(manifest),
                   targets=TARGETS, row_group_size=ROW_GROUP_SIZE, lod_column=True)
    print(f"built {r.rows} rows, {r.levels} levels, "
          f"{r.parquet_bytes} parquet bytes, {r.manifest_bytes} manifest bytes\n")

    t = pq.read_table(parquet)
    name = t.column("name").to_pylist()
    lvl = t.column("lod_level").to_numpy()
    g = t.column("geometry").combine_chunks()
    x, y = lonlat_to_xy(np.asarray(g.field("x")), np.asarray(g.field("y")))
    h = xy_to_hilbert(x, y)

    md = pq.ParquetFile(parquet).metadata
    rg_of, pos = np.empty(md.num_rows, dtype=int), 0
    for i in range(md.num_row_groups):
        n = md.row_group(i).num_rows
        rg_of[pos:pos + n] = i
        pos += n

    print("=== FILE ORDER (top to bottom, as stored) ===")
    print(f"{'row':>4}{'rg':>4}{'lod':>5}  {'name':<6}{'hilbert':>21}  note")
    prev = None
    for i in range(len(name)):
        note = f"<-- level {lvl[i]} block starts" if prev is None or lvl[i] != prev else ""
        prev = lvl[i]
        print(f"{i:>4}{rg_of[i]:>4}{lvl[i]:>5}  {name[i]:<6}{h[i]:>21}  {note}")

    per = {int(L): int((lvl == L).sum()) for L in sorted(set(lvl.tolist()))}
    cum = {int(L): int((lvl <= L).sum()) for L in sorted(set(lvl.tolist()))}
    print(f"\n  per-level counts : {per}")
    print(f"  cumulative       : {cum}   <- matches targets {TARGETS}")
    print(f"  hilbert ascends WITHIN each level : "
          f"{all(bool(np.all(np.diff(h[lvl == L]) >= 0)) for L in set(lvl.tolist()))}")
    print(f"  hilbert ascends across WHOLE file : {bool(np.all(np.diff(h) >= 0))}"
          f"   <- False: LOD is the major sort key")

    m = read_manifest(manifest)
    print(f"\n=== MANIFEST: one layer per LOD level ===")
    print(f"  levels={len(m.layers)} order={m.header['order']} "
          f"targets={m.header.get('targets')} encoding={m.header.get('encoding')}")
    for L, layer in enumerate(m.layers):
        print(f"\n  layer {L}: {len(layer.row_count)} row group(s)")
        print(f"    {'rg':>4}{'row_start':>11}{'row_count':>11}{'hilbert_start':>21}")
        for i in range(len(layer.row_count)):
            print(f"    {i:>4}{int(layer.row_start[i]):>11}"
                  f"{int(layer.row_count[i]):>11}{int(layer.hilbert_start[i]):>21}")
        print(f"    {'':>4}{'':>11}{'':>11}{int(layer.hilbert_start[-1]):>21}  <- end sentinel")

    print(f"\nartifacts in {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
