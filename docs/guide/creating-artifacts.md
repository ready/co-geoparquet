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
path defaults to the output path with its suffix replaced by `.gpqm`. Every keyword is
also a CLI flag; the tables below list both.

## Input requirements

The input must be **GeoParquet in lon/lat degrees** (OGC:CRS84 / EPSG:4326), with its
geometry in WKB or a GeoArrow encoding. For GeoArrow input, the build reads a
[temporary WKB copy](#temporary-files). GeoParquet 2.0 input works too: a WKB column with
Parquet's own GEOMETRY or GEOGRAPHY type, with or without `geo` metadata. The build
checks the CRS in the file's `geo` metadata and on that column type, and rejects one it
cannot use:

```
co-geoparquet: error: input CRS {'id': {'authority': 'EPSG', 'code': 3857}} is not supported:
co-geoparquet assumes lon/lat degrees (OGC:CRS84 / EPSG:4326). Reproject before building,
e.g. in DuckDB: ST_Transform(geom, 'EPSG:3857', 'EPSG:4326').
```

A GEOGRAPHY column's edge algorithm becomes the output's `edges` (`"spherical"` by
default). The output keeps the source's CRS declaration and its other `geo` fields as written, along
with every attribute column's type and the file's custom metadata. See
[the format](/FORMAT) for exactly what the writer sets.

Converting from another format is up to you. In DuckDB, with the `spatial` extension loaded:

```sql
-- from lon/lat columns to a GeoParquet file co-geoparquet can read:
COPY (SELECT * EXCLUDE (lon, lat), ST_Point(lon, lat) AS geometry FROM 'cities.csv')
  TO 'cities.parquet' (FORMAT parquet);

-- reprojecting an existing GeoParquet file to lon/lat:
COPY (SELECT * REPLACE (ST_Transform(geometry, 'EPSG:3857', 'EPSG:4326') AS geometry)
      FROM 'cities_3857.parquet')
  TO 'cities.parquet' (FORMAT parquet);
```

Your columns can have any name, including `lon`, `lat`, `x` or `y`: the build uses reserved
`__cogp_`-prefixed names for its own working columns.

## Options

### Common

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--encoding {geoarrow,wkb}` | `encoding=` | `geoarrow` | Geometry encoding written to the output |
| `--row-group-size N` | `row_group_size=` | `10000` | Rows per Parquet row group within one LOD level |
| `--lod-column` | `lod_column=True` | off | Also write the per-row `lod_level` column |
| `--attribute-offsets A,B\|none` | `attribute_offsets=` | every eligible column | Which passthrough columns the manifest addresses, so a reader can fetch them without the Parquet footer. See below |
| `--threads N` / `--memory-limit SIZE` | `threads=` / `memory_limit=` | `10` / `24GB` | DuckDB tuning |
| `--spill-dir DIR` | `spill_dir=` | DuckDB's temp directory | Where DuckDB spills its sort to disk |

### Points

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--targets N,N,...` | `targets=` | derived from occupied overview cells | Cumulative row-count budget per LOD level |
| `--alpha F` | `alpha=` | `0.6` | Density/rank blend for LOD assignment, 0..1 |
| `--batch-rows N` | `batch_rows=` | `200000` | Rows per read batch |

The default point overview fits the renderable extent in Web Mercator into a reference
viewport of 1100 × 820 CSS pixels. The grid starts at the northwest corner of the
projected bounds, with square cells one marker diameter (4 px) across.
L0 keeps one original point in 90% of occupied cells, rounded up, subject to the 2 MiB
raw-coordinate ceiling (131,072 points). Coordinate hashes choose representatives;
a hash of the cell ID spreads the retained cells across the extent. Empty space costs
no points. Actual coverage on a map depends on its camera and marker size.

Cumulative targets grow ×4 from this measured L0 count. Later levels use the spatial
density quota and the final level includes every remaining point. For example, an
overview with 10,000 occupied cells yields cumulative targets of 9,000, 36,000,
144,000 and so on, stopping before the renderable count. Passing explicit `--targets`
uses those counts and the density quota from the first level.

### Lines and polygons

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--selector {auto,area,area-grid,area-density,class,stroke}` | `selector=` | by geometry | How features are ranked. Unset, lines get `stroke` and polygons get `auto`. See below |
| `--class-order A,B,C` | `class_order=` | — | Class names coarsest first; required with `--selector=class` |
| `--level-bytes N` | `level_bytes=` | `2097152` | Geometry bytes level 0 may hold, which sets the size of the first paint. `0` or `none` selects a count-based ladder |
| `--level-ratio N` | `level_ratio=` | coverage for strokes, 4 otherwise | Sets a fixed factor between cumulative byte budgets |
| `--feature-levels N` | `n_feature_levels=` | as many as needed | Budgeted levels before the remainder level (4 with `--level-bytes none`) |
| `--target-bytes N` | `target_bytes=` | `262144` | How big one row group may get. Unrelated to `--level-bytes` |
| `--vertex-err` | `vertex_err=True` | off | Also write the per-vertex `vertex_err` column. See [Vertex importance](/BLG_TREE) |
| `--batch-size N` | `batch_size=` | `100000` | Rows per read batch |

#### How a feature ends up on a level

Every feature is **ranked**, then the ranking is **cut** into levels.

`--selector` sets the ranking. Points always use the density quota above and take no
selector.

- **`auto`** (polygon default) compares the first level against the full extent and
  the occupied cells of a 64 × 64 grid of feature centers. It switches to spatial
  sampling if bbox coverage below 90% improves by at least 10 percentage points, or
  occupied-cell coverage improves by at least 20 points. Both measures must stay
  within two points of their original coverage or improve, and the new selection
  must retain at least 95% of the original summed footprint. The footprint comparison
  weights the existing longitude/latitude polygon areas by the cosine of each
  feature's bbox-midpoint latitude. This is an approximation for regional data.
  The selected polygons keep their original geometry and attributes.
- **`area-grid`** spreads picks across occupied cells and ranks area within each cell.
  **`area-density`** gives more picks to denser cells after their first turn.
- **`area`** ranks by area, largest first. Use it for discrete shapes of different sizes,
  such as buildings or parcels.
- **`class`** ranks by a column named `class`, in the order you give with `--class-order`,
  then by length within a class. Use it for networks where importance is a category:
  motorways before residential streets. Classes missing from `--class-order` go to the
  finest level.
- **`stroke`** chains segments that continue each other straight through junctions into
  strokes (no class column needed), ranks strokes by length, and puts every segment of a
  stroke in the same level, so a road is drawn whole or not at all. With `--vertex-err`
  each stroke's importance also caps its vertices' codes, and the header records each
  level's code range, so a reader hides strokes shorter than about 8 pixels and fetches only
  the levels a zoom needs (see [FORMAT](/FORMAT#feature-capped-codes-and-level-codes)).

```sh
co-geoparquet build roads.parquet roads.out.parquet --selector stroke --vertex-err
co-geoparquet build roads.parquet roads.out.parquet --selector class \
    --class-order motorway,trunk,primary,secondary,tertiary,residential,service
```

```python
co_geoparquet.build("roads.parquet", "roads.out.parquet", selector="stroke", vertex_err=True)
co_geoparquet.build("roads.parquet", "roads.out.parquet", selector="class",
                    class_order=("motorway", "trunk", "primary", "secondary"))
```

Don't rank lines by `area`. A LineString has zero area, so every feature gets the same key
and levels are cut in source row order. The build warns if you try:

```text
co-geoparquet: warning: selector='area' on an input with no area (lines?): every feature
ranks the same, so levels are cut in source row order. Use selector='stroke' or 'class'
for lines.
```

`--level-bytes` sets the cut, in **bytes of geometry, not features**. Level 0 takes features
down the ranking until it holds that many bytes. With fixed spacing, later budgets grow
by `--level-ratio` until the file is covered. Bytes are used
because the reader always fetches all of level 0 for the view, so level 0's byte size is the
first paint. A feature count would give very different first paints for, say, buildings
and road segments, which differ a lot in vertices per feature.

By default the stroke selector measures how much linework each ranked stroke adds
to a 1100 × 820 overview, using square 2 px cells in Web Mercator. The same pass
tracks a 4× regional and 16× detail view centered on the most populated of 8 × 8
bins of feature centers, and a second detail view in the most populated
nonadjacent bin when available. Starting after L0, each level includes the
largest complete prefix adding at most 15 percentage points of the occupied
cells in each reference view. A stroke that alone exceeds the tolerance gets its
own step. Actual transitions vary with camera, line width and feature filtering.

The writer also cuts a level at the last prefix within 60% overview coverage,
with the byte-budgeted L0 as the minimum. The layers reader uses that level's
cumulative vertex count as a viewport budget. As it writes row groups, the writer
counts vertices once on a 64 × 64 grid over the dataset bounds. It compares
16 × 16 and 32 × 32 rollups with exact vertex-budget level choices for windows
across the extent and around dense areas at four scales. It stores the smallest
matching grid, using 64 × 64 when both coarser grids disagree. The layers reader
estimates the local count by weighting cells by their overlap with the viewport. The normal visible-row
budget and optional stroke-code limit can stop earlier. Explicit
`--level-ratio`, `--feature-levels` or count-based targets use the fixed ladder.

`--target-bytes` closes a **row group**, the unit a reader fetches. It runs after levels are
decided; the two settings do not affect each other.

`--vertex-err` is ignored with a warning on a point input: a point has no vertex error.

### `--attribute-offsets`

By default the manifest records the byte range of every eligible passthrough column, per row
group, so a reader that colours by `class` never reads the Parquet footer. Without it, asking
for any attribute costs the whole footer at open, which on a large artifact is megabytes
([Attribute columns and styling](/guide/attributes#what-it-costs)).

The cost is manifest size: each addressed column grows the manifest by about a fifth. That is
cheap for a few columns but not for a wide input. Narrow the set when it matters:

```sh
co-geoparquet build in.parquet out.parquet --attribute-offsets class,height
co-geoparquet build in.parquet out.parquet --attribute-offsets none
```

Only flat columns are addressed; nested columns stay on the footer path. `geometry`,
`lod_level` and `vertex_err` are never addressed as attributes.

## What gets written

Two files.

### The Parquet

Valid **GeoParquet 1.1**, readable by any GeoParquet reader, one row per feature. With
`--encoding geoarrow` (the default) the geometry uses a native GeoArrow encoding (`point`
for points, the matching nested encoding for lines and polygons). With `--encoding wkb` it
is WKB, for readers that predate GeoParquet 1.1.

::: warning `--encoding wkb` is not renderable by this package's layer
`COGeoParquetLayer` refuses a manifest declaring `encoding: "wkb"`: it has no WKB decoder
(see [Errors](/guide/errors#two-plain-errors-worth-knowing)). Build GeoArrow for anything
you intend to draw with these layers.
:::

Your columns are carried through unchanged, and by default no column is added. The LOD
level of a row is its manifest layer index, and a row group never spans two levels. Pass
`--lod-column` to write it anyway, for LOD filtering in a plain GeoParquet reader:

```sql
SELECT * FROM 'cities.co-geoparquet.parquet' WHERE lod_level <= 1
```

It adds a small amount to the file and changes nothing else, apart from a `lod_column: true`
header key and the byte offsets the extra column shifts.

`--vertex-err` is the other opt-in column, for lines and polygons: one `list<uint8>` per
row holding each vertex's Douglas–Peucker importance, written immediately before `geometry`
so one range fetches both. It costs about 1.2 B per vertex compressed.
[Vertex importance (BLG-tree)](/BLG_TREE) explains it;
[FORMAT](/FORMAT#vertex-err-per-vertex-douglas–peucker-importance) specifies the encoding.

#### Temporary files

DuckDB spills its sort to a temporary directory (`--spill-dir`) and cleans it up. The
build reads WKB input directly. For GeoArrow input, it converts one row group at a time
into a temporary WKB copy under `--spill-dir` or the system temporary directory. The copy
is removed when the build ends, even if it fails. The conversion takes one pass over the
input. `BuildResult.stages["wkb_input"]` records the conversion time separately from
`BuildResult.seconds`.

### The manifest

`<output>.gpqm` is a small gzipped sidecar. Read it with
`co-geoparquet inspect`:

```sh
.venv/bin/co-geoparquet inspect out.gpqm [--rows N]
```

It prints the header keys and, per LOD layer, each row group's Hilbert start, row range,
geometry byte span and value count (`--rows` row groups per layer, 8 by default):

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

- [How builds use memory](/guide/streaming) — DuckDB settings for large inputs.
- [Cloud storage](/guide/cloud-storage) — Range, CORS, and ETag checking.
- [Format specification](/FORMAT) — what the writer is held to.
