# GPQM3 — the manifest format

A gzip-compressed sidecar beside a Hilbert-sorted Parquet file. For each LOD layer it
records, per row group, which Hilbert range the rows cover and which byte range holds the
geometry column — so a reader can turn a viewport into HTTP range requests without
reading the Parquet footer.

**This document specifies manifest 0.2.** `header.fields` names the per-row-group arrays
a manifest carries, in order, so a reader learns the field set from the manifest itself
rather than from a version number, and a later layout can add a field without changing the
magic.

Numbers quoted below — manifest sizes, footer sizes, what a level holds — are measured on
the five published artifacts and recorded, with the commands that produce them, in
`docs/MEASUREMENTS.md`.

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
**n**. The trailing `hilbert_start` entry is a sentinel bounding the last row group: it is
this layer's largest Hilbert value plus one — **not** the next layer's first value, since
layers restart at low Hilbert and that would invert the final range.

The gzip container is written with `MTIME = 0` and no `FNAME`, so a manifest's bytes are a
pure function of its content: rebuilding identical content produces an identical file,
whatever it is called and whenever it is written.

## Header

JSON object. `fields` is required and names the per-row-group arrays that follow
`hilbert_start`, in order, which is how a new field is added without changing the magic.
A reader must use `header.fields` rather than assuming a fixed set.

Keys written by `co-geoparquet` 0.2:

