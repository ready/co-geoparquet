# co-geoparquet — cloud-optimized GeoParquet

Store each vertex once, fetch only the bytes a viewport needs.

A co-geoparquet artifact is two files: a **GeoParquet file** whose rows are sorted along a Hilbert
curve and grouped into LOD levels, and a small gzipped **manifest** (`.gpqm`) that records,
per row group, the Hilbert range its rows cover and the byte range that holds their
geometry. Because the manifest carries the byte offsets, a browser can turn a viewport
into HTTP range requests and download only the row groups it needs — straight from S3, GCS
or any static host, with no tile server, no preprocessing step at request time, and no
Parquet footer read. The Parquet file stays a perfectly ordinary GeoParquet file that
DuckDB, GDAL and geopandas can open; the manifest is the only thing that is new.

**How a read works.** Opening an artifact fetches the manifest (5–140 KB) and a one-byte
range request against the Parquet, which is how the reader learns the object's true length
and its `ETag` — the version every later read is pinned to. Nothing else is read at open:
manifest 0.2 carries the bbox, geometry types, codec and Parquet schema in its header, so
the footer (10.40 MB on the California buildings artifact) is never touched. When the
camera settles, the viewport is converted to Web Mercator, covered with a handful of
Hilbert ranges, and matched against the manifest's per-row-group Hilbert bounds; the
planner climbs LOD levels until the rows it would put on screen exceed a row budget, then
stops. The row groups that survive become byte spans, one range request each, coalesced
where they are adjacent, capped by a concurrency gate — and each one is decoded and drawn
as it arrives, so the first pixels land on the first row group rather than the last. Step
by step, on ten real points: [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md).

## Quick start

Build an artifact:

    python3.12 -m venv .venv
    .venv/bin/pip install -e "packages/write[dev]"
    .venv/bin/co-geoparquet build input.parquet out.parquet    # -> out.parquet + out.gpqm

Upload **both** files to a bucket that serves HTTP Range requests with CORS, then render
them:

```js
import { COGeoParquetLayer } from "./node_modules/@ready/co-geoparquet-layers/dist/src/layers.js";

new COGeoParquetLayer({ id: "mine", manifestUrl: "https://…/out.gpqm" })
```

The layer resolves the companion Parquet from the manifest, plans the view, fetches the
row groups, and picks its own deck.gl sublayer from the geometry it finds.

---

# Generating artifacts (Python)

## Install

Consuming a released version from another project? See [docs/guide/installing.md](docs/guide/installing.md). The commands below set up this repository for development.

    python3.12 -m venv .venv
    .venv/bin/pip install -e "packages/write[dev]"
    .venv/bin/python -m pytest packages/write     # 457 passed, 1 skipped

Python 3.12+. The `[dev]` extra adds pytest and shapely, which only the tests need.
Installing the package also installs a `co-geoparquet` command.

## Input requirements

The input must already be **GeoParquet in lon/lat degrees** (OGC:CRS84 / EPSG:4326), with
its geometry in either WKB or a GeoArrow encoding. `co-geoparquet` reads the file's `geo` metadata
and rejects a declared CRS it cannot use:

    co-geoparquet: error: input CRS {'id': {'authority': 'EPSG', 'code': 3857}} is not supported:
    co-geoparquet assumes lon/lat degrees (OGC:CRS84 / EPSG:4326). Reproject before building,
    e.g. in DuckDB: ST_Transform(geom, 'EPSG:3857', 'EPSG:4326').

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

## Building

```python
import co_geoparquet
co_geoparquet.build("cities.parquet", "cities.co-geoparquet.parquet")   # -> .parquet + .co-geoparquet.gpqm
co_geoparquet.build("buildings.parquet", "out.parquet", streaming=True, row_group_size=5000)
```

`co_geoparquet.build(src, out_parquet, out_manifest=None, **options)` returns a `BuildResult`
(`rows`, `features`, `levels`, `parquet_bytes`, `manifest_bytes`, `seconds`). The manifest
path defaults to the output path with its suffix replaced by `.gpqm`. Every keyword below
is also a CLI flag:

    co-geoparquet build INPUT.parquet OUTPUT.parquet [--manifest PATH] [options]

