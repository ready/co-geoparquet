# What is co-geoparquet?

A co-geoparquet artifact is two files:

1. a **GeoParquet file** whose rows are sorted along a Hilbert curve and grouped into
   level-of-detail (LOD) levels, and
2. a small gzipped **manifest** (`.gpqm`) that records, per row group, the Hilbert range
   its rows cover and the byte range that holds their geometry.

A browser turns a viewport into HTTP range requests and downloads only the row groups it
needs, straight from S3, GCS or any static host: no tile server, no request-time work, no
Parquet footer read. The Parquet file stays ordinary GeoParquet that DuckDB, GDAL and
geopandas open. **The manifest is the only thing that is new.**

## What it is not

- **Not a tile format.** Nothing is cut at tile boundaries; each vertex is stored once, in
  one row group. A viewport selects row groups rather than assembling tiles.
- **Not a new file format.** The output is GeoParquet 1.1 with a native GeoArrow encoding
  (or WKB, with `--encoding wkb`).
- **Not a server.** Reads are `GET`s with a `Range` header. Any static host that serves
  ranges with CORS is enough — see [Cloud storage](/guide/cloud-storage).
- **Not a new column in your data.** No column is added: a row's LOD level is the manifest
  layer it appears under. The two optional columns (`lod_level`, `vertex_err`) are off by default.

## How it relates to other approaches

Other ways to serve large vector data from static storage: GeoParquet 1.1's bbox `covering`
metadata prunes row groups with no sidecar; [FlatGeobuf](https://flatgeobuf.org/) packs a
Hilbert R-tree into the file; [PMTiles](https://protomaps.com/docs/pmtiles) does it with
tiles; ordinary vector tiles remain the default.

The closest is
[Kanahiro/cloud-optimized-geoparquet](https://github.com/Kanahiro/cloud-optimized-geoparquet)
(COGP): a valid GeoParquet 1.1 file whose row groups are ordered coarse-to-fine, with the
level boundaries in the Parquet footer as `geo.lod` metadata. Each feature appears once,
as here, and a reader range-fetches the leading row groups its target resolution needs.
Within a level it packs by Sort-Tile-Recursive rather than Hilbert order.

The difference is where the index lives. COGP keeps it in the footer: one file, but a
footer read that grows with row-group count. co-geoparquet keeps it in a sidecar: a second
file to publish, but no footer read, and it answers a **viewport** rather than a
resolution, so a deep zoom into one city selects only that city's row groups. If one
self-describing file matters more to you than a footer-free open, use COGP.

## Why the manifest exists

Parquet's footer already lists the row groups, but it is the wrong place to learn them from:

- **It is large and at the end.** The 2.14 GB California buildings artifact has a 10.40 MB
  footer: a round trip plus 10 MB before the first pixel.
- **It says nothing about geography.** It cannot tell a viewport which row groups it
  wants. The manifest's Hilbert bounds turn a bounding box into a row-group selection, and
  its byte spans turn that selection into range requests.

The manifest for that same artifact is 139.7 KB. Its header carries the bbox, geometry
types, codec and Parquet schema, so an open reads no Parquet bytes beyond a one-byte probe
for the object's length and `ETag`.

## Where to go next

- [Getting started](/guide/getting-started) — build an artifact and put it on screen.
- [How a read works](/WALKTHROUGH) — the whole path, step by step, on ten real points.
- [Live viewer](/viewer) — the public demo artifacts in the browser.
- [Format specification](/FORMAT) — GPQM3, normatively.
