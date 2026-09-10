"""Rebuild the PLAIN-GeoParquet fixtures `test/plain-mode.test.ts` reads.

    .venv/bin/python packages/layers/test/support/gen_plain.py

"Plain" means what a user who was simply handed a `.parquet` link actually has: GeoParquet
with no companion `.gpqm` beside it. So these are deliberately files with NO manifest --
which is why they cannot be produced by `co-geoparquet build`, and why the two renderable ones are
copies of artifacts whose `.gpqm` is left behind:

  * `plain_demo.parquet` -- a copy of `lines.parquet` (GeoArrow LineString, 10 row groups,
    3,000 rows). Small, and depth 1.
  * `plain_big.parquet`  -- synthesized here: GeoArrow Point, depth 0, 101 row groups of
    400 rows. "Big" means MANY ROW GROUPS, which is what the "one range per row group, and
    the file read exactly once" assertion needs -- a read that ignored the per-row-group
    selection would fetch the file 101 times over. The rows per group are kept small so the
    fixture can be committed; nothing in the test depends on how many there are.
  * `plain_wkb.parquet`  -- one WKB point. The DEFAULT GeoParquet encoding, and therefore
    the common case for a file nobody built for this reader; these layers have no WKB
    support anywhere in their stack, so it must fail loudly before the file is downloaded.
  * `plain_nogeo.parquet` -- an ordinary table with no `geo` key at all: not GeoParquet in
    any sense, and a distinct failure from "GeoParquet this reader cannot draw".

`viewer/data/*.parquet` is gitignored, so these are scratch files -- delete them freely and
run this again.
"""

from __future__ import annotations

import json
import shutil
import struct
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

DATA = Path(__file__).resolve().parents[4] / "viewer" / "data"

# The two copies. Their sources are themselves gitignored scratch artifacts (built by the
# viewer's own dataset generator), so this reports rather than fails when one is absent.
COPIES = {"plain_demo.parquet": "lines.parquet"}


def _geo(encoding: str, types: list[str], bbox: list[float]) -> dict[str, bytes]:
    return {
        b"geo": json.dumps({
            "version": "1.1.0",
            "primary_column": "geometry",
            "columns": {"geometry": {"encoding": encoding, "geometry_types": types, "bbox": bbox}},
        }).encode()
    }


def write_wkb() -> None:
    # WKB point (1, little-endian) at (0.5, 0.5) -- one row is enough: the read must never
    # get as far as the row group.
    wkb = struct.pack("<BIdd", 1, 1, 0.5, 0.5)
    table = pa.table({"geometry": pa.array([wkb], type=pa.binary())})
    table = table.replace_schema_metadata(_geo("wkb", ["Point"], [0, 0, 1, 1]))
    pq.write_table(table, DATA / "plain_wkb.parquet")


#: 101 row groups is the point of this fixture (see the module docstring); 400 rows each
#: keeps it committable. Both numbers are asserted in `plain-mode.test.ts`.
BIG_ROW_GROUPS = 101
BIG_ROWS_PER_GROUP = 400


def write_big() -> None:
    """A GeoArrow Point file with many small row groups, and no companion manifest."""
    import numpy as np

    n = BIG_ROW_GROUPS * BIG_ROWS_PER_GROUP
    rng = np.random.default_rng(7)
    # An arbitrary but fixed extent; the bbox below is derived from the points, so the two
    # can never disagree.
    lon = rng.uniform(-118.35, -118.15, n)
    lat = rng.uniform(33.97, 34.13, n)
    geometry = pa.StructArray.from_arrays(
        [pa.array(lon, pa.float64()), pa.array(lat, pa.float64())], names=["x", "y"])
    table = pa.table({
        "category": pa.array(rng.integers(0, 8, n), pa.int32()),
        "lod_level": pa.array(np.zeros(n, dtype="uint8"), pa.uint8()),
        "geometry": geometry,
    })
    bbox = [float(lon.min()), float(lat.min()), float(lon.max()), float(lat.max())]
    table = table.replace_schema_metadata(_geo("point", ["Point"], bbox))
    pq.write_table(table, DATA / "plain_big.parquet", row_group_size=BIG_ROWS_PER_GROUP)


def write_nogeo() -> None:
    pq.write_table(pa.table({"a": pa.array([1, 2, 3], type=pa.int64())}), DATA / "plain_nogeo.parquet")


def main() -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    for target, source in COPIES.items():
        src = DATA / source
        if not src.exists():
            print(f"skip {target}: {src} is not there (build the viewer's datasets first)")
            continue
        shutil.copyfile(src, DATA / target)
        print(f"wrote {DATA / target} (copy of {source})")
    write_big()
    print(f"wrote {DATA / 'plain_big.parquet'} "
          f"({BIG_ROW_GROUPS} row groups x {BIG_ROWS_PER_GROUP} rows)")
    write_wkb()
    print(f"wrote {DATA / 'plain_wkb.parquet'}")
    write_nogeo()
    print(f"wrote {DATA / 'plain_nogeo.parquet'}")


if __name__ == "__main__":
    main()