**Common**

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--encoding {geoarrow,wkb}` | `encoding=` | `geoarrow` | Geometry encoding written to the output |
| `--streaming` | `streaming=True` | off | Build through disk/DuckDB instead of RAM (see below) |
| `--row-group-size N` | `row_group_size=` | `10000` | Rows per Parquet row group within one LOD level |
| `--lod-column` | `lod_column=True` | off | Also write the per-row `lod_level` column |
| `--threads N` / `--memory-limit SIZE` | `threads=` / `memory_limit=` | `10` / `24GB` | DuckDB tuning |

**Points**

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--targets N,N,...` | `targets=` | built-in ladder | Cumulative row-count budget per LOD level |
| `--alpha F` | `alpha=` | `0.6` | Density/rank blend for LOD assignment, 0..1 |
| `--batch-rows N` / `--spill-dir DIR` | `batch_rows=` / `spill_dir=` | `200000` / system temp | `--streaming` only |

The default ladder is `[125000, 500000, 2000000, 8000000]`, with everything left over
landing in one remainder level.

**Lines and polygons**

| CLI | Python | Default | What it does |
|---|---|---|---|
| `--selector {area,class}` | `selector=` | `area` | Whether LOD is chosen by feature extent or by a class column |
| `--class-order A,B,C` | `class_order=` | — | Class names coarsest first; required with `--selector=class` |
| `--level-bytes N` | `level_bytes=` | `2097152` | Cumulative geometry-byte budget for LOD level 0 — the first paint every reader fetches. `0`/`none` selects the older count-based ladder |
| `--level-ratio N` | `level_ratio=` | `4` | Factor between consecutive levels' byte budgets |
| `--feature-levels N` | `n_feature_levels=` | `4` | Budgeted LOD levels before the remainder level |
| `--target-bytes N` | `target_bytes=` | `262144` | Byte budget that closes a row group (a different budget from `--level-bytes`) |
| `--vertex-err` | `vertex_err=True` | off | Also write the per-vertex `vertex_err` column: each vertex's Douglas–Peucker importance as a log-quantised byte, in grid units, aligned with the geometry's vertices ([BLG_TREE.md](docs/BLG_TREE.md) for the structure, [FORMAT.md](docs/FORMAT.md#vertex_err-per-vertex-douglaspeucker-importance) for the encoding). Costs ~1.2 B/vertex compressed — +10.4% on a 100k LA-buildings artifact |
| `--batch-size N` | `batch_size=` | `100000` | `--streaming` only |

`--level-bytes` is the knob that bounds first paint: level 0 holds features up to that much
accumulated raw geometry, so it comes out at 1.6–1.9 MB on every geometry artifact
published from this repo regardless of how big the input was. `--target-bytes` is
downstream of it and closes individual row groups.

## When to use `--streaming`

The in-memory path holds the whole input plus a sorted copy in RAM, at a measured
~2,667 bytes/feature marginal cost — which extrapolates to ~43 GB for California's 16.1M
buildings. `--streaming` routes the sort and the write through disk/DuckDB instead, and its
marginal cost *falls* with input size (1,461 → 870 → 638 bytes/feature at 100k → 400k →
800k features). The crossover is around 150k–200k features: below that, streaming's fixed
DuckDB connection and extension overhead makes its peak RSS slightly *higher* than the
in-memory path, so it is not the right default for small files. Above it, streaming is the
only path that finishes — every artifact this repo publishes is built with it, from 682k to
125M rows, in 4.4 s to 664.9 s ([MEASUREMENTS §1](docs/MEASUREMENTS.md)). Both paths
produce **byte-identical artifacts**, asserted by the test suite
(`test_stream_geoarrow_geoparquet.py`, `test_vertex_streaming_byte_identity.py`); the flag
changes how the artifact is built, not what it is. Those RSS figures are older build-side
measurements of the two pipelines, listed with their provenance under "Older measurements"
in [docs/MEASUREMENTS.md](docs/MEASUREMENTS.md).

## What gets written

Two files, and nothing else.

**The Parquet** is valid GeoParquet 1.1 — a `geometry` column plus `geo` file metadata —
readable by any GeoParquet reader. With `--encoding geoarrow` (the default) it declares a
native GeoParquet 1.1 encoding (`"encoding": "point"` for points, the matching nested
GeoArrow encoding for lines and polygons); with `--encoding wkb` the column is WKB, which
is the safer choice for readers that predate GeoParquet 1.1. One row per feature in both
cases. Your own columns are carried through unchanged, and **co-geoparquet adds no column of its
own**: the LOD level a row was assigned lives in the manifest, since its layer index *is*
the level and a row group never straddles one. Pass `--lod-column` if you want it written
anyway, for LOD filtering in a plain GeoParquet reader:

```sql
SELECT * FROM 'cities.co-geoparquet.parquet' WHERE lod_level <= 1
```

It costs ~0.16% of a point artifact's bytes (47,483,050 B without it, 47,558,256 B with,
on a 5M-point artifact) and changes nothing else — same rows, same order, same row groups,
same manifest but for the offsets the extra column chunk shifts, plus a `lod_column: true`
header key recording that it is there.

`--vertex-err` is the other opt-in column, for lines and polygons: one `list<uint8>` per
row holding each vertex's Douglas–Peucker importance, written immediately before `geometry`
so one range still fetches both, so a reader can thin a geometry to a tolerance without
recomputing anything. Off by default — ~1.2 B/vertex compressed. The layer's `simplify`
prop is the reader side of it. Why one byte per vertex is enough, and why the byte is a
BLG-tree rather than a per-zoom pyramid, is in
[docs/BLG_TREE.md](docs/BLG_TREE.md); the encoding and the reader rule are specified in
[FORMAT.md](docs/FORMAT.md#vertex_err-per-vertex-douglaspeucker-importance).

**The manifest** (`.gpqm`) is a gzipped sidecar, 5–140 KB for the artifacts here. Read it
with `co-geoparquet inspect`:

    .venv/bin/co-geoparquet inspect out.gpqm [--rows N]

which prints the header keys and, per LOD layer, each row group's Hilbert start, row range,
geometry byte span and value count (abridged here — a real run prints every header key and
`--rows` row groups per layer):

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

## Hosting

Any static host that serves HTTP `Range` requests works — S3, GCS, Cloudflare R2, GitHub
Pages. Upload the `.parquet` and the `.gpqm` side by side, keep their names in step (the
manifest names its companion Parquet in its header, resolved relative to the manifest URL),
and make sure the object is served **uncompressed**: a host that gzips
`application/octet-stream` reports a compressed `Content-Length` and every byte offset in
the manifest points at the wrong place.

CORS needs a little more than the default. This is the configuration behind the demo
artifacts:

```json
[
  {
    "AllowedOrigins": ["*"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["range", "if-match", "if-none-match"],
    "ExposeHeaders": ["ETag", "Content-Range", "Content-Length", "Accept-Ranges"],
    "MaxAgeSeconds": 7200
  }
]
```

The exposed headers are what let a cross-origin reader see the object's real size
(`Content-Range` on the one-byte probe) and its version (`ETag`).

`if-match` is the one that is easy to miss, and it is about **ETag pinning**. Reading an
object over dozens of range requests takes seconds, and an overwrite mid-read hands back
bytes from two different versions of the file — a torn read that decodes to garbage rather
than to an error. The reader pins every request to the `ETag` it saw at open and enforces
that two ways: `If-Match`, so the server refuses with `412` instead of serving the wrong
version's bytes, and a comparison of the `ETag` on each response, which catches the same
overwrite one read later. `If-Match` is not a CORS-safelisted request header, so a
cross-origin range read carrying it needs the preflight to allow it; a bucket that does not
gets its `OPTIONS` answered `403` and the fetch fails with a bare `TypeError`. The reader
handles that (it retries once without the header and drops it for the session, recording
the downgrade in `stats().etagEnforcement`), but allowing `if-match` is what gets you the
strong guarantee. `if-none-match` is there for conditional revalidation by caches and CDNs.

---

# Rendering in the frontend (deck.gl)

## Install and import

Consuming a released version from another project? See [docs/guide/installing.md](docs/guide/installing.md). The commands below set up this repository for development.

`packages/layers` is a TypeScript package: a manifest decoder, a viewport-to-byte-range
query planner, and a deck.gl layer integration (strict mode, 243 tests).

    cd packages/layers
    npm install
    npm run build     # tsc -p tsconfig.json -> dist/
    npm test          # node --test dist/test/*.test.js

It is not on npm yet, so a consumer depends on the built directory —
`"@ready/co-geoparquet-layers": "file:../co-geoparquet/packages/layers"` in `package.json`, or a workspace entry.
`npm run build` must have run: `dist/` is gitignored, and the layer is imported from it.

Peer dependencies: **deck.gl 9.3** (`@deck.gl/core`, `@deck.gl/layers`,
`@deck.gl/geo-layers`), **`@geoarrow/deck.gl-geoarrow` 0.4**, **`@geoarrow/geoarrow-js`
0.3** and **`apache-arrow` 15+**. Three more are *optional* peers, each reached through a
dynamic `import()` of the module that needs it, so a consumer only installs what their read
path actually uses:

| Optional peer | Needed for | Not needed when |
|---|---|---|
| `hyparquet` + `hyparquet-compressors` | the default fetcher (`./hyparquet`) that reads a co-geoparquet artifact | you pass your own `fetchRowGroup` |
| `parquet-wasm` 0.6 | `missingManifest: "plain"` — reading a `.parquet` with **no** manifest beside it (`./plain`) | you only ever open real artifacts and pass `missingManifest: "error"` |

`parquet-wasm` carries a 5.5 MB wasm binary, which is exactly why it is optional and
dynamically imported: nothing on the manifest path touches it, and a page that never loads a
manifest-less file never fetches a byte of it.

`package.json`'s `exports` map publishes three entries: `.` (the barrel — manifest decode,
`planView`, `ObjectChangedError`), `./hyparquet` (the default fetcher,
`createHyparquetFetcher`) and `./plain` (the manifest-less reader, `openPlainParquet`).
`COGeoParquetLayer` is in **none of them**, because importing it pulls
in `@geoarrow/deck.gl-geoarrow`, whose published ESM build does not resolve under plain
Node — so re-exporting it from the barrel would break `import { decodeManifest } from
"@ready/co-geoparquet-layers"` for consumers who never construct a layer. Until a `./layers` subpath is
added, import the compiled module **by file path**, in a bundler or import-map context,
exactly as you would one of deck.gl's own layers:

```js
import { COGeoParquetLayer } from "./node_modules/@ready/co-geoparquet-layers/dist/src/layers.js";
```

A bare `@ready/co-geoparquet-layers/dist/src/layers.js` will not resolve — the `exports` map refuses
undeclared subpaths (`ERR_PACKAGE_PATH_NOT_EXPORTED`) — so use a path, or a bundler alias.
The demo viewer does exactly this against the repo:
`import { COGeoParquetLayer } from "../packages/layers/dist/src/layers.js"`.

**Import-map note.** In a browser the layer's dynamic `import()` resolves as
`./hyparquet.js`, a relative URL next to the compiled layer — so the page's import map must
be able to resolve *that module's* own bare `hyparquet` / `hyparquet-compressors`
specifiers, not just the layer's. `viewer/index.html` is a worked example.

## The minimal layer

```js
new COGeoParquetLayer({ id: "buildings", manifestUrl: "https://…/ca-buildings.gpqm" })
```

That is the whole minimal case: given a manifest URL the layer resolves the companion
Parquet from the manifest's own `parquet` field, plans the viewport, and streams the
selected row groups. It builds the default hyparquet-backed fetcher itself — byte probe,
range coalescing, byte cache, concurrency gate, abortable reads, per-row-group decode cache
— and it picks its own sublayer (Scatterplot / Path / Polygon) from the geometry family the
data turns out to contain, read off the batch's `ARROW:extension:name`.

## What happens on load

On a manifest 0.2 artifact the open reads **no Parquet footer at all**: the manifest's
header carries the bbox, geometry types, codec and Parquet schema, and its layers carry the
geometry byte offsets, so the only network the open does is a one-byte range probe for the
object's length and `ETag`. Then each viewport change is debounced, planned once, and
fetched **progressively**: one sublayer per row group under the stable id
`L{level}:{group}`, drawn as it arrives. That id is also what makes a pan cheap — deck.gl
matches sublayers by id, so the row groups the new view still selects keep their sublayers
*and* their `data` prop object and are not re-uploaded to the GPU, while the ones it dropped
are finalized and the ones it gained are added. Progressive matters most where plans are
big: a statewide California buildings view is 8 row groups / 1.70 MB at the viewer's
5,000-row budget but 512 row groups / 103.90 MB at its unlimited 500,000-row one
([MEASUREMENTS §6](docs/MEASUREMENTS.md)) — and even at the small one, the first row group
is drawn at 181 ms against 321 ms for the last (§3).

## Props

**Where the data comes from**

| Prop | Type | Notes |
|---|---|---|
| `manifestUrl` | `string` | Fetched and gzip-decoded once when the layer initializes |
| `manifest` | `Manifest` | A manifest you already have in hand — for tests, SSR, or sharing one fetch across several layers |
| `parquetUrl` | `string` | **Alone:** names the artifact by its Parquet file, and the manifest is looked for beside it. **Alongside a manifest:** the companion-Parquet override — normally unnecessary, but required when the manifest is passed inline, or when the Parquet lives somewhere the manifest does not name (a mirror, a signed URL) |
| `missingManifest` | `"error" \| "plain"` | What to do when a `.parquet` URL has no manifest beside it. Default `"plain"` |
| `fetchRowGroup` | `RowGroupFetcher` | Bring your own Parquet reader — see below |

Exactly one of `manifestUrl` / `manifest` / `parquetUrl` identifies the artifact: passing
`manifestUrl` and `manifest` together throws, and so does passing none of the three.
`parquetUrl` is the exception that is not a conflict — beside either manifest prop it keeps
its older meaning as the companion-Parquet override (the manifest is still the source), and
only a `parquetUrl` given *alone* means "go find the manifest beside this file".

Given a `.parquet` URL alone, the layer probes `<same>.gpqm` beside it with a one-byte range
GET (`.parq` / `.pq` are recognised too, case-insensitively; a query string is carried over
untouched). If that manifest is there it is used, the read is the ordinary LOD-planned one,
and the manifest's own `parquet` field is ignored in favour of the URL you gave — so a
mirrored or signed Parquet URL needs no manifest edit; `onFetcher`'s `stats().manifestUrl`
records which manifest was found. If it is missing, `missingManifest` decides — `"plain"`
(the default) reads the file as ordinary GeoParquet, and `"error"` reports a
`MissingManifestError` through `onError` and leaves the layer empty.

**`missingManifest: "plain"`** does not run the manifest path with the manifest taken away;
it runs the route every other GeoArrow tool uses — **parquet-wasm → Arrow record batches →
the same per-row-group GeoArrow sublayers** (`@ready/co-geoparquet-layers/plain`, an optional peer
dependency, dynamically imported only on this path). One read per row group, `{offset,
limit}`-selected so the file is fetched exactly once end to end, each yielding one Arrow
batch that is drawn as it arrives. `stats().source` reports `"plain"`.

What that buys, and what it costs:

- **Every column comes along, for free.** In this mode the table *is* the file, so an
  attribute-column picker works with no footer step at all (`schema()` answers from metadata
  already in hand) and `columns` is **ignored** — there is nothing to select.
- **No LOD ladder and no viewport planning.** `onPlan` is never called and
  `budget` / `maxRanges` do nothing; `onLodLoad` reports level 0 and every row group.
- **No `vertex_err`, so `simplify` is a no-op.** That column's meaning comes from the
  manifest header (`vertex_err: {encoding: "log2x8"}`, which is what says the values are
  quantised deviations a reader may threshold), so a file with no manifest has nothing to
  declare one — and the reader does not read a column of that name even if the Parquet has
  one, rather than thresholding bytes on an unstated scale. `stats()` reports
  `verticesDrawn === verticesDecoded` and `onLodLoad`'s `qMin` is `0`.
- **No ETag pin.** parquet-wasm owns its own fetches, so there is no request to attach
  `If-Match` to: `stats().etagEnforcement` is `"unpinned"` and `ready.etag` is `null`. A file
  replaced on the server mid-read would be read as a mix of versions, undetected.
- **`fetchRowGroup` is ignored** here too: a caller-supplied fetcher reads a manifest's plan,
  and there is no plan to read.
- **The whole file is downloaded on first load**, wherever the camera is — the layer
  `console.warn`s once with the actual size. It is the right escape hatch for a small file
  and a bad idea for a large one.

A file whose geometry these layers cannot draw (no GeoParquet `geo` metadata, or WKB —
GeoParquet's own default encoding) raises `UnsupportedGeoParquetError` before any row group
is fetched. All six GeoArrow encodings are accepted, including `multipoint` and
`multilinestring`, which a co-geoparquet artifact never carries.

`missingManifest`, and identifying an artifact by `parquetUrl` alone, are the newest part of
this API — if your build of `packages/layers` predates them, pass `manifestUrl` or `manifest`
explicitly.

`manifestUrl`, `manifest`, `parquetUrl`, `fetchRowGroup` and `columns` are all read **once**,
when the layer initializes, because they decide how the fetcher reads; give the layer a new
`id` to change any of them. (`columns` is the exception on the plain path, where it is
ignored outright rather than read once — every column is carried regardless, so a viewer
recolouring by another attribute there needs no new `id` and no refetch.)

**Planning and fetching**

| Prop | Default | Notes |
|---|---|---|
| `budget` | `60000` | Rows expected *on screen* (not rows fetched) before the plan stops climbing to a finer LOD level |
| `maxRanges` | `32` | Cap on the Hilbert ranges derived from the viewport |
| `debounceMs` | `200` | Delay between a viewport/prop change and the next fetch, so a pan gesture does not re-plan every frame |
| `simplify` | `1` | Screen-pixel tolerance for geometry thinning, or `false` for none. On an artifact built with `--vertex-err` each row group is thinned to the Douglas–Peucker vertex set at the current zoom ([docs/BLG_TREE.md](docs/BLG_TREE.md) for the structure behind the byte and the threshold rule); a silent no-op without the column, and on the plain path, where no manifest declares the quantisation. It only ever drops **vertices** — the LOD ladder decides which features are drawn, so a ring the tolerance would flatten collapses to a minimal 4-vertex quad rather than vanishing, and zooming out makes the picture cheaper, never emptier. A render-side prop: changing it rebuilds the Arrow batches from the decode cache, with no refetch and no new layer `id` |
| `columns` | `null` | Passthrough attribute columns to carry through to every batch, e.g. `["class", "height"]` |
| `concurrency` | `8` | Range reads in flight, for the default fetcher. Sized for HTTP/1.1's ~6 connections per origin; try 16–32 behind an HTTP/2 CDN |
| `cacheBytes` | 192 MiB | Decode-cache budget, for the default fetcher. Bounded by bytes, not entries, because row-group sizes vary by two orders of magnitude |

**Drawing**

| Prop | Notes |
|---|---|
| `pointProps` | Forwarded to the internal `GeoArrowScatterplotLayer` when the geometry turns out to be Point |
| `lineProps` | Forwarded to the internal `GeoArrowPathLayer` for LineString |
| `polygonProps` | Forwarded to the internal `GeoArrowPolygonLayer` for Polygon / MultiPolygon |
| `sublayer` | `(family, props) => Layer \| null` — replaces the built-in family → class table entirely |

`sublayer` receives `props` already complete — a stable id, the row group's batch as `data`,
and the matching `pointProps`/`lineProps`/`polygonProps` — so `new WhateverLayer(props)` is
a full implementation. Returning `null` draws nothing while keeping the fetch/decode path
running, which is how you isolate a memory leak. `family` comes from the data's own
`ARROW:extension:name`, never from a prop, so one factory can serve an artifact whose shape
it does not know in advance.

**Callbacks**

| Prop | Payload | Notes |
|---|---|---|
| `onPlan` | `{ bbox, plan, manifest }` | Right after `planView` runs, before any fetch |
| `onRowGroup` | `{ level, group, rows, arrived, planned }` | As each row group arrives — the only progress signal that moves while a view loads; `arrived / planned` is a progress fraction |
| `onLodLoad` | `{ level, features, rowGroups }` | Once, when the *last* row group of a view has landed — long after the first pixels |
| `onError` | `unknown` | Real failures only (see below) |
| `onFetcher` | `COGeoParquetFetcher \| null` | Once, with the fetcher the layer built for itself; `null` when the layer is finalized and has disposed it |

`onFetcher` is how an app reaches the two things only the fetcher knows: `ready` (the
artifact's bbox, for framing the camera; its byte length; the `ETag` reads are pinned to;
and `source`, `"manifest"` for a footer-free read or `"footer"` otherwise) and `stats()`
(bytes and requests actually on the wire, cache occupancy, `coalescedSpans`, `footerBytes`).
It is not called when you supplied your own `fetchRowGroup`, since you already hold whatever
handle it came from.

## Colouring by an attribute column

```js
new COGeoParquetLayer({
  // The column belongs in the id: `columns` decides how the fetcher READS, and the layer
  // settles that once when it initializes. A new id is how deck.gl is told to start over.
  id: "buildings-class",
  manifestUrl: "https://…/ca-buildings.gpqm",
  columns: ["class"],
  polygonProps: {
    getFillColor: ({ index, data }) => {
      const column = data.data.getChild("class");
      const value = column ? column.get(index) : null;
      return value == null ? [110, 118, 132] : paletteFor(value);
    },
    updateTriggers: { getFillColor: "class" },
  },
})
```

Requested columns arrive as extra fields on each row group's `RecordBatch`, so an accessor
is a plain `getChild(name).get(index)` — null-safe, because a row group may carry no value.
Names must be top-level columns; nested ones (a struct, a list, a GeoArrow geometry) are
refused. The LOD level needs no column: every batch carries `lod_level` built from the
manifest layer the row group came from, whether or not the artifact has the column.

**Carrying any attribute column costs one Parquet footer read**, because only the footer
says where an attribute chunk is; geometry-only stays footer-free. On the California
buildings artifact that footer is 10.40 MB, paid once at open, and the columns themselves
are nearly free: the statewide L0 goes from 8 requests / 1.70 MB (geometry only,
footer-free) to 10 requests / 12.17 MB with `["class", "height"]` — 10.40 MB of it the
footer, so 1.77 MB of payload, +4.1%. All four attribute columns cost +9.4%.
[MEASUREMENTS §5](docs/MEASUREMENTS.md).

## Bring your own reader

The default fetcher is hyparquet over HTTP ranges, but it is only a default. `fetchRowGroup`
takes a `RowGroupFetcher` — `({ level, start, end, signal }) => Promise<FeatureBatch>`,
where `[start, end)` is a row range in file order and a `FeatureBatch` is
`{ lodLevel, x, y, offsets, attributes? }` (flat coordinate arrays plus one `Int32Array` of
offsets per nesting level, and optionally the passthrough columns). Supply one to read
through parquet-wasm, DuckDB-WASM, a server-side decoder, or something that is not an
HTTP-range-served object at all; the package's core then has no Parquet dependency, and
`hyparquet` need not be installed. `{ level, start, end }` is a row group's own identity —
unaffected by the viewport that selected it — so it works directly as a memoisation key, and
memoising is your job in that case (the default fetcher does exactly that, bounded by
bytes).

## Errors

`onError` receives real failures — an unfetchable manifest, an artifact these layers cannot
render, an unresolvable companion Parquet, a read failure mid-plan. A superseded plan's
cancelled reads are *not* reported; they are expected. Two cases are worth naming:

- **`ObjectChangedError`** — the artifact was overwritten on the server mid-session, so
  ranges already read belong to the previous version and retrying cannot help. The app
  should say "artifact changed, reload". It is exported from the main barrel
  (`@ready/co-geoparquet-layers`) precisely so naming it costs no hyparquet dependency.
- **`MissingManifestError`** — a `.parquet` URL with no `.gpqm` beside it, under
  `missingManifest: "error"`. It carries `parquetUrl` and the `manifestUrl` that was probed,
  and its message names both plus the `co-geoparquet build` that would create one. The default,
  `missingManifest: "plain"`, renders the file whole instead. Exported from the main barrel,
  for the same reason `ObjectChangedError` is: an app that offers the user those two ways
  forward has to be able to name the error, and naming it must not cost a
  `@geoarrow/deck.gl-geoarrow` dependency.
- **`UnsupportedGeoParquetError`** — the file's own GeoParquet `geo` metadata says its
  geometry is WKB, or says nothing at all. These layers render GeoArrow-native geometry only
  (`@geoarrow/deck.gl-geoarrow` has no WKB support anywhere), so this is raised on the plain
  path before anything is fetched. Also from the main barrel.

Left unset, a failure during the manifest/fetcher open is re-thrown as an unhandled
rejection and one during a load propagates out of the async load — loud, but hard for an app
to present.

## The demo viewer

`viewer/` is a bundler-free demo page (plain ES modules, deck.gl and Arrow pulled from a CDN
via an import map) that drives all of the above. It imports the compiled layer from
`packages/layers/dist/`, which is gitignored, so build that first, then serve:

    (cd packages/layers && npm install && npm run build)
    node viewer/devserver.mjs [port] [logfile]
    # then open http://127.0.0.1:5199/viewer/index.html

Append `?url=` with an `http(s)` URL to load an artifact directly, so a link can point at
one without the recipient pasting anything — a `.gpqm` manifest, or the `.parquet` itself,
exactly as the "load by URL" box accepts either. The six artifacts the measurements are
taken against are public:

    ?url=https://463002504035-maptiler-engine.s3.amazonaws.com/cogp/ca-buildings.gpqm
    # also: ca-fabric, ca-segments, la-buildings, la-segments, overture-us
    # or point at the Parquet and let the page find the manifest beside it:
    ?url=https://463002504035-maptiler-engine.s3.amazonaws.com/cogp/la-segments.parquet

A `.parquet` with no manifest beside it is governed by the page's `missing manifest`
toggle under the URL box (`plain` by default, which downloads the file whole; `error` to
refuse instead); `?missingManifest=error` presets the strict mode, and on the plain path the
HUD's "offsets from" row reads
`plain (whole file, <size>)`. On that path the **simplify** control is greyed out with a
note saying it needs a co-geoparquet manifest (there is no `vertex_err` for it to threshold; an
artifact built without `--vertex-err` greys it the same way, and the HUD's threshold row
reads `n/a`), the
"footer read" row reads `n/a` (parquet-wasm reads the file's metadata inside the wasm
module, where those bytes are not observable), "pinned to etag" reads `unpinned`, and
"list columns" costs no request at all — the whole table is already there, so choosing a
colour column recolours the map without refetching anything.

In the console, `__cogpDiag()` dumps the live
counters — plans issued, in-flight and peak in-flight reads, requests, `coalescedSpans`,
and whether offsets came from the manifest, the footer, or a plain manifest-less read. The page's "list columns" button
calls `fetcher.schema()`, the one place it deliberately reads the footer, and then offers
each top-level column as a colour-by choice: string columns take a hashed palette, numeric
columns ramp over the domain observed so far, and nested columns are greyed out because they
cannot be carried.

---

## Performance

Statewide LOD level 0 — everything a reader fetches before it can draw the whole extent —
on three artifacts published to S3, read through `@ready/co-geoparquet-layers` with no Parquet footer read
at all. Requests and bytes are exact; times are the median of four cold runs from a laptop
over the public internet and vary by roughly ±30%.

| artifact | rows in file | open (`ready`) | first row group drawn | whole L0 |
|---|---|---|---|---|
| `ca-fabric` — points | 10,064,611 | 179 ms · 0 req · 0 B | 378 ms · 1 req · 97.1 KB | 756 ms · 13 req · 1.16 MB |
| `ca-buildings` — polygons | 16,145,036 | 88 ms · 0 req · 0 B | 181 ms · 1 req · 218.3 KB | 321 ms · 8 req · 1.70 MB |
| `ca-segments` — lines | 5,219,738 | 104 ms · 0 req · 0 B | 173 ms · 1 req · 237.0 KB | 277 ms · 8 req · 1.87 MB |

- **Footer-free reads.** `0 req · 0 B` at `ready` is manifest 0.2's whole point: the header
  carries bbox, geometry types, codec and schema, and the layers carry the byte offsets, so
  the 10.40 MB footer of the 2.14 GB buildings artifact is never fetched.
- **Byte-capped L0.** `level_bytes` puts level 0 at 1.6–1.9 MB of geometry on every geometry
  artifact — 1.70 MB for 16.1M California buildings, 1.62 MB for 3.0M LA buildings — so
  first paint costs the same whatever the input size.
- **Attribute cost.** Asking for any attribute column moves the read onto the footer path
  and costs that footer once, at open; the columns themselves add 4% for two and 9% for all
  four.
- **Coalescing.** Planning one byte range per row group instead of one per column chunk
  halves the requests for byte-identical transfers (two GeoArrow leaves become one span).
  Merging further keeps cutting requests but never beat that on wall clock, and the bytes it
  adds land exactly where a viewer spends its time.

Every number in this repo, the LOD ladder each artifact came out with, plan costs at three
budgets, decoded sizes, and the harnesses that produced all of it:
[docs/MEASUREMENTS.md](docs/MEASUREMENTS.md).

## Format

The manifest is a gzip-compressed sidecar: an 8-byte magic (`GPQM3\0\0\0`), a JSON header,
then one delta+varint-encoded array group per LOD layer, each recording per row group the
Hilbert start, the row range, the geometry byte span, and a value count — with a
self-describing `header.fields` list saying which arrays a given manifest carries.
`docs/FORMAT.md` specifies **manifest 0.2** normatively and calls out where the legacy 0.1
layout differs, since every reader must still accept it. The gzip container is written with
`MTIME = 0` and no `FNAME`, so a manifest's bytes are a pure function of its content.

Both implementations are held to the same ground truth by the fixtures in
[`conformance/`](conformance/README.md): real `.gpqm` files plus the decoded header and
per-layer arrays each must produce. Both suites enumerate the directory rather than naming
fixtures, so adding one extends both with no test change.

## Repository layout

| Path | What is there |
|---|---|
| `packages/write` | Python. Builds artifacts from GeoParquet: Hilbert sort, LOD assignment, Parquet + GPQM3 manifest, the `co-geoparquet` CLI |
| `packages/layers` | TypeScript. Manifest decode, viewport query planning, the range-fetch stack, `COGeoParquetLayer` |
| `viewer/` | Bundler-free demo page (import map) and dev server (`devserver.mjs`); needs `packages/layers` built |
| `conformance/` | Shared fixtures both implementations assert against |
| `docs/` | [FORMAT](docs/FORMAT.md) (normative spec), [WALKTHROUGH](docs/WALKTHROUGH.md) (a read, step by step), [MEASUREMENTS](docs/MEASUREMENTS.md) (every number and its harness), [DESIGN](docs/DESIGN.md) |
| `examples/ten-points/` | The smallest end-to-end artifact: `build_demo.py` builds it, `plan_demo.mjs` plans a view over it with the shipped planner |

Tests:

    .venv/bin/python -m pytest packages/write            # 457 passed, 1 skipped
    cd packages/layers && npm run build && npm test      # 243 tests

The manifest format is the contract between the two packages, and every layer prop is
documented at its definition in `packages/layers/src/layers.ts`, which stays the reference.

## History

Earlier designs that no longer ship — per-vertex LOD decimation, the count-based LOD ladder,
manifest 0.1's split x/y byte ranges, the read-ahead strategies tried before span planning —
are recorded with the measurements that killed them in [docs/DESIGN.md](docs/DESIGN.md) and
under "Older measurements" in [docs/MEASUREMENTS.md](docs/MEASUREMENTS.md).
