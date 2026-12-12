# GPQM3 — the manifest format

A gzip-compressed sidecar beside a Hilbert-sorted Parquet file. For each LOD layer it
records, per row group, which Hilbert range the rows cover and which byte range holds the
geometry column, so a reader can turn a viewport into HTTP range requests without
reading the Parquet footer.

**This document specifies manifest 0.2.** `header.fields` names the per-row-group arrays
a manifest carries, in order, so a reader learns the field set from the manifest itself
and a later layout can add a field without changing the magic.

## File structure

    gzip(
      magic        8 bytes    "GPQM3\0\0\0"
      hdr_len      uint32 LE
      header       hdr_len bytes of UTF-8 JSON
      layer*                  repeated to end of stream
    )

Each layer:

    n            uint32 LE   number of row groups
    array        repeated 1 + len(header.fields) times, in order:
      blen       uint32 LE   byte length of the payload
      payload    blen bytes  delta + zigzag + LEB128 varints

The first array is `hilbert_start` and holds **n + 1** values; every later array holds
**n**. The trailing `hilbert_start` entry is a sentinel bounding the last row group: this
layer's largest Hilbert value plus one, **not** the next layer's first value (layers
restart at low Hilbert values, so that would invert the final range).

The gzip container is written with `MTIME = 0` and no `FNAME`, so a manifest's bytes
depend only on its content.

## Header

A JSON object. `fields` is required and names the per-row-group arrays that follow
`hilbert_start`, in order. A reader must use `header.fields` rather than assuming a fixed
set.

Keys written by `co-geoparquet` 0.2 ("points" is `build/point_builder.py`, "geometry" is
`build/geometry_builder.py`):

| Key | Meaning | Written by |
|---|---|---|
| `version` | Manifest layout version, `"0.2"` | both |
| `order` | Hilbert curve order, always 31 | both |
| `fields` | Ordered names of the per-row-group arrays | both |
| `row_group_size` | Target rows per row group | both |
| `rows` | Total rows in the companion Parquet | both |
| `parquet` | Basename of the companion Parquet file | both |
| `encoding` | Geometry encoding of the companion Parquet: `"geoarrow"` (default) or `"wkb"` (see "Output encoding") | both |
| `lod_column` | `true` when the companion Parquet carries the optional `lod_level` column (`--lod-column`); absent otherwise, never `false`. The read path does not need it (the layer index is the level); it tells a consumer, without the footer, whether `WHERE lod_level <= 1` works in a plain GeoParquet reader | both, `--lod-column` only |
| `vertex_err` | Present only when the companion Parquet carries the optional `vertex_err` column (`--vertex-err`); absent otherwise, never `false`. An object describing the quantisation, `{"encoding": "log2x8", "units": "grid"}`, plus `"feature_cap": true` on a stroke build. When present, `fields` also carries `byte_length_verr`. See "`vertex_err`" below | geometry only, `--vertex-err` only |
| `level_codes` | `[[min, max], ...]`, one pair per layer in layer order: the range of feature importance codes in that layer. Written only with `vertex_err.feature_cap`. See "Feature-capped codes" below | geometry only, `--selector stroke --vertex-err` only |
| `attributes` | Present only when the manifest addresses passthrough attribute columns (`--attribute-offsets`, on by default). An array, one entry per addressed column, in the order of their `byte_offset_attrN`/`byte_length_attrN` pairs in `fields`; each entry is `{"name": ..., "parquet_schema": [...]}`. See "Attribute columns" | both |
| `alpha`, `targets` | Point LOD assignment parameters (density quota) | points only |
| `renderable_rows` | Rows with valid geometry | points only |
| `kind` | `"geometry"` on geometry artifacts; absent on point artifacts | geometry only |
| `features` | Features written. One row per feature, so always equal to `rows` | geometry only |
| `renderable_features` | Features with renderable geometry, i.e. `>= 2` finite vertices | geometry only |
| `target_bytes` | Geometry-byte budget that closes a row group early | geometry only |
| `level_bytes` | Raw geometry-byte budget for L0 (16 bytes per vertex). With a fixed ratio, cumulative budgets grow as `level_bytes * level_ratio**L`. A count-based ladder records `null`. | geometry only |
| `level_ratio` | Fixed growth factor, or `null` for the adaptive line ladder. | geometry only |
| `line_lod` | Optional overview level, cumulative vertex counts, and optional local vertex grid. See [Adaptive line overview](#adaptive-line-overview). | adaptive stroke-ranked lines |

Keys that let a reader decode geometry without the Parquet footer:

| Key | Meaning | Written by |
|---|---|---|
| `bbox` | `[west, south, east, north]` in lon/lat degrees, bounding the artifact's renderable rows | both |
| `geometry_types` | GeoParquet geometry family names present; always `["Point"]` on a point artifact | both |
| `codec` | Parquet compression codec of the geometry column chunks, in pyarrow's lowercase spelling (`"zstd"`, where Parquet's thrift enum spells it `"ZSTD"`) | both |
| `parquet_schema` | The geometry column's Parquet schema subtree (below) | both |

