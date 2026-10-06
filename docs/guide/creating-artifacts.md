# Creating artifacts

`co-geoparquet build` takes a GeoParquet file and writes a Hilbert-ordered, LOD-partitioned
GeoParquet file plus its `.gpqm` manifest.

```sh
.venv/bin/co-geoparquet build INPUT.parquet OUTPUT.parquet [--manifest PATH] [options]
```

```python
import co_geoparquet
co_geoparquet.build("cities.parquet", "cities.co-geoparquet.parquet")   # -> .parquet + .co-geoparquet.gpqm
co_geoparquet.build("buildings.parquet", "out.parquet", row_group_size=5000)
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

Passthrough columns called `lon`, `lat`, `x` or `y` are fine to keep. The build carries its
own coordinates under reserved `__cogp_`-prefixed names, so they cannot collide with
anything your input calls its columns.

## Options

### Common

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--encoding {geoarrow,wkb}` | `encoding=` | `geoarrow` | Geometry encoding written to the output |
| `--row-group-size N` | `row_group_size=` | `10000` | Rows per Parquet row group within one LOD level |
| `--lod-column` | `lod_column=True` | off | Also write the per-row `lod_level` column |
| `--attribute-offsets A,B\|none` | `attribute_offsets=` | every eligible column | Which passthrough columns the manifest addresses, so a reader can fetch them without the Parquet footer. See below |
| `--threads N` / `--memory-limit SIZE` | `threads=` / `memory_limit=` | `10` / `24GB` | DuckDB tuning |

### Points

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--targets N,N,...` | `targets=` | derived from the row count | Cumulative row-count budget per LOD level |
| `--alpha F` | `alpha=` | `0.6` | Density/rank blend for LOD assignment, 0..1 |
| `--batch-rows N` / `--spill-dir DIR` | `batch_rows=` / `spill_dir=` | `200000` / system temp | Rows per read batch / where the sort spills to disk |

The ladder is derived from the input's row count rather than fixed, by
`co_geoparquet.lod.Ladder().point_targets(n_features)`. For a 10M-point input it comes out as
`[131072, 524288, 2097152, 8388608]`, with everything left over landing in one remainder
level. Those numbers are not arbitrary, and they are not tuned to any particular dataset.
They follow from two choices:

- **How many features you are willing to draw at once.** 131,072 is the first rung, because
  at the coarsest view the whole of level 0 is on screen. It is the same level-0 budget the
  geometry pipeline cuts by, converted to a count: `level_bytes / 16`, a point being two
  float64. This is a rendering limit, not a property of your data.
- **How fast detail grows per level.** ×4 per rung (`--level-ratio`), because one zoom step
  doubles linear scale and so quadruples area.

The level count then follows rather than being chosen: enough rungs for the top one to
reach the dataset. An input at or below the first rung gets `[]` — one level holds
everything, and a ladder over a file that fits on screen whole is four levels of ceremony.
Pass `--targets` when your rendering budget differs from 131,072; the shape of the ladder
should not otherwise need changing.

### Lines and polygons

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--selector {area,class,length,coverage,stroke}` | `selector=` | `area` | Which feature is more important: the bigger one (`area`), the one in a more important class (`class`), the line that draws the most length (`length`), the best line in each part of the map (`coverage`), or the longest continuous road (`stroke`). See below |
| `--class-order A,B,C` | `class_order=` | — | Class names coarsest first; required with `--selector=class` |
| `--level-bytes N` | `level_bytes=` | `2097152` | How many bytes of geometry level 0 may hold, so how big the first paint is. See below |
| `--level-ratio N` | `level_ratio=` | `4` | How much bigger each level's budget is than the one before it |
| `--feature-levels N` | `n_feature_levels=` | `4` | How many budgeted levels there are before the remainder level |
| `--target-bytes N` | `target_bytes=` | `262144` | How big one row group may get. Nothing to do with `--level-bytes` |
| `--vertex-err` | `vertex_err=True` | off | Also write the per-vertex `vertex_err` column — see [Vertex importance](/BLG_TREE) |
| `--batch-size N` | `batch_size=` | `100000` | Rows per read batch |

#### How a feature ends up on a level

Every feature is **ranked**, then the ranking is **cut** into levels. The two flags do those
two jobs.

`--selector` decides the ranking.

- **`area`** ranks by the area of the feature, largest first. It suits discrete shapes that
  differ in size, such as buildings or parcels: at a coarse zoom you want the big ones.
- **`class`** ranks by a `class` column, in the order you give with `--class-order`, then by
  length within a class. It suits a network, where importance is a category rather than a
  size: motorways before residential streets, whatever their length.
- **`length`** ranks lines by the length they draw per byte of geometry: length divided by
  vertex count under `--level-bytes`, plain length under the count ladder. It needs no class
  column. Length per vertex rather than length, because the longest lines are also the most
  vertex-heavy, and a byte budget charges vertices.
- **`coverage`** gives every cell of a grid over the data its best line (by the same measure
  as `length`) before any cell gets a second, using the point pipeline's sublinear per-cell
  quota. Level 0 then looks like the whole network rather than like its longest roads.
