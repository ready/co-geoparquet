# Manifest 0.2: one geometry span, footer-free reads, attribute columns

Status: approved in discussion, implementing · Scope: `packages/write` (manifest layout + header),
`packages/render` (decoder, footer-free hyparquet fetcher, attributes), `viewer`, `docs/FORMAT.md`,
`conformance/`.

## Problem

1. The reader never uses the manifest's byte ranges. `hyparquet.ts` gets every offset from the
   Parquet footer — 11 MB for ca-buildings, 3.6 MB for ca-segments, read and thrift-parsed before
   the first pixel. The manifest exists precisely to avoid that read.
2. The manifest models GeoArrow geometry as two columns (`byte_offset_x/length_x/offset_y/length_y`)
   and WKB as one (`byte_offset_geom/length_geom`). The reader fetches one span either way, since
   the `x` and `y` leaves are adjacent. Two layouts for one fetch.
3. `bbox_xmin/ymin/xmax/ymax` are declared in both decoders and written by nothing.
4. Attributes cannot be rendered: `FeatureBatch` carries geometry + `lod_level` only, so
   data-driven styling is impossible.

## Manifest layout 0.2

Header `version: "0.2"`. `header.fields`, identical for both encodings:

    row_start        int64   first file row of the row group
    row_count        int32
    byte_offset_geom int64   first byte of the GEOMETRY column group in this row group
    byte_length_geom int32   bytes of the geometry column group: for GeoArrow the x leaf
                             followed immediately by the y leaf; for WKB the single binary leaf
    num_values       int32   Parquet `num_values` of each geometry leaf chunk (x and y are
                             equal by construction; == row_count for points and WKB)
    max_extent       int64   geometry-kind only, unchanged

Removed: `byte_offset_x`, `byte_length_x`, `byte_offset_y`, `byte_length_y`, `bbox_*`
(never written). Dead code goes with them: `format.py`'s `_BBOX_FIELDS`/`_EXACT_FIELDS`/
`Layer.has_bbox`, `manifest.ts`'s `bbox_*` entries.

The span deliberately EXCLUDES `lod_level`: a row group never straddles levels, so the layer
index is the level, and the reader must not read the column. (`lod_level` stays in the Parquet:
0.03% of the bytes, zero requests, and the one thing that makes a cogp file useful as LOD'd
GeoParquet to a plain reader — `WHERE lod_level <= 1`.)

New header keys, so a reader can synthesize the Parquet column metadata hyparquet needs
without the footer (`data_page_offset`, `total_compressed_size`, `num_values`, `type`,
`path_in_schema`, `codec`, plus the schema tree for nested assembly):

    bbox            [w, s, e, n] lon/lat of the whole artifact (was footer-only `geo` bbox)
    geometry_types  now written by the point pipeline too (["Point"])
    codec           "zstd" (the only codec any writer uses; recorded, not assumed)
    parquet_schema  the geometry column's Parquet schema subtree, as a list of schema elements
                    in depth-first order with hyparquet's field names
                    ({name, repetition_type, type, num_children, converted_type, logical_type},
                    absent keys omitted) — copied from the written file's footer, NOT
                    reconstructed, so nullability matches pyarrow's exactly. ~300 B gzipped.

Everything else in the header is unchanged. Readers ignore unknown keys.

### Splitting x from y inside the span

The span is one range; hyparquet decodes two leaf columns. Parquet page headers are
self-describing (thrift compact `PageHeader`: `compressed_page_size` + header length), so the
reader walks x's pages from `byte_offset_geom`, summing header + compressed sizes until
`num_values` values are accounted for, and that position is y's `data_page_offset`. One walk
per row group over bytes already fetched. The walk needs a thrift-compact reader: hyparquet's
`deserializeTCompactProtocol` (`src/thrift.js`) if its package `exports` lets the browser and
Node import it; otherwise vendor it (~80 lines, MIT, attributed) into `buffer.ts`.

### Backward compatibility

The decoder accepts 0.1 manifests unchanged (`header.fields` is self-describing). A 0.1
manifest yields `span = [byte_offset_x, byte_offset_y + byte_length_y)` but has no
`num_values`/`parquet_schema`, so the fetcher falls back to the footer for it — exactly today's
behaviour. The S3 artifacts are 0.1 until rebuilt; the shipped `viewer/data/tx.*` is rebuilt to
0.2 as part of this work (from the existing artifact, minus its `lod_level` passthrough).

## Reader

- `manifest.ts`: `KNOWN_FIELDS` gains `num_values`, drops `bbox_*`; keeps the 0.1 names for
  legacy decode. A helper `geometrySpan(layer, i)` returns `[start, end)` from whichever field
  set is present.
- `hyparquet.ts`: with a 0.2 manifest, no footer read for geometry. It synthesizes a
  hyparquet `FileMetaData` (schema = `parquet_schema`, one row group per manifest row group,
  columns = geometry leaves with offsets from the span + page walk, `num_values`, `codec`) and
  reads `columns: ["geometry"]`. `lod_level` is assigned from the layer index, not read.
  `selectLevel` becomes unnecessary on that path (keep it for `FeatureBatch` callers).
- `depth`/`bbox` come from `geometry_types`/`bbox` in the header; `fitToArtifact` uses the
  header.
- The footer is read lazily, once, only when attribute columns are requested (below).

## Attributes

- `FeatureBatch.attributes?: ReadonlyMap<string, ArrowVectorLike>` — per-feature columns
  aligned with `lodLevel`, carried through `selectLevel` (row filter), `concatFeatureBatches`
  (concat), `buildRecordBatch` (extra `Field`s on the schema, `nullable: true`). Arrow
  construction via `apache-arrow`'s `vectorFromArray`/`makeVector` per column; strings become
  `Utf8`, numbers `Float64`/ints as decoded, booleans `Bool`, nested values stay out of scope
  (throw with a clear message).
- `createHyparquetFetcher({ columns })`: `columns` now means attribute columns to carry
  (geometry is implicit). Non-empty → footer read once (lazy), `parquetRead` with
  `["geometry", ...columns]`, and the coalesced span widens to cover the requested attribute
  chunks too (they are contiguous within a row group; `planSpans` already unions the selected
  chunks). Empty (default) → footer-free geometry path.
- `COGeoParquetLayer`: `columns?: string[]` prop; the viewer exposes a column picker and
  styles by a chosen numeric/categorical column when set (e.g. `height`, `class`).

## Measurements to report (Node + browser where possible)

1. Footer-free vs footer: local `tx` 0.2 vs S3 0.1 points — bytes and time before first row
   group; ca-buildings 0.1 (footer) as the baseline for what the 0.2 rebuild will remove
   (11.08 MB).
2. Attribute cost on ca-buildings statewide L0: geometry only vs `["class","height"]` vs all
   attribute columns — requests, bytes, wall, decode time.
3. Manifest size 0.1 vs 0.2 for the conformance fixtures and the rebuilt `tx`.

## Out of scope

Rebuilding the S3 artifacts (user does this with the new writer; also picks up the
byte-capped ladder). parquet-wasm as a decode backend.