| Key | Meaning | Written by |
|---|---|---|
| `version` | Manifest layout version, `"0.2"` | both |
| `order` | Hilbert curve order, always 31 | both |
| `fields` | Ordered names of the per-row-group arrays | both |
| `row_group_size` | Target rows per row group | both |
| `rows` | Total rows in the companion Parquet | both |
| `parquet` | Basename of the companion Parquet file | both |
| `encoding` | Geometry encoding of the companion Parquet: `"geoarrow"` (default) or `"wkb"` (see "Output encoding" below) | both |
| `lod_column` | `true` on an artifact whose companion Parquet carries the optional `lod_level` column (`lod_column=True` / `--lod-column`); absent otherwise, never `false`. Nothing in the read path needs it: the layer index is the level either way. It exists so a consumer can tell, without the footer, whether `WHERE lod_level <= 1` is available in a plain GeoParquet reader | both, `--lod-column` only |
| `vertex_err` | Present only on an artifact whose companion Parquet carries the optional `vertex_err` column (`vertex_err=True` / `--vertex-err`); absent otherwise, never `false`. The value is an object describing the quantisation — `{"encoding": "log2x8", "units": "grid"}`, plus `"feature_cap": true` on a stroke build — so a reader can decode the column without knowing which co-geoparquet version wrote it. When present, `fields` also carries `byte_length_verr`. See "`vertex_err`" below | geometry only, `--vertex-err` only |
| `level_codes` | `[[min, max], ...]`, one pair per layer in layer order: the range of feature importance codes in that layer. Written only with `vertex_err.feature_cap`. See "Feature-capped codes" below | geometry only, `--selector stroke --vertex-err` only |
| `attributes` | Present only on an artifact whose manifest addresses passthrough attribute columns (`--attribute-offsets`, on by default). A JSON array, one entry per addressed column, in the order their `byte_offset_attrN`/`byte_length_attrN` field pairs appear in `fields`. Each entry is `{"name": <column name>, "parquet_schema": [...]}`, the subtree copied verbatim out of the written file's footer in the same form as the top-level `parquet_schema`. Absent when nothing is addressed. See "Attribute columns" below | both |
| `alpha`, `targets` | LOD assignment parameters (the point pipeline's density quota; the geometry pipeline ranks by feature area, class or stroke and cuts at `level_bytes` instead) | points only |
| `renderable_rows` | Rows with valid geometry | points only |
| `kind` | `"geometry"` on geometry artifacts; absent on point artifacts | geometry only |
| `features` | Features written. One row per feature, so always equal to `rows`; kept as a distinct key so a consumer never has to assume that | geometry only |
| `renderable_features` | Features with renderable geometry, i.e. `>= 2` finite vertices | geometry only |
| `target_bytes` | Geometry-byte budget that closes a row group early (the vertex path's row groups are byte-bounded as well as row-bounded) | geometry only |
| `level_bytes` | Raw geometry-byte budget for L0 (16 bytes per vertex). With a fixed ratio, cumulative budgets grow as `level_bytes * level_ratio**L`. A count-based ladder records `null`. | geometry only |
| `level_ratio` | Fixed growth factor, or `null` for the adaptive line ladder. | geometry only |
| `line_lod` | Optional overview level, cumulative vertex counts, and optional local vertex grid. See [Adaptive line overview](#adaptive-line-overview). | adaptive stroke-ranked lines |

What that ladder produces, measured on the published artifacts (`docs/MEASUREMENTS.md`
§2): **LOD level 0 is 8 row groups and 1.6–1.9 MB of geometry** on every geometry-grain
artifact — 4,370 California buildings, 5,250 California road segments, 12,510 LA road
segments — because the cut is by bytes, not by count. On a point artifact, where the
ladder is `targets` and the unit is rows, L0 is the first `level_bytes / 16` rows —
131,072 at the default budget, a point being two float64. The two published point
artifacts were built at a 125,000-row rung, where L0 is 1.16 MB for 10.1M California
addresses and 0.67 MB for 125M Overture places. L0 is what a reader fetches for
any view of the whole extent, so it is the number that decides a first paint.

Added in 0.2, so a reader can decode geometry without the Parquet footer at all:

| Key | Meaning | Written by |
|---|---|---|
| `bbox` | `[west, south, east, north]` in lon/lat degrees, bounding the whole artifact's renderable rows. Also in the Parquet's `geo` file metadata, but having it here saves a footer read for four numbers on an initial fit-to-artifact | both |
| `geometry_types` | GeoParquet geometry family names present. Written by every pipeline, so a reader never has to special-case its absence; always `["Point"]` on a point artifact | both |
| `codec` | Parquet compression codec of the geometry column chunks, `"zstd"` for every artifact any `co-geoparquet` writer has produced. Recorded rather than assumed. Note the spelling: this is pyarrow's lowercase name, whereas Parquet's own thrift enum — and so `hyparquet`'s `CompressionCodec` — spells it `"ZSTD"` | both |
| `parquet_schema` | The geometry column's Parquet schema subtree (below) | both |

`parquet_schema` is a JSON array of Parquet `SchemaElement` objects in depth-first order,
**copied verbatim out of the written file's thrift footer** rather than reconstructed, so
declared nullability is exactly what the Parquet writer emitted. Element 0 is the file's
root group with `num_children` rewritten to `1`, so the array is a self-contained schema
tree that a reader can use directly as a `FileMetaData.schema`; the remaining elements are
the `geometry` column and its descendants. Keys per element, absent keys omitted:
`name`, `repetition_type` (`"REQUIRED"` / `"OPTIONAL"` / `"REPEATED"`), `type`
(`"DOUBLE"`, `"BYTE_ARRAY"`, …; present on leaves only), `num_children`,
`converted_type`, `logical_type`. Those names and spellings are `hyparquet`'s, which is
the reference reader. Costs ~300 B gzipped.

A GeoArrow point artifact's, in full:

    [{"name": "schema",   "repetition_type": "REQUIRED", "num_children": 1},
     {"name": "geometry", "repetition_type": "OPTIONAL", "num_children": 2},
     {"name": "x",        "repetition_type": "OPTIONAL", "type": "DOUBLE"},
     {"name": "y",        "repetition_type": "OPTIONAL", "type": "DOUBLE"}]

A WKB artifact's is two elements — the root and one `BYTE_ARRAY` leaf. A nested family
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

Note what is **not** there: any passthrough attribute column, and `lod_level`/`vertex_err`
on the artifacts that carry them at all. That is deliberate, and it is the same rule the
byte span follows — see "Output encoding" below. (`vertex_err` is the one column outside
`parquet_schema` that the manifest nonetheless addresses, via `byte_length_verr`; a reader
that wants to decode it needs the footer for its schema subtree, or a hand-written one —
see "`vertex_err`" below.)

"points" is `build/point_builder.py`; "geometry" is `build/geometry_builder.py`.

Readers MUST ignore unknown keys, such as the `layout` and `cell_order` an earlier
implementation wrote.

**A manifest missing any of these keys still works.** A manifest that omits one is not
rejected. The TypeScript reader (`packages/layers`) reads row groups through loaders.gl's
`ParquetSource`, and opens the Parquet with the supplied `footer` below when the manifest has
one; without it, `ParquetSource` reads the file's own footer, which costs that read and no
more. Which happened is reported by `COGeoParquetSource` as `getTelemetry().footerBytes` and
as `footerReason` in `getMetadata({ formatSpecificMetadata: true })`. Renders either way,
never silently.

### Supplied footer

Two more keys, written by every build and addable to an existing artifact with
`co-geoparquet embed-footer <artifact.parquet>`, let a reader open the companion Parquet
without reading its footer:

| Key | Meaning | Written by |
|---|---|---|
| `parquet_bytes` | The companion Parquet file's exact size in bytes | both |
| `footer` | Standard padded base64 of a **bare** thrift `FileMetaData` (no 4-byte length, no `PAR1`): the written file's own footer, trimmed as below | both |

A reader decodes `footer` and passes it, with `parquet_bytes`, to its Parquet reader — for
loaders.gl's `ParquetSource`, as `parquet.footer` and `parquet.fileByteLength` — so the
reader neither reads the footer nor probes for the header. A reader that also knows the
object's ETag can pass it as `parquet.objectVersion` and send no request at all before the
first row group; otherwise `ParquetSource` makes one one-byte request to learn it. The size
and ETag are what tie the footer to the bytes it describes: a replaced object fails as a
stale footer instead of being decoded against old offsets.

The trim, applied to the written file's footer by `manifest/footer.py`'s `trimmed_footer`:

- **Schema:** the root, with `num_children` rewritten, plus the top-level subtrees of the
  geometry column, `vertex_err` when the artifact has it, and every column named in
  `attributes`. Everything else is dropped — `lod_level` (the layer index is the level) and
  any column the manifest does not address. Original order is kept.
- **Row groups:** the same row groups in the same order, each with only the column chunks of
  the kept leaves, in schema order. Every value a reader needs to locate and decode pages —
  offsets, sizes, `num_values`, codec, encodings, the row group's own `num_rows` — is copied
  unchanged. Cleared: `statistics`, `encoding_stats`, `size_statistics`,
  `geospatial_statistics`, the bloom-filter location, the column/offset index locations, and
  `sorting_columns` (it indexes the full file's leaves).
- **`column_orders`:** trimmed to the kept leaves.
- **Key-value metadata:** `geo` only. `ARROW:schema` is dropped: it describes every column of
  the file, so beside a trimmed schema it would name columns the footer no longer has.
- Every other field, including any newer than the writer, is copied through. The bytes are a
  pure function of the file and the kept columns.

A reader asked for a column the trimmed footer does not describe must read the file's own
footer instead. Measured on the artifacts in `viewer/data`, the trimmed footer is 35–44 % of
the real one (`tx.parquet`: 53,395 of 120,193 B), statistics being most of the difference.

## A missing `encoding` key is significant

Every pipeline writes `encoding`. A point artifact whose header has no `encoding`
key at all, as opposed to a different value, describes the quantized `x: int32, y: int32`
column layout rather than the `geometry: struct<x: double, y: double>` layout below, and a
reader MUST treat it that way.

The exception is `parquet_schema`. It is the geometry column's own schema, so when the
header carries one a reader MAY take a group element there as GeoArrow and a `BYTE_ARRAY`
leaf as WKB, whatever the reason the `encoding` key is missing.
`packages/layers/src/layer-support.ts`'s `assertRenderableEncoding` is the reference
implementation of both halves.

A reader that wants certainty can check the companion Parquet's coordinate column types
directly: `int32` for the quantized layout, `double` for the current one.

## Output encoding

Point artifacts (`PointPipeline`, one row per point feature) are written as
real GeoParquet, in one of two encodings (`co_geoparquet.build(..., encoding=...)`,
`BuildConfig.encoding`, default `"geoarrow"`):

- **`"geoarrow"`** (default) — `geometry: struct<x: double, y: double>`, a GeoArrow-native
  point encoding, de-quantized back to lon/lat degrees. Its `x` and `y` leaf columns are
  written with Parquet's `BYTE_STREAM_SPLIT` encoding — the point pipelines only; the
  geometry pipeline never applies it, on either encoding, because it measured byte-identical
  with and without on nested geometry. Chosen by default because the renderer (deck.gl via
  `@geoarrow/deck.gl-layers`) reads it natively and it is smaller.
- **`"wkb"`** — `geometry: binary`, standard WKB. Exists for tooling that only reads plain
  WKB geometry (e.g. DuckDB's core `spatial` extension via `ST_GeometryType`); the
  GeoArrow form needs a GeoArrow-aware reader (e.g. the `duck_geoarrow` community
  extension's `ST_GeomFromGeoArrowPoint`).

Either way, the schema also carries:

- any other columns from the input GeoParquet, carried through unchanged.
- `lod_level: uint8` — the level of detail this row was assigned to — **only** when the
  artifact was built with `lod_column=True` (`co-geoparquet build --lod-column`). It is off by
  default, and the manifest header records `lod_column: true` when it is on.
- `vertex_err: list<uint8>` — per-vertex Douglas–Peucker importance — **only** on a
  line/polygon artifact built with `vertex_err=True` (`co-geoparquet build --vertex-err`), never on
  a point one. Also off by default; the header records the `vertex_err` key when it is on.
  See "`vertex_err`" below.

**Why the column is opt-in.** Nothing in this format reads it. The manifest's layer index
*is* the level (a row group never straddles one — see "One geometry span, both encodings"),
so a reader already knows the level of every row it fetched, and the geometry span
deliberately excludes the column. What is left is a column added to someone's data for a
consumer that may not exist — so it is written on request rather than by default. Ask for
it when a plain GeoParquet reader should be able to filter by level (`WHERE lod_level <=
1`); that is the one thing the manifest cannot give a tool that does not read manifests.

Turning it on changes nothing else: same rows in the same order, the same row-group
boundaries (the level decides both, from the sort itself, in either mode), and the same
manifest apart from the byte offsets the extra column chunk shifts. Measured on the 5M-point
`viewer/data/tx.parquet`: 47,483,050 B without the column, 47,558,256 B with — 0.16%.
`conformance/fixtures/points_geoarrow` and `points_geoarrow_lodcol` are the same input
built both ways, and pin exactly that difference.

The file also carries GeoParquet 1.1 `geo` file metadata (`version: "1.1.0"`,
`primary_column: "geometry"`, `columns.geometry.encoding: "point"`/`"linestring"`/`"polygon"`
for GeoArrow, or `"WKB"`), which is what makes the output readable as GeoParquet by other
tools and not just by `co-geoparquet`. There is no `crs` key in this metadata: per the
GeoParquet spec an absent `crs` defaults to OGC:CRS84, which matches what the pipeline
actually produces.

### What reads which encoding

`encoding="geoarrow"` is the default. It is GeoParquet 1.1's **native** encoding, and reader
support for it is not yet universal — GeoParquet 1.0 defined only WKB, so a reader that
predates 1.1's optional native encodings sees the coordinate struct as an ordinary column.
Measured directly, on artifacts this writer produced:

| reader | `encoding="geoarrow"` (default) | `encoding="wkb"` |
|---|---|---|
| geopandas 1.1.4 | reads as geometry | reads as geometry |
| DuckDB 1.5.5 + [`duck_geoarrow`](https://duckdb.org/community_extensions/extensions/duck_geoarrow) | reads via `st_geomfromgeoarrow('polygon', geometry)` | reads as geometry |
| DuckDB 1.5.5 + `spatial` only | geometry arrives as `STRUCT(x, y)` | reads as geometry |
| GDAL 3.12.4 | rows read; `geometry` is listed as a plain field | reads as geometry |

Values are identical whichever path reads them: 3,000 polygons total `0.002267500` in area
and 2,000 linestrings total `39.350972734` in length through DuckDB, both matching shapely
over the same source.

GDAL's behaviour here is not specific to this writer — a file geopandas itself writes with
`geometry_encoding="geoarrow"` reports the same `geometry_type=None` through GDAL 3.12.4, so
it is that driver's support for the native encodings, not the file.

Not in that table, because it is this repository's own reader rather than a third party:
`@ready.net/co-geoparquet-layers` reads **`"geoarrow"` only**. `layer-support.ts`'s
`assertRenderableEncoding` refuses a `"wkb"` header rather than fetching bytes it would
render as nothing, since `@geoarrow/deck.gl-geoarrow` recognises the six `geoarrow.*`
extension names and has no WKB path.

Build with `--encoding wkb` when the artifact must be opened by whatever a consumer already
has, and GeoArrow for anything those layers will draw; the manifest, the LOD ladder and the
byte ranges are identical either way, and `conformance/fixtures/points_wkb` pins that the
field set does not change with the encoding.
`packages/write/tests/test_third_party_readers.py` is this table, as tests: each row builds an
artifact and reads it back with that reader, checking the values rather than only that the read
succeeded. The DuckDB rows always run; geopandas and GDAL skip when the package is absent, and
the GDAL check runs in a child process (its Parquet driver and `duckdb` cannot share one).

### One geometry span, both encodings

**The manifest's column model is the same for both encodings.** One byte range per row
group, `byte_offset_geom` (int64) + `byte_length_geom` (int32), plus `num_values` (int32):

- `"geoarrow"` — the span covers the `geometry` struct's `x` leaf chunk followed
  immediately by its `y` leaf chunk. pyarrow writes them adjacently within a row group, so
  `byte_offset_geom` is x's `data_page_offset` and `byte_length_geom` is
  `x.total_compressed_size + y.total_compressed_size`. `num_values` is the Parquet
  `num_values` of each of those chunks — x and y agree by construction, being two children
  of one struct filled from the same rows.
- `"wkb"` — the span covers the single binary `geometry` leaf chunk, and `num_values`
  equals `row_count`.

**The span deliberately excludes `lod_level`,** on the artifacts that have that column at
all. It has to: the manifest's layer index *is* the LOD level (a row group never straddles
a level), so a reader that fetched and decoded `lod_level` would be paying for a constant
it already knows. That is also why the column is opt-in in the writer (see "Output
encoding"): a column no reader of this format reads is not worth adding to someone's data
by default, and the level survives its absence untouched — the layer says it. Passthrough
attribute columns are outside the span for a related reason: a reader that wants one widens
its own fetch, and needs the footer (or its own arithmetic) to place it.

A reader must therefore treat `lod_level` as **absent unless proven present**: on the
footer-free path it is unreadable by construction, and on the footer path the file may
simply not declare it. `packages/layers` never asks for it on either path — its
`DEFAULT_COLUMNS` is `["geometry"]` alone — and fills each batch's level from the layer the
row group was found in, which is the same value the column would have carried.

### Splitting x from y inside the span

The span is one range; a GeoArrow reader decodes two leaf columns out of it, so it needs
the boundary. Parquet page headers are self-describing thrift structs — a `PageHeader`
carries `compressed_page_size` and, in its data-page header, that page's value count — so
the boundary is recoverable from bytes the reader has already fetched:

    pos = 0; seen = 0
    while seen < num_values:
        parse a PageHeader at `pos`       # thrift compact; header length is where it ends
        seen += page's num_values
        pos  += header_length + compressed_page_size
    # `byte_offset_geom + pos` is now the y leaf's data_page_offset

One walk per row group, over bytes already in hand, no extra request. This is what
`num_values` exists for; without it the reader cannot know when x's pages have run out,
and must read the footer instead. `packages/write/tests/test_manifest_02.py`'s
`test_the_page_walk_finds_the_x_y_boundary_inside_the_span` runs exactly this loop against
real artifacts and asserts it lands on y's `data_page_offset` — including on a polygon
artifact, where x's chunk spans several pages.

A WKB reader has no split to do: one leaf, one chunk, `num_values == row_count`.

A GeoArrow artifact's Parquet bytes and manifest are unaffected by the `encoding`
parameter's existence.

Geometry artifacts (`GeometryPipeline`, lines and polygons) are also real GeoParquet, in
either encoding — see "Point and vertex output" below.

**All four grain x encoding combinations — {point, line/polygon} x {geoarrow, wkb} —
produce valid GeoParquet.**

## Point and vertex output

`co-geoparquet` has two build pipelines, chosen by the input geometry's nesting depth.
**Both write one row per feature and both produce valid GeoParquet.**

- **`PointPipeline` (points, depth 0)** — one row per feature. Output is the
  `geometry: struct<x, y>` (geoarrow) or `geometry: binary` (wkb) + `geo` metadata layout
  described in "Output encoding" above.
- **`GeometryPipeline` (lines and polygons, depth >= 1)** — also one row per feature. The
  `geometry` column carries the feature's *full* geometry, GeoArrow-native and nested to
  whatever depth the family needs (e.g. `list<struct<x, y>>` for a line, one more list
  level for a polygon's rings), or its WKB conversion when `encoding="wkb"`. Alongside it:
  any passthrough attribute columns from the input, plus `lod_level: uint8` if the build
  asked for it (`--lod-column`; off by default, exactly as for points) and
  `vertex_err: list<uint8>` if it asked for that (`--vertex-err`; off by default, and
  available on this pipeline only). The `geo` file
  metadata's `columns.geometry.encoding` is the lowercase GeoParquet family name (e.g.
  `"polygon"`) for the geoarrow case, or `"WKB"` for the wkb case. `io/writer.py`'s
  `geo_metadata` is where both are written.

**LOD selects whole features, never individual vertices.** A level says which features
render at a given zoom; every feature that appears at a level appears complete. Chunking a
feature's vertices across rows by detail would cost the artifact its validity, because
GeoParquet has no way to say "these rows are one polygon at increasing detail".

Per-vertex detail is therefore recorded, not applied. The opt-in `vertex_err` column
carries each vertex's Douglas-Peucker importance beside the geometry, so a reader picks a
tolerance at view time while the stored geometry keeps every vertex in drawing order.

The manifest's `kind: "geometry"` header key still distinguishes a line/polygon-grain
artifact from a point-grain one (row-group planning and the manifest's field set differ —
byte-bounded row groups and a `max_extent`/dilated-extent field for geometry artifacts, described
below and in "Types"). Check `kind` to know which column layout to expect, not whether the
file is GeoParquet — every artifact is.

### `max_extent`: readers MUST dilate the query box

A geometry layer's `hilbert_start` breakpoints index each feature by the **centre** of
its quantized bounding box, not by the box itself, so the curve position of a large
polygon says nothing about how far it reaches. `max_extent` is what closes that gap: one
int64 per row group, in order-31 grid units, holding `max(bbox_width, bbox_height)` over
every feature in that row group (the `ext` column of `lod.py`'s `features_sql`).
Storing the
per-row-group bounding box instead would cost +72% on the manifest against this field's
+17% — the four-vs-one array trade recorded in `manifest/format.py` — and the cheaper half
of that trade only works if the reader does its part.

**A reader that plans a viewport against a layer declaring `max_extent` MUST test each
row group against the query box dilated by at least that row group's own `max_extent`**
(clamping the dilated box to the grid's `[0, 2^31 - 1]` on each axis), not against the
query box itself. Dilating the whole layer by its maximum `max_extent` satisfies this but
over-fetches badly on line artifacts, where one kilometre-scale feature then drags every
row group near the viewport into every plan; `@ready.net/co-geoparquet-layers` dilates per row group,
rounding each extent up to a power of two so a plan needs only a handful of distinct
Hilbert decompositions. Any on-screen row estimate a reader budgets with should come from
the UNDILATED query box: a row group reached only by the dilation contributes at most the
few features that cross in from outside, and charging it its dilated coverage instead
stalls the LOD climb at street zoom. Skipping the dilation silently drops every feature whose centroid falls outside the
viewport but whose geometry crosses into it — which is most large features at the edge of
the screen. Dilating by the full extent over-fetches slightly (the centre is the bbox
centre, so half the extent is the exact bound); over-fetch is the intended price of the
field, a miss is a rendering bug. Layers without the field — every point artifact — are
planned against the undilated box: a point has no extent to stick out by.
`packages/layers/src/query.ts`'s `planView` is the reference implementation.

### `vertex_err`: per-vertex Douglas–Peucker importance

**Optional, off by default, lines and polygons only.** `co-geoparquet build --vertex-err`
(`vertex_err=True`) writes one extra Parquet column beside the geometry —

    vertex_err: list<element: uint8 not null>

— one list per row, one value per vertex of that row's geometry. Its presence is declared
two ways in the manifest: the header key `vertex_err`, and the extra per-row-group array
`byte_length_verr` in `header.fields`. Both are absent when the column is.

The structure the column is a flattening of — van Oosterom's BLG-tree, why an
ancestor-capped Douglas–Peucker deviation is the one number a reader can threshold, and what
the alternatives (a per-zoom vertex pyramid, a stored simplified geometry per level) would
have cost instead — is written up in [BLG_TREE.md](https://github.com/ready/co-geoparquet/blob/master/docs/BLG_TREE.md); this section specifies the
bytes.

A point artifact never carries it: a point *is* its own geometry, so there is no chord it
could deviate from. Asking for it on a point input is a warning and a no-op, not an error.
A **MultiPoint** input is refused outright rather than warned about — it has the same Arrow
shape as a LineString, so a silently-written column over it would be indistinguishable from
a real one and mean nothing.

#### What a value means

Each value is the vertex's Douglas–Peucker deviation — the perpendicular distance from the
chord that DP selected it against, capped at its parent's deviation, i.e. exactly the
BLG-tree of van Oosterom 1990 flattened into an array (`core/simplify.py`). The cap is what
makes `{v : err[v] >= t}` **ancestor-closed**: if a vertex is kept, so is its parent. That
is the property the whole column rests on — thresholding the array at `t` yields precisely
the vertex set Douglas–Peucker would produce at tolerance `t`, and bounds the resulting
deviation by `t`.

Errors are measured in **order-31 grid units** — the quantized Web Mercator grid of
`core/quantize.py`, ~18.7 mm at the equator — not in degrees. A degree of longitude is
~111 km at the equator and ~50 km in Anchorage, so a degree-space error would make a
reader's single tolerance mean a different distance in every part of the world. Grid units
make one tolerance mean one thing everywhere.

#### The quantisation — a wire contract

    q(err) = 255                                        if err is not finite
           = clip(rint(8 * log2(1 + err_grid)), 0, 254)  otherwise

- **8 codes per octave**, so the resolution of a tolerance is `2^(1/8) - 1` ≈ **9 %** —
  finer than any zoom step a reader picks a tolerance for.
- **0 means collinear.** `log2(1 + err)` rather than `log2(err)` so that an exactly
  collinear vertex lands on code 0 instead of negative infinity.
- **254 is 2^31.75 grid units** — wider than the whole world, so the clamp is headroom
  rather than a live ceiling. The widest span the grid can express, `2^31 - 1`, encodes as
  248.
- **255 is reserved for "never drop".** `vertex_errors` returns `+inf` for a ring's first
  and last vertex, and for every vertex of a ring too short to have an interior (a
  2-vertex line, a degenerate ring), so those all encode 255. Keeping 255 distinct from 254
  is what lets a reader tell a *mandatory* vertex from a merely enormous error.
- `rint` is **round-half-to-even**. The tie is unreachable for any real error (it needs
  `8*log2(1+err)` to be exactly `k.5`), so a reader that rounds half away from zero when
  converting its own tolerance agrees with this writer on every value it will ever meet.

`{"encoding": "log2x8", "units": "grid"}` is the header key that names this scheme. A
reader that does not recognise the `encoding` string must not interpret the column.

#### Alignment

Values are in the geometry's own **leaf-vertex order**: parts, then rings, then vertices —
the order a reader gets by flattening the GeoArrow nesting all the way down, which is the
same order the geometry column's `x`/`y` leaves are already in. So the alignment needs no
extra structure at all:

- the *n*-th value of row *r*'s `vertex_err` list is the error of the *n*-th vertex of row
  *r*'s geometry;
- flattened across a row group, value *i* of the `vertex_err` leaf is the vertex at index
  *i* of the `x`/`y` leaves.

Errors are computed **per ring or part**, not per feature: each of a polygon's rings gets
its own DP pass, so a hole's endpoints are 255 in their own right and thresholding never
tears a ring open at its seam. A ring's closing vertex duplicates its first, so both are
255.

**`num_values` is already the count.** On a GeoArrow artifact the manifest's `num_values`
is the geometry leaf's value count, i.e. the row group's vertex count — which is exactly
the `vertex_err` leaf's value count too. No separate count array is written or needed. (On
a **WKB** artifact `num_values` is the row count instead — one binary value per row — so a
WKB reader takes the vertex count from the decoded geometry, not from the manifest. The
column itself is written and addressed identically either way.)

#### Placement, and how a reader fetches it

`vertex_err` is written as the column **immediately before `geometry`**, so its chunk ends
exactly where the geometry span begins. That is why the manifest stores only a length:

    vertex_err chunk = [byte_offset_geom - byte_length_verr, byte_offset_geom)
    both together    = [byte_offset_geom - byte_length_verr,
                        byte_offset_geom + byte_length_geom)

One contiguous range fetches the geometry and its per-vertex errors together. The writer
asserts the adjacency for every row group in every manifest layer rather than trusting it
(`manifest/spans.py`'s `_verr_length`), the same way it asserts that the `x` and `y` leaf chunks
are adjacent.

The column is **outside** `parquet_schema`, which declares the geometry subtree alone. A
reader on the footer-free path therefore has the column's *bytes* but not its schema; it
needs the Parquet footer, or a hand-written schema subtree for a `list<uint8>`, to decode
them. That is the deliberate trade: `parquet_schema` stays the geometry's, and the ~300 B
it costs does not grow with optional columns.

#### Reader recipe

**The manifest is what licenses reading this column — nothing else.** A reader must decide
whether to read `vertex_err` from the header key alone (and its `encoding`, and the
per-row-group `byte_length_verr` that locates the bytes), never from the Parquet schema. Two
reasons, and the second is the one that bites:

- the header is the only place the QUANTISATION is stated. A column merely *named*
  `vertex_err` — written by another producer, a later co-geoparquet with a different encoding, or a
  user's own pipeline — holds values on a scale nobody declared, and thresholding those
  against the recipe below drops real geometry at a tolerance nobody chose. That is a wrong
  picture, not an error, so it is not self-correcting. A reader that does not recognise the
  `encoding` string must not interpret the column;
- a reader that asked the file instead would give the same artifact different answers
  depending on which read path it happened to take — the footer path reading the column and
  the footer-free path not, or the reverse.

So: no manifest, no read. A manifest without the key, or with an unrecognised `encoding`,
also no read. Never a failure, in any of those cases — un-thinned geometry is always a
correct answer, and the column's absence is a documented no-op. This is why a **plain
GeoParquet** file (one with no companion manifest at all) is read with no simplification
whatever its columns are called; `packages/layers/src/plain.ts` is the reference
implementation of that path, and `docs/guide/plain-geoparquet.md` documents what it means
for the layer's `simplify` prop.

To thin geometry to a tolerance of `t` grid units, keep every vertex whose code is at
least the code for `t`:

    threshold = round(8 * log2(1 + t))
    keep      = q >= threshold

Because the underlying errors are ancestor-monotone, `keep` is exactly Douglas–Peucker at
tolerance `t`. Thresholds are nested: a coarser tolerance's kept set is always a subset of
a finer one's, so a reader can raise detail incrementally without recomputing.

**Thin vertices, never features.** Which features are drawn is the LOD ladder's decision,
already made and recorded in the manifest's layers; this column says only how many vertices
each of them needs. So a reader must not drop a feature, part or ring because thresholding
left it degenerate — at a zoom where a building footprint is a fraction of a pixel, `keep`
is just the two 255 endpoints of every ring, and a reader that dropped those rings would
empty a whole-artifact view of geometry the ladder had chosen. Collapse such a ring to a
minimal valid one instead (its highest-coded vertices plus its closing vertex) and leave the
feature count alone. `packages/layers/src/geoarrow.ts`'s `simplifyBatch` is the reference
implementation.

From screen pixels at a given zoom (256 px tiles, order-31 grid):

    t_grid = pixels * 2^31 / (256 * 2^zoom)

so one pixel at z13 is ~1,024 grid units (code ~80), and at z18 ~32 grid units (code ~40).

#### Feature-capped codes and `level_codes`

A line artifact built with `--selector stroke --vertex-err` gives every feature an
importance code on the same scale and caps the feature's vertices with it:

    vertex_err[v] = min(q(err[v]), feature_code)

The writer's feature code is its stroke's: segments that continue each other through their
junctions are chained into a stroke, and

    feature_code = q(stroke_length_grid / 8)

the tolerance at which the stroke would be shorter than 8 pixels. Every segment of a stroke
carries the same code, endpoints included, so 255 no longer appears. The header marks this
with `vertex_err.feature_cap: true` and adds `level_codes`, the `[min, max]` feature code
of each layer. Layers are cut in descending code order, so ranges are non-increasing from
layer to layer; adjacent layers may share one boundary code.

With `feature_cap`, **a line may be hidden.** This is the one exception to "thin vertices,
never features" above, and it is what keeps a stroke whole: a line all of whose codes are
below the hiding threshold keeps no vertices, instead of collapsing to its two endpoints.
The hiding threshold is

    q_hide = min(threshold, level_codes[0][0])

so no feature of layer 0 is ever hidden and the coarsest view cannot go blank. Without a
usable `level_codes` there is no such guard, so a reader hides nothing: `feature_cap` alone
never licenses hiding. `level_codes` is usable when `vertex_err.encoding` is `log2x8` and it
holds one integer pair per layer, each within `[0, 255]` with `min <= max`, maxima never
rising from one layer to the next; anything else is ignored, never an error. Rings are
never hidden; `feature_cap` applies to lines only. A hidden line stays a row with zero
vertices, so the feature count and every per-feature array are unchanged.

`level_codes` also says which layers a view needs. At threshold `qMin`, layer `L` holds
a feature that will be drawn only if `level_codes[L][1] >= qMin`, so a reader fetches layer
0 and every layer for which that holds. A reader with a byte budget may stop sooner, never
later: a budget can make the picture coarser, and what it leaves out are the lowest-coded
strokes. A reader that ignores `feature_cap` and `level_codes` still draws a correct
picture, just with each stroke's capped endpoints kept as a 2-vertex floor.

#### What it costs

~**1.2 bytes per vertex compressed** on real data: 1,463,257 B of `vertex_err` chunks over
1,256,780 vertices for a 100,000-feature Los Angeles buildings artifact, which is **+10.4 %**
on that artifact's Parquet (14,216,799 B → 15,687,876 B) and +9.1 % on its manifest
(1,987 B → 2,167 B). Sparser geometry compresses better — 0.37 B/vertex on
`viewer/data/lines.parquet` and 0.43 B/vertex on `viewer/data/polygons.parquet`, where
successive vertices' codes correlate. Building footprints are the worst case: almost every
vertex is either a 255 endpoint or a distinct large corner value, so there is little for
zstd to find. That cost is why it is opt-in: an artifact that will never be read with
simplification on should not pay 10 % of its Parquet for a column nobody thresholds.

Turning it on changes nothing else about the artifact: same rows in the same order, the
same row-group boundaries, and the same manifest apart from the byte offsets the extra
column chunk shifts — `conformance/fixtures/polygon_geoarrow` and
`polygon_geoarrow_verr` are the same 300 polygons built both ways, and pin exactly that
difference.


## Streaming

Every build streams: `co_geoparquet.build()` reads the source in batches and orders it
through DuckDB's spilling external sort, never holding the whole input table (or a
Hilbert-sorted copy of it) in memory at once. Measured on real line/polygon data during
this pipeline's prototyping (docs/MEASUREMENTS.md, "Older measurements"): a naive
whole-table approach costs ~2,667 bytes/feature marginal, which extrapolates to ~43 GB for
California's 16.1M building footprints — well past what fits in memory on an ordinary
machine. Streaming instead bounds peak memory under an explicit `memory_limit`
regardless of input size.

Two manifests of the same content are the same bytes: `Manifest.write` gzips with
`MTIME = 0` and no `FNAME`, so the container contributes nothing. What legitimately
differs between two independent builds of the same input is one
*header* key, `parquet`, which records each build's own companion filename. So compare
semantically — decompress, split the 8-byte magic, the `uint32` header length and the
JSON header, compare the header field-by-field excluding that key, then the varint body.
`packages/write/tests/support/manifest_compare.py` is that comparison; the Parquet files
themselves have no container fields and *are* compared byte-for-byte.

**The two pipelines stream differently**, because their per-feature cost differs:

- **Lines and polygons (`GeometryPipeline`, `build/geometry_builder.py`)** — a four-stage path:
  1. **Per-feature table** (`lod.features_sql`, built by `build/stages.py`'s `scan_features`)
     — a single DuckDB scan producing one small row per feature (`feature_index`, `lod_input`,
     quantized bbox center/extent, vertex count, `renderable`), computed via `ST_Area`/`ST_XMin`/etc. inside
     the scan, without decoding any feature's full geometry into Python.
  2. **LOD + Hilbert assignment** (`assign_levels` / `lod.assign`) — DuckDB SQL over that
     table in the same connection (no per-feature array reaches Python), assigning
     `lod_level` and a Hilbert index per feature.
  3. **Spilling sort** (`stream_sorted`) — joins the assignment back to the source on
     `feature_index` and streams `ORDER BY (lod_level, hilbert, feature_index)` out via DuckDB's spilling
     external sort under `memory_limit`/`temp_directory`.
  4. **Streaming write** — row-grouped by `build/rowgroup.py`'s byte-bounded planner: a row
     group closes at whichever comes first, `row_group_size` rows or `target_bytes` of
     accumulated geometry, and never straddles an LOD level — because geometry rows are not
     fixed-width the way point rows are.

  Measured marginal cost falls as input grows, unlike the flat naive whole-table cost
  above: 1,461 -> 870 -> 638 bytes/feature at 100k -> 400k -> 800k features. Spilling
  itself was verified on the full 2,957,071-row LA buildings file: it spills 300-660 MB
  of temp files under a 600 MB-1 GB `memory_limit` and completes.

- **Points (`PointPipeline`, `build/point_builder.py`)** — simpler, because a point's cost is
  fixed-width and small. DuckDB quantizes lon/lat and computes each row's Hilbert index as
  it reads the source (`PointSource`), so no copy of the input is written.
  `PointBuilder` then runs LOD assignment in SQL (`lod.density_levels`) on the same
  connection, and DuckDB performs the same spilling `ORDER BY` as above, streamed
  out via `to_arrow_reader` and row-grouped by row count alone (`row_group_size`) — point
  rows are fixed-width, so `build/rowgroup.py`'s cutter runs with no byte budget on
  this path.

## Command line

Installing `packages/write` (`pip install -e "packages/write[dev]"`) installs a `co-geoparquet`
console script (`packages/write/src/co_geoparquet/cli.py`, wired via `[project.scripts]` in
`packages/write/pyproject.toml`).

    co-geoparquet build INPUT.parquet OUTPUT.parquet [options]
    co-geoparquet inspect ARTIFACT.gpqm

`co-geoparquet build --help`:

    usage: co-geoparquet build [-h] [--manifest MANIFEST]
                               [--encoding {geoarrow,wkb}] [--lod-column]
                               [--vertex-err] [--row-group-size N] [--threads N]
                               [--memory-limit SIZE] [--target-bytes N]
                               [--selector {area,class,stroke}]
                               [--class-order A,B,C] [--feature-levels N]
                               [--level-bytes N] [--level-ratio N]
                               [--attribute-offsets A,B|none] [--batch-size N]
                               [--targets N,N,...] [--alpha F] [--batch-rows N]
                               [--spill-dir DIR]
                               input output

    positional arguments:
      input                 source GeoParquet file
      output                output Parquet path

    options:
      -h, --help            show this help message and exit
      --manifest MANIFEST   manifest output path (default: OUTPUT with its suffix
                            replaced by .gpqm)
      --encoding {geoarrow,wkb}
                            geometry encoding to write (default: geoarrow)
      --lod-column          also write the per-row lod_level column into the
                            output Parquet (default: off — the manifest's layer
                            index is the level, so no co-geoparquet reader reads
                            it; turn it on for LOD filtering in a plain GeoParquet
                            reader)
      --vertex-err          [lines/polygons] also write the per-vertex vertex_err
                            column - each vertex's Douglas-Peucker importance as a
                            log-quantised byte, in order-31 grid units, aligned
                            with the geometry's vertices (default: off). Ignored
                            with a warning on a point input, which has no vertex
                            error to record
      --row-group-size N    rows per Parquet row group within one LOD level
                            (default: 10000)
      --threads N           DuckDB worker threads (default: 10)
      --memory-limit SIZE   DuckDB memory limit, e.g. 24GB (default: 24GB)
      --target-bytes N      [lines/polygons] byte budget per row group before it
                            closes (default: 262144)
      --selector {area,class,stroke}
                            [lines/polygons] feature LOD selector (default: stroke
                            for lines, area for polygons)
      --class-order A,B,C   [lines/polygons] comma-separated values of the input's
                            `class` column, coarsest first; required with
                            --selector=class. With the stroke selector (lines'
                            default) it ranks strokes by class before length and
                            chains segments only within one class
      --feature-levels N    [lines/polygons] number of budgeted LOD levels before
                            the remainder level (default: as many as the data
                            needs; 4 with --level-bytes none)
      --level-bytes N       [lines/polygons] cumulative geometry-byte budget for
                            LOD level 0, the first paint a reader always fetches;
                            each level above gets --level-ratio times more
                            (default: 2097152). 0 or 'none' selects the older
                            count-based ladder instead
      --level-ratio N       [lines/polygons] factor between consecutive LOD
                            levels' byte budgets (default: 4)
      --attribute-offsets A,B|none
                            passthrough columns whose byte ranges the manifest
                            addresses, so a reader can fetch them without reading
                            the Parquet footer (default: every eligible column;
                            'none' disables). Each column grows the manifest by
                            about a fifth, so narrow this on a wide input
      --batch-size N        [lines/polygons] rows per streamed batch (default:
                            100000)
      --targets N,N,...     [points] comma-separated cumulative row-count ladder
                            for LOD levels, e.g. 1000,5000,20000 (default: a
                            built-in ladder)
      --alpha F             [points] density/rank blend for LOD assignment, 0..1
                            (default: 0.6)
      --batch-rows N        [points] rows per streamed batch (default: 200000)
      --spill-dir DIR       directory DuckDB spills its sort to when it outgrows
                            --memory-limit (default: its own temporary directory)

`co-geoparquet inspect --help`:

    usage: co-geoparquet inspect [-h] [--rows N] manifest

    positional arguments:
      manifest    path to a .gpqm manifest file

    options:
      -h, --help  show this help message and exit
      --rows N    row groups to preview per layer (default: 8)

### Worked example

The input is a small GeoParquet file: 5,000 synthetic points, numpy with a fixed seed, WKB
geometry plus valid `geo` file metadata. `co-geoparquet build` on it:

    $ co-geoparquet build cities.parquet cities.co-geoparquet.parquet
    wrote cities.co-geoparquet.parquet
      rows            5,000
      levels          1
      parquet bytes   62,049
      manifest bytes  474
      seconds         0.01
    manifest: cities.co-geoparquet.gpqm

`co-geoparquet inspect` on the resulting manifest:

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

`inspect` prints `parquet_schema` summarised to its leaf columns; the full element list is
in the JSON header. `targets []` is the empty ladder: 5,000 points is under the first rung
(`level_bytes / 16` = 131,072), so one level holds everything and there is nothing to cut. `geom 70+60,574` is `byte_offset_geom + byte_length_geom` — one span
over both coordinate leaves — and `values 5,000` is `num_values`, equal to `row_count`
because each point contributes one coordinate.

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

A manifest MAY address passthrough attribute columns, so a reader that wants one does not
have to read the Parquet footer to find its bytes. This is optional and additive: a manifest
with no `attributes` key describes exactly what layout 0.2 always described.

`header.attributes` lists the addressed columns in field order:

    "attributes": [
      {"name": "class",  "parquet_schema": [ ... ]},
      {"name": "height", "parquet_schema": [ ... ]}
    ]

Column `N` of that array is addressed by the per-row-group fields `byte_offset_attrN` and
`byte_length_attrN`. The index, not the name, is what the field carries: a column name is
arbitrary user data and may hold spaces, dots or non-ASCII, while a field name is a wire
contract with a fixed width table (see "Types").

Each entry's `parquet_schema` is that column's schema subtree, in the same depth-first form
as the top-level `parquet_schema` — element 0 is the root with `num_children` rewritten to
1. It is what makes the read genuinely footer-free: without it a reader has the column's
bytes but not its shape. It costs ~100–300 B per column, once per artifact, not per row
group.

### The addressed range is the whole column chunk

    byte_offset_attrN = dictionary_page_offset   (when the chunk has one)
                        data_page_offset         (otherwise)
    byte_length_attrN = total_compressed_size    (counts the dictionary page either way)

`data_page_offset` alone would be wrong for a dictionary-encoded column: it points past the
dictionary page that `total_compressed_size` still counts, so the range would both miss the
dictionary and overrun the end of the chunk into whatever column follows. Measured on a
dictionary-encoded string column, the naive range starts 45 bytes late and ends 45 bytes
long:

    dict_off=4  data_off=49  total=140
    naive   [49, 189)    misses the dictionary, overruns the chunk
    correct [4, 144)

Every `co-geoparquet` write path sets `use_dictionary=False`, so its own artifacts decode
the same either way. The rule is written this way so a producer that enables dictionary
encoding — which is exactly what a repeated string attribute wants — still produces a
manifest a reader can trust.

### What is addressed, and what is not

**Only flat columns.** A nested column's Parquet `num_values` is its leaf value count rather
than its row count, and this manifest carries no per-attribute value count to tell the two
apart. A reader takes an addressed column's value count from `row_count`.

**Never addressed as attributes:** the geometry column, which `byte_offset_geom` already
addresses; `vertex_err`, which `byte_length_verr` addresses; and `lod_level`, because the
manifest's layer index IS the level, so a reader that fetched the column would be paying for
a constant it already knows.

A reader that wants a column the manifest does not address MUST fall back to the footer.

## Types

Values decode as 64-bit signed integers, then narrow to the declared width. This table is
a wire contract — a wrong width produces a manifest that fails only at read time.

| Field | Width | Present |
|---|---|---|
| `hilbert_start`, `row_start`, `byte_offset_geom` | int64 | always |
| `byte_length_geom`, `row_count`, `num_values` | int32 | always |
| `max_extent` | int64 | geometry (line/polygon) artifacts only |
| `byte_length_verr` | int32 | `--vertex-err` only |
| `byte_offset_attrN` | int64 | addressed attributes only |
| `byte_length_attrN` | int32 | addressed attributes only |

This table describes the wire format, not what a reader must hold each value in.
"int64" means the field is encoded and must be *decoded* as a 64-bit signed integer — it
does not mean every reader has to keep every such field in a 64-bit type once decoded.
The int64-declared fields fall into two groups that a reader should treat differently:

- **`hilbert_start` is the one field with no structural bound.** It is a 62-bit Hilbert
  curve index (order 31: see Appendix A) — nothing about row count, file size, or the
  quantization grid keeps it small, and a real production manifest has been observed with
  `hilbert_start` values around 1.0 x 10^18 (~111x past 2^53, where IEEE-754 doubles — and
  so JS `number`, Python `float`, and any other double-backed numeric type — start losing
  integer precision). A reader MUST keep `hilbert_start` in a 64-bit-exact integer type
  (e.g. `bigint` in JS/TS, Python's native arbitrary-precision `int`) all the way through
  any comparison or binary search over it. Narrowing it is a correctness bug, not a
  rounding nicety, because the whole per-row-group range lookup depends on exact ordering.
- **Every other int64-declared field is structurally bounded by something outside the wire
  format itself**, and MAY be narrowed to a 53-bit-exact numeric type (e.g. JS `number`) by
  a reader that either knows its deployment can't approach the bound, or checks the bound
  at decode time and fails loudly if it's ever violated:
  - `row_start` is bounded by the total row count of the companion Parquet file.
  - `byte_offset_geom` is bounded by that Parquet file's size — reaching 2^53 needs a
    file over 9 petabytes.
  - `max_extent` is a quantized coordinate span on the order-31 grid (see Appendix A),
    whose maximum value is 2^31 - 1 — over 4,000x below 2^53 with no dependence on file
    size or row count at all.
    (`max_extent` is not only a value to decode: a reader MUST dilate its query box by it
    — see "`max_extent`: readers MUST dilate the query box" above.)

  Narrowing without a bound check is real risk, not a free simplification, and the wire
  format does not license it. `packages/layers/src/manifest.ts` is the reference
  implementation: `hilbert_start` is decoded into a `BigInt64Array` and never narrowed,
  every other declared field is narrowed through `toSafeNumber`, which throws rather than
  rounding when a value exceeds `Number.MAX_SAFE_INTEGER`, and a field name the reader does
  not know falls back to bigint, which cannot lose precision.

## Other magics

| Magic | Format |
|---|---|
| `GPQM1\0\0\0` | Raw fixed-width arrays, no varints. Accepted by no reader here: `decodeManifest` and `Manifest.read` both reject it. |
| `GPQM2\0\0\0` | A paged variant explored during design and written by no release. No reader need accept it. |
| `GPQM3\0\0\0` | This document. |

Conformance fixtures in `../conformance/` are the executable form of this specification.

---

# Appendix A — Hilbert index: implementation findings

Recorded so these are decisions rather than things rediscovered from a benchmark number.

## A.1 DuckDB `ST_Hilbert` (core `spatial`) — REJECTED, wrong resolution

`ST_Hilbert` returns `UINTEGER`: 32 bits total, a 65536 x 65536 grid.

| | cell size at the equator | index width |
|---|---|---|
| this format, `ORDER = 31` | **18.7 mm** | 62-bit, fits `int64` |
| `ST_Hilbert` | **611 m** | 32-bit |

That is 32,768x coarser and it breaks deep zoom outright. The `la_deep` benchmark viewport is
221 m x 133 m — it fits entirely inside a single 611 m cell, so every point in view would share
one index, the manifest could not discriminate row groups, and the plan would degenerate to
fetching everything. The 18.7 mm cell is not surplus precision; it is what keeps `hilbert_start`
discriminating at every zoom level.

An early measurement compared `ST_Hilbert` (76 M points/sec) against NumPy (5.4 M/s) and called
`ST_Hilbert` many times faster — but that pit `ST_Hilbert` running on rows already resident in a
DuckDB table against NumPy running on plain arrays, not a like-for-like comparison for a drop-in
replacement (see A.2, which redoes this measurement honestly for `lindel` and gets a materially
smaller, roughly 1.2x, answer). None of that matters for the verdict here regardless — the
resolution is unusable, so no speed number, honest or not, would make `ST_Hilbert` viable.

## A.2 `lindel` community extension — VIABLE, not adopted

`lindel`'s `hilbert_encode` returns `UBIGINT` (64-bit), and is **bit-identical to this
project's `xy_to_hilbert` at order 32** — same curve convention, verified over 1000 random
points (exact match and identical ordering).

Order 32 alone is unusable: its maximum index is 18,434,269,574,327,694,168, which overflows
`int64` (max 9,223,372,036,854,775,807) and would collide with the `-1` null-geometry sentinel
that `h >= 0` relies on.

But the Hilbert prefix property bridges it. The top 62 bits of an order-32 index are exactly the
order-31 index, so:

```sql
hilbert_encode([(x << 1)::UINTEGER, (y << 1)::UINTEGER]) >> 2
```

is **bit-identical to `xy_to_hilbert(x, y, order=31)`** — verified over 1000 random points. It
fits `int64`, preserves the `-1` sentinel, and requires no format change.

Not adopted, for three reasons:

1. **There is barely a speedup to give up.** The larger figure cited in A.1 does not apply here —
   it compared `ST_Hilbert` running on rows already resident in a DuckDB table against NumPy
   running on arrays, which is not the shape of a drop-in replacement. Measured honestly, as a
   drop-in replacement with Arrow data in and values back out, the round trip dominates and the
   real number is 0.27 s for the NumPy implementation vs 0.22 s through `lindel` — about **1.2x**
   — for 2,000,000 points. Quantize + Hilbert is 1.06 s for 5 M points against a ~40 s build —
   roughly 3% of the pipeline — so a 1.2x speedup on that 3% saves well under 1% of total build
   time. That is not "a big speedup on a small slice"; it is barely a speedup at all, which makes
   the case for taking on a community-extension dependency weaker still, not stronger.
2. **It is a community extension.** `INSTALL lindel FROM community` is third-party and needs
   network access at install time — a real dependency cost for a library whose stated stack is
   duckdb + geoarrow.
3. The measured parity above is of *values*, not of the code path; adopting it deserves its own
   verification rather than riding along with an unrelated change.

**Memory is not an argument for it either.** The build never holds the input whole: it reads
through `io/reader.py`'s `GeoParquetReader` in batches, decoding each with
`io/geometry.py`'s `GeoArrowGeometry.from_wkb`, and the line/polygon path takes its
LOD-assignment inputs from a small per-feature table (`lod.features_sql`) inside DuckDB
rather than from decoded geometry at all. Quantize and Hilbert run in DuckDB SQL (A.2a),
so the memory a faster encoder might save is already not being spent. A case
for `lindel` would have to rest on speed, which (1) above rules out.

## A.2a What the writer does now: its own SQL macro

Level assignment moved into DuckDB SQL (`packages/write/src/co_geoparquet/lod.py`), so the key
is computed there too - by `cogp_hilbert`, a `list_reduce` over the 31 bit positions that
transcribes `xy_to_hilbert` step for step. It is exact against `core/hilbert.py`, grid corners
included, and costs about 0.5 s per 2 M points; a 63 M-segment build spends ~17 s on it.

`lindel` was tried for this and dropped again, for a reason none of the above measured: on
DuckDB 2.0 it is distributed from Query.Farm's own repository rather than `community`, and
closing a connection that has loaded it takes 0.4-1 s, which made the write test suite 8x
slower. (Its order-31 form there is `hilbert_encode([y::UINTEGER, x::UINTEGER]::UINTEGER[2])`.)
`core/hilbert.py` stays as the reference the macro is tested against, and for the reader-side
range planning in `core/ranges.py`.

## A.3 GeoArrow decode has no nesting for points

`ga.as_geoarrow` yields nesting depth 1 for lines and polygons (offsets give vertices per
feature) but depth **0** for points — a flat `struct<x, y>`. Code that derives per-feature vertex
counts by walking list offsets therefore produces no counts at all for point input, rather than
a count of 1 per feature. Any point-decoding path must special-case this.
