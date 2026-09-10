# Creating artifacts

`co-geoparquet build` takes a GeoParquet file and writes a Hilbert-ordered, LOD-partitioned
GeoParquet file plus its `.gpqm` manifest.

```sh
.venv/bin/co-geoparquet build INPUT.parquet OUTPUT.parquet [--manifest PATH] [options]
```

```python
import co_geoparquet
co_geoparquet.build("cities.parquet", "cities.co-geoparquet.parquet")   # -> .parquet + .co-geoparquet.gpqm
co_geoparquet.build("buildings.parquet", "out.parquet", streaming=True, row_group_size=5000)
```

`co_geoparquet.build(src, out_parquet, out_manifest=None, **options)` returns a `BuildResult`
(`rows`, `features`, `levels`, `parquet_bytes`, `manifest_bytes`, `seconds`). The manifest
path defaults to the output path with its suffix replaced by `.gpqm`. **Every keyword is
also a CLI flag**, and the tables below list both.

## Input requirements

The input must already be **GeoParquet in lon/lat degrees** (OGC:CRS84 / EPSG:4326), with
its geometry in either WKB or a GeoArrow encoding. `co-geoparquet` reads the file's `geo` metadata
and rejects a declared CRS it cannot use:

```
co-geoparquet: error: input CRS {'id': {'authority': 'EPSG', 'code': 3857}} is not supported:
co-geoparquet assumes lon/lat degrees (OGC:CRS84 / EPSG:4326). Reproject before building,
e.g. in DuckDB: ST_Transform(geom, 'EPSG:3857', 'EPSG:4326').
```

Converting from another format is the caller's job. From DuckDB, with the `spatial`
extension loaded:

```sql
-- from lon/lat columns to a GeoParquet file co-geoparquet can read:
COPY (SELECT * EXCLUDE (lon, lat), ST_Point(lon, lat) AS geometry FROM 'cities.csv')
  TO 'cities.parquet' (FORMAT parquet);

-- reprojecting an existing GeoParquet file to lon/lat:
COPY (SELECT * REPLACE (ST_Transform(geometry, 'EPSG:3857', 'EPSG:4326') AS geometry)
      FROM 'cities_3857.parquet')
  TO 'cities.parquet' (FORMAT parquet);
```

Drop the source `lon`/`lat` columns as the first snippet does — the streaming build path
uses those two names internally and a passthrough column of the same name collides with
it.

## Options

### Common

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--encoding {geoarrow,wkb}` | `encoding=` | `geoarrow` | Geometry encoding written to the output |
| `--streaming` | `streaming=True` | off | Build through disk/DuckDB instead of RAM — see [Streaming builds](/guide/streaming) |
| `--row-group-size N` | `row_group_size=` | `10000` | Rows per Parquet row group within one LOD level |
| `--lod-column` | `lod_column=True` | off | Also write the per-row `lod_level` column |
| `--threads N` / `--memory-limit SIZE` | `threads=` / `memory_limit=` | `10` / `24GB` | DuckDB tuning |

### Points

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--targets N,N,...` | `targets=` | built-in ladder | Cumulative row-count budget per LOD level |
| `--alpha F` | `alpha=` | `0.6` | Density/rank blend for LOD assignment, 0..1 |
| `--batch-rows N` / `--spill-dir DIR` | `batch_rows=` / `spill_dir=` | `200000` / system temp | `--streaming` only |

The default ladder is `[125000, 500000, 2000000, 8000000]`, with everything left over
landing in one remainder level.