`parquet_schema` is a JSON array of Parquet `SchemaElement` objects in depth-first order,
**copied verbatim out of the written file's footer**, so declared nullability is exactly
what the Parquet writer emitted. Element 0 is the file's root group with `num_children`
rewritten to `1`, so the array is a self-contained schema tree a reader can use as a
`FileMetaData.schema`; the remaining elements are the `geometry` column and its
descendants. Keys per element, absent keys omitted: `name`, `repetition_type`
(`"REQUIRED"` / `"OPTIONAL"` / `"REPEATED"`), `type` (`"DOUBLE"`, `"BYTE_ARRAY"`, …;
leaves only), `num_children`, `converted_type`, `logical_type`.

A GeoArrow point artifact's, in full:

    [{"name": "schema",   "repetition_type": "REQUIRED", "num_children": 1},
     {"name": "geometry", "repetition_type": "OPTIONAL", "num_children": 2},
     {"name": "x",        "repetition_type": "OPTIONAL", "type": "DOUBLE"},
     {"name": "y",        "repetition_type": "OPTIONAL", "type": "DOUBLE"}]

A WKB artifact's is two elements: the root and one `BYTE_ARRAY` leaf. A nested family
carries every intermediate group, so a polygon's is eight:

    [{"name": "schema",   "repetition_type": "REQUIRED", "num_children": 1},
     {"name": "geometry", "repetition_type": "OPTIONAL", "num_children": 1,
      "converted_type": "LIST", "logical_type": {"type": "LIST"}},
     {"name": "list",     "repetition_type": "REPEATED", "num_children": 1},
     {"name": "element",  "repetition_type": "REQUIRED", "num_children": 1,
      "converted_type": "LIST", "logical_type": {"type": "LIST"}},
     {"name": "list",     "repetition_type": "REPEATED", "num_children": 1},
     {"name": "element",  "repetition_type": "REQUIRED", "num_children": 2},
     {"name": "x",        "repetition_type": "REQUIRED", "type": "DOUBLE"},
     {"name": "y",        "repetition_type": "REQUIRED", "type": "DOUBLE"}]

