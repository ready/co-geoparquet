# What is co-geoparquet?

A co-geoparquet artifact is two files:

1. a **GeoParquet file** whose rows are sorted along a Hilbert curve and grouped into
   level-of-detail (LOD) levels, and
2. a small gzipped **manifest** (`.gpqm`) that records, per row group, the Hilbert range
   its rows cover and the byte range that holds their geometry.

Because the manifest carries the byte offsets, a browser can turn a viewport into HTTP
range requests and download only the row groups it needs — straight from S3, GCS or any
static host, with no tile server, no preprocessing step at request time, and no Parquet
footer read.

The Parquet file stays a perfectly ordinary GeoParquet file that DuckDB, GDAL and
geopandas can open. **The manifest is the only thing that is new.**

## What it is not

- **Not a tile format.** Nothing is cut at tile boundaries and no feature is duplicated
  across tiles. Each vertex is stored exactly once, in one row, in one row group. A
  viewport selects row groups; it does not assemble tiles.
- **Not a new file format.** The output declares GeoParquet 1.1 metadata and a native
  GeoArrow encoding (or WKB, with `--encoding wkb`). Readers that have never heard of
  co-geoparquet read it as what it is.
- **Not a server.** The read path is `GET` with a `Range` header. Any static host that
  serves ranges and the right CORS headers is a complete deployment — see
  [Cloud storage](/guide/cloud-storage).
- **Not a new column in your data.** co-geoparquet adds no column of its own; the LOD level a row
  landed in *is* the manifest layer index it appears under. Two optional columns exist
  (`lod_level`, `vertex_err`) and both are off by default.

## Why the manifest exists

Parquet already knows where its row groups are — in its footer. Two things make the
footer the wrong place to learn it from:

- **It is large and it is at the end.** The California buildings artifact is 2,137.94 MB
  with a 10.40 MB footer. Reading it costs a round trip plus 10 MB before the first pixel,
  every session.
- **It says nothing about geography.** A footer lists row groups and column-chunk offsets.
  It cannot tell a viewport which row groups it wants. The Hilbert bounds in the manifest
  are what turn a bounding box into a row-group selection, and the byte spans are what turn
  that selection into range requests.

The manifest is 5.6 KB to 139.7 KB for the six artifacts this repo publishes — against a
10.40 MB footer on the largest of them — and it carries the bbox, geometry types, codec and Parquet schema
in its header, so an open reads *no* Parquet bytes beyond a one-byte probe for the object's
length and `ETag`. See [Measurements §1](/MEASUREMENTS) for all six, and
[Measurements §4](/MEASUREMENTS) for what layout 0.2 saved over 0.1.

## What it costs to open one

Statewide LOD level 0 — everything a reader fetches before it can draw the whole extent —
read through `@ready/co-geoparquet-layers` with no Parquet footer read at all. Requests and bytes are
exact; times are the median of four cold runs from a laptop over the public internet and
vary by roughly ±30% ([Measurements §3](/MEASUREMENTS)).

| artifact | rows in file | open (`ready`) | first row group drawn | whole L0 |
|---|---|---|---|---|
| `ca-fabric` — points | 10,064,611 | 179 ms · 0 req · 0 B | 378 ms · 1 req · 97.1 KB | 756 ms · 13 req · 1.16 MB |
| `ca-buildings` — polygons | 16,145,036 | 88 ms · 0 req · 0 B | 181 ms · 1 req · 218.3 KB | 321 ms · 8 req · 1.70 MB |
| `ca-segments` — lines | 5,219,738 | 104 ms · 0 req · 0 B | 173 ms · 1 req · 237.0 KB | 277 ms · 8 req · 1.87 MB |

## Where to go next

- [Getting started](/guide/getting-started) — build an artifact and put it on screen.
- [How a read works](/WALKTHROUGH) — the whole path, step by step, on ten real points.
- [Live viewer](/viewer) — the six public artifacts, in the browser, right now.
- [Format specification](/FORMAT) — GPQM3, normatively.