### Lines and polygons

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--selector {area,class}` | `selector=` | `area` | Whether LOD is chosen by feature extent or by a class column |
| `--class-order A,B,C` | `class_order=` | — | Class names coarsest first; required with `--selector=class` |
| `--level-bytes N` | `level_bytes=` | `2097152` | Cumulative geometry-byte budget for LOD level 0 — the first paint every reader fetches. `0`/`none` selects the older count-based ladder |
| `--level-ratio N` | `level_ratio=` | `4` | Factor between consecutive levels' byte budgets |
| `--feature-levels N` | `n_feature_levels=` | `4` | Budgeted LOD levels before the remainder level |
| `--target-bytes N` | `target_bytes=` | `262144` | Byte budget that closes a row group (a different budget from `--level-bytes`) |
| `--vertex-err` | `vertex_err=True` | off | Also write the per-vertex `vertex_err` column — see [Vertex importance](/BLG_TREE) |
| `--batch-size N` | `batch_size=` | `100000` | `--streaming` only |

`--level-bytes` is the knob that bounds first paint: level 0 holds features up to that much
accumulated raw geometry, so it comes out at 1.6–1.9 MB on every geometry artifact
published from this repo regardless of how big the input was. `--target-bytes` is
downstream of it and closes individual row groups.

`--vertex-err` is ignored with a warning on a point input — a point has no chord to deviate
from, so there is no vertex error to record.

## What gets written

Two files.

### The Parquet

Valid **GeoParquet 1.1** — a `geometry` column plus `geo` file metadata — readable by any
GeoParquet reader. With `--encoding geoarrow` (the default) it declares a native
GeoParquet 1.1 encoding (`"encoding": "point"` for points, the matching nested GeoArrow
encoding for lines and polygons); with `--encoding wkb` the column is WKB, which is the
safer choice for readers that predate GeoParquet 1.1. One row per feature in both cases.

Your own columns are carried through unchanged, and **co-geoparquet adds no column of its own**: the
LOD level a row was assigned lives in the manifest, since its layer index *is* the level
and a row group never straddles one. Pass `--lod-column` if you want it written anyway,
for LOD filtering in a plain GeoParquet reader:

```sql
SELECT * FROM 'cities.co-geoparquet.parquet' WHERE lod_level <= 1
```

It costs ~0.16% of a point artifact's bytes (47,483,050 B without it, 47,558,256 B with,
on a 5M-point artifact) and changes nothing else — same rows, same order, same row groups,
same manifest but for the offsets the extra column chunk shifts, plus a `lod_column: true`
header key recording that it is there.

`--vertex-err` is the other opt-in column, for lines and polygons: one `list<uint8>` per
row holding each vertex's Douglas–Peucker importance, written immediately before `geometry`
so one range still fetches both. Off by default — ~1.2 B/vertex compressed, +10.4% on a
100k LA-buildings artifact. [Vertex importance (BLG-tree)](/BLG_TREE) explains the
structure; [FORMAT](/FORMAT#vertex-err-per-vertex-douglas–peucker-importance) specifies the
encoding.

::: tip One intermediate file, on the point path
A point build stages `<OUTPUT>.parquet.ingested.parquet` — the quantized-and-indexed table
the builder reads back — and removes it once the build succeeds, so a successful run leaves
the two files above and nothing else. A **failed** build keeps it deliberately: it is what
the failing call read, so it can be handed straight back to the builder to reproduce the
failure without re-quantizing. Safe to delete.
:::

### The manifest

`<output>.gpqm`: a gzipped sidecar, **5.6 KB to 139.7 KB** for the artifacts here. Read it
with `co-geoparquet inspect`:

```sh
.venv/bin/co-geoparquet inspect out.gpqm [--rows N]
```

which prints the header keys and, per LOD layer, each row group's Hilbert start, row
range, geometry byte span and value count (`--rows` row groups per layer, 8 by default):

```
layers        4
row groups    33
total rows    2,000
encoding      geoarrow

header:
  kind               geometry
  version            0.2
  level_bytes        65536
  bbox               [-118.504, 33.696, -117.516, 34.484]
  geometry_types     ['Polygon']
  fields             ['row_start', 'row_count', 'byte_offset_geom', 'byte_length_geom',
                      'num_values', 'max_extent']

-- layer L0: 2 row groups, 125 rows (rows 0..125, geoarrow, num_values/dilated-extent)
   rg     0  hilbert_start 916,136,530,772,062,103  row_start   0  rows  63  geom 278+5,283
   rg     1  hilbert_start 916,822,905,927,678,701  row_start  63  rows  62  geom 5,794+5,960
   end        hilbert_start 916,828,511,464,951,897  <- sentinel
```

## Next

- [Streaming builds](/guide/streaming) — when `--streaming` is the only path that finishes.
- [Cloud storage](/guide/cloud-storage) — Range, CORS, and ETag pinning.
- [Format specification](/FORMAT) — what the writer is held to.