`parquet_schema` covers the geometry column only: never passthrough attributes,
`lod_level` or `vertex_err`. Addressed attributes carry their own schema in
`header.attributes`; `vertex_err` has none in the manifest (see "Placement, and how a
reader fetches it").

Readers MUST ignore unknown keys.

**A manifest missing any of these keys still works** and is not rejected. The TypeScript
reader (`packages/layers`) reads row groups through loaders.gl's `ParquetSource`; it opens
the Parquet with the supplied `footer` (below) when the manifest has one, and otherwise
reads the file's own footer. `COGeoParquetSource` reports which happened as
`getTelemetry().footerBytes` and as `footerReason` in
`getMetadata({ formatSpecificMetadata: true })`.

### Supplied footer

Two more keys, written by every build and addable to an existing artifact with
`co-geoparquet embed-footer <artifact.parquet>`, let a reader open the companion Parquet
without reading its footer:

| Key | Meaning | Written by |
|---|---|---|
| `parquet_bytes` | The companion Parquet file's exact size in bytes | both |
| `footer` | Standard padded base64 of a **bare** thrift `FileMetaData` (no 4-byte length, no `PAR1`): the written file's own footer, trimmed as below | both |

A reader decodes `footer` and passes it, with `parquet_bytes`, to its Parquet reader (for
loaders.gl's `ParquetSource`, as `parquet.footer` and `parquet.fileByteLength`), so it
neither reads the footer nor probes for the header. A reader that also knows the object's
ETag can pass it as `parquet.objectVersion` and send no request before the first row
group; otherwise `ParquetSource` makes one one-byte request to learn it. The size and ETag
tie the footer to the bytes it describes: a replaced object fails as a stale footer
instead of being decoded against old offsets.

The trim (`manifest/footer.py`'s `trimmed_footer`, and the same rules in the native
writer's `native/manifest.rs`; both produce the same bytes):

- **Schema:** the root, with `num_children` rewritten, plus the top-level subtrees of the
  geometry column, `vertex_err` when present, and every column named in `attributes`.
  Everything else is dropped, including `lod_level`. Original order is kept.
- **Row groups:** the same row groups in the same order, each with only the column chunks
  of the kept leaves, in schema order. Every value needed to locate and decode pages
  (offsets, sizes, `num_values`, codec, encodings, the row group's `num_rows`) is copied
  unchanged. Cleared: `statistics`, `encoding_stats`, `size_statistics`,
  `geospatial_statistics`, the bloom-filter location, the column/offset index locations,
  and `sorting_columns` (it indexes the full file's leaves). Each row group's
  `total_compressed_size` is the sum over its kept column chunks.
- **`column_orders`:** trimmed to the kept leaves.
- **Key-value metadata:** `geo` only. `ARROW:schema` is dropped, since it would name
  columns the trimmed footer no longer has.
- Every other field, including any newer than the writer, is copied through. The bytes
  depend only on the file and the kept columns.

A reader asked for a column the trimmed footer does not describe must read the file's own
footer instead.

## A missing `encoding` key is significant

Every pipeline writes `encoding`. A point artifact whose header has no `encoding` key at
all (as opposed to a different value) describes the quantized `x: int32, y: int32` column
layout rather than the `geometry: struct<x: double, y: double>` layout below, and a reader
MUST treat it that way.

The exception is `parquet_schema`: when the header carries one, a reader MAY take a group
element there as GeoArrow and a `BYTE_ARRAY` leaf as WKB, whatever the reason the
`encoding` key is missing. `packages/layers/src/layer-support.ts`'s
`assertRenderableEncoding` is the reference implementation of both rules.

A reader that wants certainty can check the companion Parquet's coordinate column types:
`int32` for the quantized layout, `double` for the current one.

## Output encoding

Every artifact is valid GeoParquet, in one of two encodings
(`co_geoparquet.build(..., encoding=...)`, `BuildConfig.encoding`, `--encoding`; default
`"geoarrow"`). Both encodings use the same manifest layout and LOD ladder. Byte offsets and
lengths describe the chosen encoding.

- **`"geoarrow"`** (default) stores longitude and latitude in a `struct<x: double, y: double>`
  for points and in nested lists of that struct for lines, polygons, and multipart geometries.
  The writer applies Parquet's lossless `BYTE_STREAM_SPLIT` encoding to the float64 coordinate
  leaves in all six native encodings.
- **`"wkb"`** stores standard WKB in a binary `geometry` column for tools that read WKB geometry.

Alongside the geometry, the file carries:

- every other column from the input GeoParquet, unchanged;
- `lod_level: uint8`, the row's LOD level, **only** with `lod_column=True`
  (`--lod-column`; off by default). The manifest's layer index already is the level (a row
  group never straddles one), so no reader of this format needs it; turn it on so a plain
  GeoParquet reader can filter by level. It changes nothing else: same rows, same order,
  same row-group boundaries, and the same manifest apart from shifted byte offsets;
- `vertex_err: list<uint8>`, **only** on a line/polygon artifact built with
  `vertex_err=True` (`--vertex-err`; off by default). See "`vertex_err`" below.

The file carries GeoParquet 1.1 `geo` file metadata, derived from the source's. The
writer sets only what it changes: `version: "1.1.0"`, `primary_column: "geometry"`, and on
`columns.geometry` the `encoding` (the lowercase family name - `"point"`, `"linestring"`,
`"polygon"`, … - for GeoArrow, or `"WKB"`), `geometry_types` and `bbox`. Every other field
is the source's, copied as is: `crs` (an absent key stays absent, meaning OGC:CRS84; `null`
stays `null`), `edges`, `orientation`, `epoch`, `covering`, other geometry columns' entries,
and any field a later GeoParquet version adds. The source's other file metadata keys are
copied too, except `ARROW:schema` (regenerated) and `pandas` (it describes the source's
column order and index). Attribute columns keep their source Arrow type and field metadata.
Both writers apply these rules from one implementation, `rust/src/geo_metadata.rs`.

### What reads which encoding

GeoArrow is GeoParquet 1.1's native encoding; readers that predate it see the coordinate
struct as an ordinary column.

| reader | `encoding="geoarrow"` (default) | `encoding="wkb"` |
|---|---|---|
| geopandas 1.1.4 | reads as geometry | reads as geometry |
| DuckDB 1.5.5 + [`duck_geoarrow`](https://duckdb.org/community_extensions/extensions/duck_geoarrow) | reads via `st_geomfromgeoarrow('polygon', geometry)` | reads as geometry |
| DuckDB 1.5.5 + `spatial` only | geometry arrives as `STRUCT(x, y)` | reads as geometry |
| GDAL 3.12.4 | rows read; `geometry` is listed as a plain field | reads as geometry |

GDAL 3.12.4 also treats native geometry written by GeoPandas as a plain field.
`packages/write/tests/test_third_party_readers.py` checks the readers in the table, including
exact geometry round trips for all six 2D native encodings with GeoPandas and DuckDB's
`duck_geoarrow` extension. The tests also read native coordinate columns with pandas and
decode them with `geoarrow-pyarrow`. The writer's dev extra installs GeoPandas. The tests skip
`duck_geoarrow` and GDAL when unavailable and run the GDAL check in a child process.

`@ready.net/co-geoparquet-layers` reads **`"geoarrow"` only**. `assertRenderableEncoding`
rejects a `"wkb"` manifest. Use `--encoding wkb` for consumers that require WKB geometry.

### One geometry span, both encodings

One byte range per row group, `byte_offset_geom` (int64) + `byte_length_geom` (int32),
plus `num_values` (int32):

- `"geoarrow"`: the span covers the `geometry` column's `x` leaf chunk followed
  immediately by its `y` leaf chunk. `byte_offset_geom` is x's `data_page_offset` and
  `byte_length_geom` is `x.total_compressed_size + y.total_compressed_size`. `num_values`
  is the Parquet `num_values` of each of those chunks (x and y always agree).
- `"wkb"`: the span covers the single binary `geometry` leaf chunk, and `num_values`
  equals `row_count`.

The span excludes `lod_level` and passthrough attribute columns. A reader that wants an
attribute widens its own fetch, using `header.attributes` (see "Attribute columns") or the
footer.

A reader must treat `lod_level` as **absent unless proven present**: on the footer-free
path it is unreadable, and on the footer path the file may not declare it. A reader takes
each row's level from the layer its row group is in; `packages/layers` never requests the
column.

### Splitting x from y inside the span

A GeoArrow reader decodes two leaf columns out of the one span, so it needs the boundary.
Parquet page headers are self-describing (a `PageHeader` carries `compressed_page_size`
and its page's value count), so the boundary is recoverable from the fetched bytes:

    pos = 0; seen = 0
    while seen < num_values:
        parse a PageHeader at `pos`       # thrift compact; header length is where it ends
        seen += page's num_values
        pos  += header_length + compressed_page_size
    # `byte_offset_geom + pos` is now the y leaf's data_page_offset

One walk per row group, over bytes already in hand. This is what `num_values` is for;
without it a reader must read the footer. A WKB reader has no split to do.

## Point and vertex output

`co-geoparquet` has two build pipelines, chosen by the input geometry's nesting depth.
Both write one row per feature.

- **`PointPipeline` (points, depth 0)**: `geometry: struct<x, y>` or `geometry: binary`,
  as in "Output encoding".
- **`GeometryPipeline` (lines and polygons, depth >= 1)**: the `geometry` column holds the
  feature's *full* geometry, nested as deep as the family needs (e.g.
  `list<struct<x, y>>` for a line, one more list level for a polygon's rings), or its WKB.

**LOD selects whole features, never individual vertices.** Every feature that appears at
a level appears complete. Per-vertex detail is recorded, not applied: the optional
`vertex_err` column lets a reader pick a tolerance at view time while the stored geometry
keeps every vertex.

The header's `kind: "geometry"` marks a line/polygon artifact. Its row groups are
byte-bounded and its manifest adds the `max_extent` field (see "Types").

### `max_extent`: readers MUST dilate the query box

A geometry layer's `hilbert_start` indexes each feature by the **centre** of its quantized
bounding box, so a feature's curve position says nothing about how far it reaches.
`max_extent` is one int64 per row group, in order-31 grid units: `max(bbox_width,
bbox_height)` over every feature in that row group.

**A reader that plans a viewport against a layer declaring `max_extent` MUST test each row
group against the query box dilated by at least that row group's own `max_extent`**
(clamping the dilated box to `[0, 2^31 - 1]` on each axis), not against the query box
itself. Skipping the dilation drops every feature whose centre is outside the viewport but
whose geometry crosses into it. Dilating by the full extent over-fetches slightly (half
the extent is the exact bound); that is the intended trade.

Dilating the whole layer by its largest `max_extent` also satisfies the rule but
over-fetches badly on line artifacts, where one long feature drags every nearby row group
into every plan. `@ready.net/co-geoparquet-layers` dilates per row group, rounding each
extent up to a power of two so a plan needs only a few distinct Hilbert decompositions.

Any on-screen row estimate a reader budgets with should use the UNDILATED query box: a row
group reached only by the dilation contributes at most the few features that cross in, and
charging it its dilated coverage stalls the LOD climb at street zoom.

Layers without the field (every point artifact) are planned against the undilated box.
`packages/layers/src/query.ts`'s `planView` is the reference implementation.

### `vertex_err`: per-vertex Douglas–Peucker importance

**Optional, off by default, lines and polygons only.** `co-geoparquet build --vertex-err`
(`vertex_err=True`) writes one extra column beside the geometry:

    vertex_err: list<element: uint8 not null>

One list per row, one value per vertex of that row's geometry. The manifest declares it two
ways: the header key `vertex_err`, and the per-row-group array `byte_length_verr` in
`header.fields`. Both are absent when the column is.

The structure behind it (van Oosterom's BLG-tree) is explained in
[BLG_TREE.md](https://github.com/ready/co-geoparquet/blob/master/docs/BLG_TREE.md); this
section specifies the bytes.

A point artifact never carries it. Asking for it on a point input is a warning and a no-op.
A **MultiPoint** input is refused, because it has the same Arrow shape as a LineString and
a column over it would look real and mean nothing.

#### What a value means

Each value is the vertex's Douglas–Peucker deviation: the perpendicular distance from the
chord DP selected it against, capped at its parent's deviation (`core/simplify.py`). The
cap makes `{v : err[v] >= t}` **ancestor-closed**: if a vertex is kept, so is its parent.
So thresholding at `t` yields exactly the vertex set Douglas–Peucker produces at tolerance
`t`, with deviation bounded by `t`.

Errors are in **order-31 grid units** (the quantized Web Mercator grid of Appendix A,
~18.7 mm at the equator), not degrees, so one tolerance means one distance everywhere.

#### The quantisation — a wire contract

    q(err) = 255                                        if err is not finite
           = clip(rint(8 * log2(1 + err_grid)), 0, 254)  otherwise

- **8 codes per octave**: tolerance resolution is `2^(1/8) - 1` ≈ 9 %.
- **0 means collinear.** `log2(1 + err)` puts an exactly collinear vertex on code 0.
- **254 is 2^31.75 grid units**, wider than the world, so the clamp is headroom. The widest
  span the grid can express, `2^31 - 1`, encodes as 248.
- **255 means "never drop".** A ring's or part's first and last vertex, and every vertex
  of a ring too short to have an interior (a 2-vertex line, a degenerate ring), encode
  255. A reader can tell a *mandatory* vertex from a merely large error.
- `rint` is **round-half-to-even**. A tie needs `8*log2(1+err)` to be exactly `k.5`, which
  no real error hits, so a reader that rounds half away from zero agrees on every value.

`{"encoding": "log2x8", "units": "grid"}` is the header value that names this scheme. A
reader that does not recognise the `encoding` string must not interpret the column.

#### Alignment

Values are in the geometry's **leaf-vertex order**: parts, then rings, then vertices, the
same order as the geometry's `x`/`y` leaves.

- the *n*-th value of row *r*'s `vertex_err` list is the error of the *n*-th vertex of row
  *r*'s geometry;
- flattened across a row group, value *i* of the `vertex_err` leaf is the vertex at index
  *i* of the `x`/`y` leaves.

Errors are computed **per ring or part**, not per feature: each ring gets its own DP pass,
so a hole's endpoints are 255 and thresholding never tears a ring open at its seam. A
ring's closing vertex duplicates its first, so both are 255.

**`num_values` is the count.** On a GeoArrow artifact the manifest's `num_values` is the
row group's vertex count, which is also the `vertex_err` leaf's value count. On a **WKB**
artifact `num_values` is the row count, so a WKB reader takes the vertex count from the
decoded geometry. The column is written and addressed the same way in both encodings.

#### Placement, and how a reader fetches it

`vertex_err` is written as the column **immediately before `geometry`**, so its chunk ends
exactly where the geometry span begins. That is why the manifest stores only a length:

    vertex_err chunk = [byte_offset_geom - byte_length_verr, byte_offset_geom)
    both together    = [byte_offset_geom - byte_length_verr,
                        byte_offset_geom + byte_length_geom)

One contiguous range fetches the geometry and its errors together. The writer asserts this
adjacency for every row group (`manifest/spans.py`'s `_verr_length`).

The column is **outside** `parquet_schema`. On the footer-free path a reader has its bytes
but not its schema, and needs the footer or a hand-written `list<uint8>` schema subtree to
decode them.

#### Reader recipe

**Only the manifest licenses reading this column.** A reader decides whether to read
`vertex_err` from the header key (and its `encoding`, and `byte_length_verr`), never from
the Parquet schema:

- the header is the only place the quantisation is stated. A column merely *named*
  `vertex_err` by another producer holds values on an undeclared scale, and thresholding
  them would silently drop real geometry;
- deciding from the file would give the same artifact different answers on the footer and
  footer-free paths.

So: no manifest, no read; a manifest without the key, or with an unrecognised `encoding`,
no read. Never a failure: un-thinned geometry is always correct. A **plain GeoParquet**
file (no manifest) is therefore read without simplification whatever its columns are
called; `packages/layers/src/plain.ts` is the reference implementation, and
[Plain GeoParquet](/guide/plain-geoparquet) documents what it means for the layer's
`simplify` prop.

To thin geometry to a tolerance of `t` grid units, keep every vertex whose code is at least
the code for `t`:

    threshold = round(8 * log2(1 + t))
    keep      = q >= threshold

`keep` is exactly Douglas–Peucker at tolerance `t`. Thresholds nest: a coarser tolerance's
kept set is a subset of a finer one's, so a reader can raise detail incrementally.

**Thin vertices, never features.** Which features are drawn is decided by the manifest's
layers. A reader must not drop a feature, part or ring because thresholding left it
degenerate: collapse such a ring to a minimal valid one (its highest-coded vertices plus
its closing vertex) and keep the feature count. `packages/layers/src/geoarrow.ts`'s
`simplifyBatch` is the reference implementation.

From screen pixels at a given zoom (256 px tiles, order-31 grid):

    t_grid = pixels * 2^31 / (256 * 2^zoom)

so one pixel at z13 is ~1,024 grid units (code ~80), and at z18 ~32 grid units (code ~40).

#### Feature-capped codes and `level_codes`

A line artifact built with `--selector stroke --vertex-err` gives every feature an
importance code on the same scale and caps the feature's vertices with it:

    vertex_err[v] = min(q(err[v]), feature_code)

The writer's feature code is its stroke's. Segments that continue each other through
their junctions are chained into a stroke, and

    feature_code = q(stroke_length_grid / 8)

the tolerance at which the stroke would be shorter than 8 pixels. Every segment of a stroke
carries the same code, endpoints included, so 255 no longer appears. The header marks this
with `vertex_err.feature_cap: true` and adds `level_codes`, the `[min, max]` feature code
of each layer. Layers are cut in descending code order, so ranges are non-increasing from
layer to layer; adjacent layers may share one boundary code.

With `feature_cap`, **a line may be hidden**, the one exception to "thin vertices, never
features": a line whose codes are all below the hiding threshold keeps no vertices instead
of collapsing to its two endpoints. The hiding threshold is

    q_hide = min(threshold, level_codes[0][0])

so no feature of layer 0 is ever hidden and the coarsest view cannot go blank. Without a
usable `level_codes` a reader hides nothing: `feature_cap` alone never licenses hiding.
`level_codes` is usable when `vertex_err.encoding` is `log2x8` and it holds one integer
pair per layer, each within `[0, 255]` with `min <= max`, maxima never rising from one
layer to the next; anything else is ignored, never an error. Rings are never hidden;
`feature_cap` applies to lines only. A hidden line stays a row with zero vertices, so the
feature count and every per-feature array are unchanged.

`level_codes` also says which layers a view needs. At threshold `qMin`, layer `L` holds a
feature that will be drawn only if `level_codes[L][1] >= qMin`, so a reader fetches layer
0 and every layer for which that holds. A reader with a byte budget may stop sooner, never
later. A reader that ignores `feature_cap` and `level_codes` still draws a correct picture,
with each stroke's capped endpoints kept as a 2-vertex floor.

#### What it costs

Roughly 0.4–1.2 bytes per vertex compressed. Building footprints are the worst case (about
10 % added to the Parquet), because almost every vertex is a 255 endpoint or a distinct
large corner value. Turning it on changes nothing else: same rows, same order, same
row-group boundaries, and the same manifest apart from shifted byte offsets.

## Streaming

Every build streams: `co_geoparquet.build()` reads the source in batches and orders it with
DuckDB's spilling external sort under `memory_limit` (spilling to `spill_dir`), so peak
memory stays bounded whatever the input size. See [Streaming](/guide/streaming).

- **Lines and polygons (`GeometryPipeline`)**: one DuckDB scan builds a small per-feature
  table (bbox centre and extent, vertex count, renderability; `lod.features_sql`); SQL
  over it assigns each feature's `lod_level` and Hilbert index; the source is joined back
  and streamed out `ORDER BY (lod_level, hilbert, feature_index)`; row groups close at
  `row_group_size` rows or `target_bytes` of geometry, whichever comes first, and never
  straddle an LOD level (`build/rowgroup.py`).
- **Points (`PointPipeline`)**: DuckDB quantizes and computes each row's Hilbert index as
  it reads, assigns levels in SQL (`lod.density_levels`), and streams the same spilling
  sort out. Point rows are fixed-width, so row groups are bounded by `row_group_size`
  alone, again never straddling a level.

Two builds of the same input differ only in the header key `parquet` (each build's own
companion filename). To compare manifests, decompress, split the magic, header length and
JSON header, compare the header excluding `parquet`, then compare the varint body
(`packages/write/tests/support/manifest_compare.py`). The Parquet files compare
byte-for-byte.

## Command line

Installing `packages/write` installs a `co-geoparquet` console script:

    co-geoparquet build INPUT.parquet OUTPUT.parquet [options]
    co-geoparquet inspect ARTIFACT.gpqm [--rows N]
    co-geoparquet embed-footer ARTIFACT.parquet [...]

`build` options are listed in [Creating artifacts](/guide/creating-artifacts#options) and
by `co-geoparquet build --help`. `inspect` prints a readable summary of a manifest;
`--rows` sets how many row groups to preview per layer (default 8). `embed-footer` adds the
supplied footer to the `.gpqm` beside each given Parquet file.

### Worked example

5,000 points in a WKB GeoParquet file with valid `geo` metadata:

    $ co-geoparquet build cities.parquet cities.co-geoparquet.parquet
    wrote cities.co-geoparquet.parquet
      rows            5,000
      levels          1
      parquet bytes   62,049
      manifest bytes  474
      seconds         0.01
    manifest: cities.co-geoparquet.gpqm

    $ co-geoparquet inspect cities.co-geoparquet.gpqm
    file          cities.co-geoparquet.gpqm
    format        GPQM3 (delta+varint)
    on disk       474 B gzipped
    layers        1
    row groups    1
    total rows    5,000
    encoding      geoarrow

    header:
      version            0.2
      order              31
      row_group_size     10000
      alpha              0.6
      targets            []
      rows               5000
      renderable_rows    5000
      parquet            cities.co-geoparquet.parquet
      encoding           geoarrow
      bbox               [-122.49815375278214, 32.6008047744658, -117.90010609040282, 37.99936538423509]
      geometry_types     ['Point']
      codec              zstd
      parquet_schema     4 elements, leaves: x DOUBLE, y DOUBLE
      fields             ['row_start', 'row_count', 'byte_offset_geom', 'byte_length_geom', 'num_values']

    -- layer L0: 1 row groups, 5,000 rows (rows 0..5,000, geoarrow, num_values)
       rg     0  hilbert_start 914,815,915,391,496,636  row_start          0  rows    5,000  geom 70+60,574  values    5,000
       end        hilbert_start 918,056,136,625,595,138  <- sentinel

`inspect` summarises `parquet_schema` to its leaf columns. `targets []` is the empty
ladder. All 5,000 points in this example belong to one level. `geom 70+60,574` is `byte_offset_geom + byte_length_geom`, one span over
both coordinate leaves, and `values 5,000` is `num_values`, equal to `row_count` because
each point contributes one coordinate.

## Adaptive line overview

The optional JSON header member `line_lod` describes a vertex budget for cumulative
line levels. It adds no per-row-group arrays to `header.fields`. GPQM3 layout 0.2,
the companion Parquet schema, and the existing row-group addressing apply.

| Member | Wire value |
|---|---|
| `overview_level` | Zero-based integer index into the manifest layers. |
| `cumulative_vertices` | One strictly increasing, positive, JavaScript-safe integer per layer. Each counts all renderable vertices through that level. The entry at `overview_level` is the vertex budget. |
| `vertex_grid` | Optional object with `size` equal to 16, 32, or 64, and `counts` containing one array per layer in manifest order. Each array has exactly `size × size` nonnegative safe integers and counts vertices in that layer alone. Its sum equals the increase in `cumulative_vertices` from the preceding layer (starting from zero). |

Cells are row-major from northwest to southeast across the header bbox. A cell
at column `x`, row `y` occupies index `y * size + x`. Quantize both the artifact
and viewport bounds to the order-31 Web Mercator grid. On each axis, use the
half-open interval from the inclusive minimum to one past the inclusive maximum.
Divide the artifact interval into `size` equal parts.

For each level, sum its cell counts weighted by the fraction of each cell inside
the viewport. Admit the finest prefix whose cumulative estimate is within the
vertex budget, always allowing L0. The row budget and optional stroke-code limit
can stop the plan earlier. With a valid policy and an absent or malformed grid,
estimate the visible count from `cumulative_vertices` times the viewport width
and height fractions of the projected artifact bounds, each capped at one.
An absent or malformed base policy, or an unavailable bbox, leaves level selection
to the ordinary row and stroke-code limits.

The writer sets `level_ratio` to JSON `null` for this ladder. Readers that ignore
`line_lod` can decode the same complete artifact.

## Array encoding

Each array is delta-encoded, then zigzag-encoded, then written as LEB128 varints:

    delta[0] = v[0];  delta[i] = v[i] - v[i-1]
    zigzag(d) = (d << 1) ^ (d >> 63)      # two's complement, 64-bit
    LEB128: low 7 bits per byte, high bit set while more bytes follow

Decoding accumulates: `acc += (v >> 1) ^ -(v & 1)`.

## Attribute columns

A manifest MAY address passthrough attribute columns, so a reader can fetch one without the
Parquet footer. This is optional: a manifest with no `attributes` key addresses none.

`header.attributes` lists the addressed columns in field order:

    "attributes": [
      {"name": "class",  "parquet_schema": [ ... ]},
      {"name": "height", "parquet_schema": [ ... ]}
    ]

Column `N` of that array is addressed by the per-row-group fields `byte_offset_attrN` and
`byte_length_attrN`. Field names carry the index, not the column name, because column
names are arbitrary user data.

Each entry's `parquet_schema` is that column's schema subtree, in the same form as the
top-level `parquet_schema` (element 0 is the root with `num_children` rewritten to 1).
Without it a reader would have the column's bytes but not its shape.

### The addressed range is the whole column chunk

    byte_offset_attrN = dictionary_page_offset   (when the chunk has one)
                        data_page_offset         (otherwise)
    byte_length_attrN = total_compressed_size    (counts the dictionary page either way)

`data_page_offset` alone is wrong for a dictionary-encoded column: it points past the
dictionary page that `total_compressed_size` still counts, so the range would miss the
dictionary and overrun into the next column. `co-geoparquet` writes with
`use_dictionary=False`, but a producer that enables dictionary encoding must follow this
rule.

### What is addressed, and what is not

**Only flat columns.** A nested column's Parquet `num_values` counts leaf values, not rows,
and the manifest carries no per-attribute value count. A reader takes an addressed
column's value count from `row_count`.

**Never addressed as attributes:** the geometry column (`byte_offset_geom` addresses it),
`vertex_err` (`byte_length_verr` addresses it), and `lod_level` (the layer index is the
level).

A reader that wants a column the manifest does not address MUST fall back to the footer.

## Types

Values decode as 64-bit signed integers, then narrow to the declared width. This table is
a wire contract.

| Field | Width | Present |
|---|---|---|
| `hilbert_start`, `row_start`, `byte_offset_geom` | int64 | always |
| `byte_length_geom`, `row_count`, `num_values` | int32 | always |
| `max_extent` | int64 | geometry (line/polygon) artifacts only |
| `byte_length_verr` | int32 | `--vertex-err` only |
| `byte_offset_attrN` | int64 | addressed attributes only |
| `byte_length_attrN` | int32 | addressed attributes only |

"int64" means the field must be *decoded* as a 64-bit signed integer, not that a reader must
hold it in a 64-bit type afterwards:

- **`hilbert_start` has no structural bound.** It is a 62-bit Hilbert index (Appendix A);
  real values reach ~10^18, far past 2^53 where doubles (JS `number`, Python `float`) lose
  integer precision. A reader MUST keep `hilbert_start` in a 64-bit-exact integer type
  (e.g. `bigint` in JS/TS, Python `int`) through every comparison and binary search.
  Narrowing it is a correctness bug: the row-group lookup depends on exact ordering.
- **Every other int64 field is bounded** and MAY be narrowed to a 53-bit-exact type (e.g.
  JS `number`) by a reader that either knows its data cannot approach the bound or checks
  it at decode time and fails loudly:
  - `row_start` is bounded by the companion Parquet's row count;
  - `byte_offset_geom` by its file size (2^53 bytes is over 9 petabytes);
  - `max_extent` by the grid: at most `2^31 - 1`.

`packages/layers/src/manifest.ts` is the reference implementation: `hilbert_start` decodes
into a `BigInt64Array` and is never narrowed; other known fields narrow through
`toSafeNumber`, which throws rather than rounding above `Number.MAX_SAFE_INTEGER`; an
unknown field name stays bigint.

## Other magics

| Magic | Format |
|---|---|
| `GPQM1\0\0\0` | Raw fixed-width arrays, no varints. Readers reject it (`decodeManifest` and `Manifest.read` both do). |
| `GPQM2\0\0\0` | A paged variant that no release wrote. No reader need accept it. |
| `GPQM3\0\0\0` | This document. |

The conformance fixtures in `../conformance/` are the executable form of this
specification.

---

# Appendix A — Hilbert index

## A.1 Grid and curve

Coordinates are projected to Web Mercator (latitude clamped to ±85.051129°) and quantized
to a 31-bit integer grid per axis, `SCALE = 2^31 - 1`:

    x = rint(clip(lon / 360 + 0.5, 0, 1) * SCALE)
    y = rint(clip(0.5 - ln(tan(pi/4 + lat_rad/2)) / (2*pi), 0, 1) * SCALE)

One grid step is about **18.7 mm** at the equator. The Hilbert index is computed on that
grid at **order 31**, giving a 62-bit value that fits `int64`. `core/quantize.py`
(`lonlat_to_xy`) and `core/hilbert.py` (`xy_to_hilbert`) are the reference
implementations; the writer computes the same index in DuckDB SQL (`cogp_hilbert` in
`lod.py`), tested against `core/hilbert.py`.

The order matters for deep zoom: a coarser index cannot tell row groups apart once a
viewport fits inside one cell. DuckDB's `ST_Hilbert`, for example, returns a 32-bit index
on a 65536 x 65536 grid (cells ~611 m wide), too coarse for this format.