- **`stroke`** chains segments that continue each other straight through their junctions
  into strokes (no class column needed), ranks strokes by length, and puts every segment of
  a stroke in the same level, so a road is drawn whole or not at all. With `--vertex-err`
  each stroke's importance also caps its vertices' codes, and the header records each
  level's code range, so a reader hides strokes shorter than about 8 pixels and fetches only
  the levels a zoom needs (see [FORMAT](/FORMAT#feature-capped-codes-and-level-codes)).

For a line input:

```sh
co-geoparquet build roads.parquet roads.out.parquet --selector length
co-geoparquet build roads.parquet roads.out.parquet --selector coverage
co-geoparquet build roads.parquet roads.out.parquet --selector stroke --vertex-err
co-geoparquet build roads.parquet roads.out.parquet --selector class \
    --class-order motorway,trunk,primary,secondary,tertiary,residential,service
```

```python
co_geoparquet.build("roads.parquet", "roads.out.parquet", selector="length")
co_geoparquet.build("roads.parquet", "roads.out.parquet", selector="coverage")
co_geoparquet.build("roads.parquet", "roads.out.parquet", selector="stroke", vertex_err=True)
co_geoparquet.build("roads.parquet", "roads.out.parquet", selector="class",
                    class_order=("motorway", "trunk", "primary", "secondary"))
```

`class` reads a column named `class`. Classes missing from `--class-order` go to the finest
level.

**Area is zero for lines.** `ST_Area` of a LineString is `0`, so ranking a line dataset by
`area` gives every feature the same key and the ladder cuts it in source row order. The
build warns when that happens:

```text
co-geoparquet: warning: selector='area' on an input with no area (lines?): every feature
ranks the same, so levels are cut in source row order. Use selector='length', 'coverage',
or 'class' for lines.
```

Rank lines with `class`, `length`, `coverage` or `stroke`. `class` is why its length tie-break exists: when
a budget splits one class across two levels, the segments dropped from the coarser level are
the short ones, which are sub-pixel at the zoom where that level is the finest thing drawn.

Level 0 at the default 2 MiB budget, on Overture road segments (cells: occupied cells of a
32×32 grid over the data; length: share of the dataset's total road length):

| selector | LA, 682,066 lines (820 cells) | California, 5,219,738 lines (783 cells) |
|---|---|---|
| `area` | 19,929 lines · 34 cells · 2.7% | 17,585 lines · 8 cells · 0.2% |
| `class` | 12,510 lines · 575 cells · 5.9% | 5,250 lines · 220 cells · 1.0% |
| `length` | 33,137 lines · 644 cells · 13.8% | 23,234 lines · 586 cells · 4.0% |
| `coverage` | 10,646 lines · 816 cells · 6.5% | 6,671 lines · 751 cells · 2.3% |

`--level-bytes` decides the cut, and it counts **bytes of geometry rather than features**.
Level 0 takes features down the ranking until it has accumulated that many bytes. Each
level after it gets `--level-ratio` times the budget of the one before, for
`--feature-levels` levels; everything still unplaced lands in a final remainder level.

Bytes rather than a feature count, because the reader always fetches the whole of level 0
for whatever is on screen, so level 0's byte size **is** the first paint. A count is a poor
proxy for it: a building averages around 25 vertices while a road segment averages 8, so
"the largest one in every 256 features" produces wildly different first paints for the two.
Counting bytes puts first paint at roughly the same size whatever the input, which is why
the artifacts published from this repo all land at 1.6–1.9 MB. Set `--level-bytes 0` (or
`level_bytes=None`) to get the older count-based ladder back.

`--target-bytes` is a different budget that happens to be measured in the same unit. It
closes a **row group**, which is the unit a reader fetches, and it runs after levels are
already decided. Changing one does not affect the other.

`--vertex-err` is ignored with a warning on a point input — a point has no chord to deviate
from, so there is no vertex error to record.

### `--attribute-offsets`

By default the manifest records the byte range of every eligible passthrough column, per row
group, so a reader that colours by `class` never reads the Parquet footer. Without it, asking
for a single attribute costs the whole footer at open, which on a large artifact is megabytes
before the first pixel ([Attribute columns and styling](/guide/attributes#what-it-costs)).

The cost is manifest size. Each addressed column adds two arrays of one value per row group.
Measured on a four-column artifact, the manifest goes from 1,128 B with nothing addressed to
1,341 B with one column and 1,852 B with all four — about a fifth larger per column. That is
cheap for a handful of columns and not cheap for a wide input, where the manifest ends up
driven by column count rather than by geometry. Narrow the set when that matters:

```sh
co-geoparquet build in.parquet out.parquet --attribute-offsets class,height
co-geoparquet build in.parquet out.parquet --attribute-offsets none
```

Only flat columns are addressed. A nested column's Parquet value count is its leaf count
rather than its row count, and the manifest carries no per-column value count to tell the two
apart, so nested columns are skipped and stay on the footer path. `geometry`, `lod_level` and
`vertex_err` are never addressed as attributes: the manifest already locates the first and
last, and the layer index *is* the LOD level.

## What gets written

Two files.

### The Parquet

Valid **GeoParquet 1.1** — a `geometry` column plus `geo` file metadata — readable by any
GeoParquet reader. With `--encoding geoarrow` (the default) it declares a native
GeoParquet 1.1 encoding (`"encoding": "point"` for points, the matching nested GeoArrow
encoding for lines and polygons); with `--encoding wkb` the column is WKB, which is the
safer choice for readers that predate GeoParquet 1.1. One row per feature in both cases.

::: warning `--encoding wkb` is not renderable by this repo's layer
`COGeoParquetLayer` refuses a manifest declaring `encoding: "wkb"` outright, because
`@geoarrow/deck.gl-geoarrow` has no WKB support anywhere — see
[Errors](/guide/errors#two-plain-errors-worth-knowing). Build WKB for a consumer that
needs it, and GeoArrow for anything you intend to draw with these layers.
:::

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

- [How builds use memory](/guide/streaming) — why the marginal cost per feature falls as input grows, even as peak RSS rises with it.
- [Cloud storage](/guide/cloud-storage) — Range, CORS, and ETag pinning.
- [Format specification](/FORMAT) — what the writer is held to.
