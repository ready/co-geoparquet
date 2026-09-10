"""Rebuild the PLAIN-GeoParquet fixtures `test/plain-mode.test.ts` reads.

    .venv/bin/python packages/layers/test/support/gen_plain.py

"Plain" means what a user who was simply handed a `.parquet` link actually has: GeoParquet
with no companion `.gpqm` beside it. So these are deliberately files with NO manifest --
which is why they cannot be produced by `co-geoparquet build`, and why the two renderable ones are
copies of artifacts whose `.gpqm` is left behind:

  * `plain_demo.parquet` -- a copy of `lines.parquet` (GeoArrow LineString, 10 row groups,
    3,000 rows). Small, and depth 1.
  * `plain_big.parquet`  -- a copy of `points_big.parquet` (GeoArrow Point, 101 row groups,
    2,000,000 rows, 19 MB). Depth 0, and big enough for the "one range per row group, and
    the file read exactly once" measurement to mean something.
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
COPIES = {"plain_demo.parquet": "lines.parquet", "plain_big.parquet": "points_big.parquet"}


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
    write_wkb()
    print(f"wrote {DATA / 'plain_wkb.parquet'}")
    write_nogeo()
    print(f"wrote {DATA / 'plain_nogeo.parquet'}")


if __name__ == "__main__":
    main()
