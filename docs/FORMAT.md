# GPQM3 — the manifest format

A gzip-compressed sidecar beside a Hilbert-sorted Parquet file. For each LOD layer it
records, per row group, which Hilbert range the rows cover and which byte range holds the
coordinate columns — so a reader can turn a viewport into HTTP range requests without
reading the Parquet footer.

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

## Header

JSON object. `fields` is required and names the per-row-group arrays that follow
`hilbert_start`, in order, which is how a new field is added without changing the magic.
A reader must use `header.fields` rather than assuming a fixed set.

Keys written by `cogp` 0.1:

| Key | Meaning |
|---|---|
| `version` | Producer version, `"0.1"` |
| `order` | Hilbert curve order, always 31 |
| `fields` | Ordered names of the per-row-group arrays |
| `row_group_size` | Target rows per row group |
| `alpha`, `targets` | LOD assignment parameters |
| `rows`, `renderable_rows` | Total rows, and rows with valid geometry |
| `parquet` | Basename of the companion Parquet file |
| `kind` | `"geometry"` on vertex-grain artifacts; absent on feature-grain |
| `encoding` | Parquet coordinate encoding on feature-grain artifacts: `"geoarrow"` (default) or `"wkb"` (see "Output encoding" below). |

Readers MUST ignore unknown keys. `layout` and `cell_order` were written by the earlier
`gpq` implementation and are absent from `cogp` output; nothing reads them.

**Backward compatibility — a missing `encoding` key is significant.** Feature-grain
artifacts written before the `encoding` key existed have no `encoding` key at all, not a
different value. A reader that finds no `encoding` key in the header MUST treat the
Parquet's coordinate columns as the older quantized layout — `x: int32, y: int32` — rather
than the `geometry: struct<x: double, y: double>` layout described below. `byte_offset_x`
/ `byte_length_x` / `byte_offset_y` / `byte_length_y` still address the same conceptual
x and y coordinate columns in either case, so only the decode of the fetched bytes
changes, not the fetch mechanism.

## Output encoding

Feature-grain artifacts (`FeaturePipeline`, one row per point feature) are written as
real GeoParquet, in one of two encodings (`cogp.build(..., encoding=...)`,
`BuildConfig.encoding`, default `"geoarrow"`):

- **`"geoarrow"`** (default) — `geometry: struct<x: double, y: double>`, a GeoArrow-native
  point encoding, de-quantized back to lon/lat degrees. Its `x` and `y` leaf columns are
  written with Parquet's `BYTE_STREAM_SPLIT` encoding. Chosen by default because the
  renderer (deck.gl via `@geoarrow/deck.gl-layers`) reads it natively and it is smaller.
- **`"wkb"`** — `geometry: binary`, standard WKB. Exists for tooling that only reads plain
  WKB geometry (e.g. DuckDB's core `spatial` extension via `ST_GeometryType`); the
  GeoArrow form needs a GeoArrow-aware reader (e.g. the `duck_geoarrow` community
  extension's `ST_GeomFromGeoArrowPoint`).

Either way, the schema also carries:

- `lod_level: uint8` — the level of detail this row was assigned to.
- any other columns from the input GeoParquet, carried through unchanged.

The file also carries GeoParquet 1.1 `geo` file metadata (`version: "1.1.0"`,
`primary_column: "geometry"`, `columns.geometry.encoding: "point"` or `"WKB"`), which is
what makes the output readable as GeoParquet by DuckDB, GDAL and geopandas — not just by
`cogp`. There is no `crs` key in this metadata: per the GeoParquet spec an absent `crs`
defaults to OGC:CRS84, which matches what the pipeline actually produces.

**The manifest's column model differs by encoding**, because GeoArrow has two coordinate
leaf columns and WKB has one:

- `"geoarrow"` — `byte_offset_x` / `byte_length_x` / `byte_offset_y` / `byte_length_y`
  address the Parquet byte ranges of the `geometry` struct's `x` and `y` **leaf columns** —
  the same two coordinate columns a reader has always fetched, now nested one level under
  `geometry` instead of being top-level `x`/`y` columns. This is why the range-fetch
  mechanism is unchanged from the older quantized layout: only the column path and the
  decode (`double` vs `int32`, direct lon/lat vs quantized-then-dequantized) differ.
- `"wkb"` — there is only one binary `geometry` leaf, so there is nothing for
  `byte_offset_y` to address. Instead the field table carries `byte_offset_geom` (int64)
  / `byte_length_geom` (int32), addressing that single leaf. This is a new field-pair
  group declared exactly like `_BBOX_FIELDS`/`_EXTENT_FIELDS` above and threaded through
  `header.fields` — a WKB manifest's `fields` list has `byte_offset_geom`/
  `byte_length_geom` in place of the x/y pair, so GPQM3's magic did not need to change.

A GeoArrow artifact's Parquet bytes and manifest are unaffected by the `encoding`
parameter's existence — building with `encoding="geoarrow"` (the default) produces
byte-identical output to what this pipeline always produced.

Vertex-grain artifacts (`VertexPipeline`, lines and polygons) do not have any of the
above — see "Point and vertex output are not the same kind of file" below. (As of this
writing `VertexPipeline` only implements the `"geoarrow"` output path; `encoding="wkb"`
raises `NotImplementedError` there, and likewise for `FeatureConfig(streaming=True)`.)

## Point and vertex output are not the same kind of file

`cogp` has two build pipelines, chosen by the input geometry's nesting depth, and their
Parquet outputs are not interchangeable:

- **`FeaturePipeline` (points, depth 0)** — one row per feature. Output is the
  `geometry: struct<x, y>` + `geo` metadata layout described in "Output encoding" above:
  valid GeoParquet.
- **`VertexPipeline` (lines and polygons, depth ≥ 1)** — one row per
  `(feature, part, vertex level)`. Its schema is `feature_id: int64`, `part: int32`,
  `lod_level: uint8`, and three integer list columns: `seq: list<int32>` (the original
  vertex indices kept at this level, `DELTA_BINARY_PACKED`-encoded), `xs: list<int32>` and
  `ys: list<int32>` (their quantized coordinates). This output carries **no `geo` file
  metadata** — its header dict has no `encoding` key either — and is **not GeoParquet**.
  It cannot be, because GeoParquet has no way to express "these several rows, at
  increasing levels of detail, are all the same polygon."

This asymmetry is a deliberate trade, not an oversight. Chunking a line or polygon across
rows by vertex level — coarser levels holding fewer, more heavily simplified vertices, finer
levels adding detail — is exactly what lets each vertex be stored once and reused at every
zoom level a viewport might request, instead of the geometry being re-encoded whole at every
level of detail. That per-vertex-level chunking is the central design property of this
format; giving it up to stay strictly within GeoParquet would defeat the point.

A reader must not assume "cogp output is GeoParquet" applies to both pipelines. Check the
manifest header's `kind` key (`"geometry"` marks a vertex-grain artifact) before assuming a
`geo`-metadata GeoParquet reader can open the companion Parquet file.

## Array encoding

Each array is delta-encoded, then zigzag-encoded, then written as LEB128 varints:

    delta[0] = v[0];  delta[i] = v[i] - v[i-1]
    zigzag(d) = (d << 1) ^ (d >> 63)      # two's complement, 64-bit
    LEB128: low 7 bits per byte, high bit set while more bytes follow

Decoding accumulates: `acc += (v >> 1) ^ -(v & 1)`.

## Types

Values decode as 64-bit signed integers, then narrow to the declared width. This table is
a wire contract — a wrong width produces a manifest that fails only at read time.

| Field | Width |
|---|---|
| `hilbert_start`, `row_start`, `byte_offset_x`, `byte_offset_y`, `max_extent` | int64 |
| `byte_length_x`, `byte_length_y`, `row_count` | int32 |
| `bbox_xmin`, `bbox_ymin`, `bbox_xmax`, `bbox_ymax` | int64 |
| `byte_offset_geom` | int64 |
| `byte_length_geom` | int32 |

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
  - `byte_offset_x`, `byte_offset_y`, `byte_offset_geom` are bounded by that Parquet
    file's size — reaching 2^53 needs a file over 9 petabytes.
  - `bbox_xmin`, `bbox_ymin`, `bbox_xmax`, `bbox_ymax`, `max_extent` are quantized
    coordinates on the order-31 grid (see Appendix A), whose maximum value is 2^31 - 1 —
    over 4,000x below 2^53 with no dependence on file size or row count at all.

  A reader that narrows these fields without checking is taking on real (if currently
  unrealized) risk, not a free simplification: **the reference implementation,
  `viewer/gpq.js`, does exactly this** — every field above other than `hilbert_start` is
  narrowed to a JS `number` unconditionally, with no bound check. That is safe at every
  scale seen so far (see the per-field bounds above), but the wire format does not
  guarantee it, and this document does not license it as a general reader strategy: a
  reader that wants the convenience of narrowing without inheriting `gpq.js`'s silent
  failure mode should check the bound at decode time (throwing, not rounding, if it's ever
  violated) rather than assuming it the way `gpq.js` does.

## Other magics

| Magic | Format |
|---|---|
| `GPQM1\0\0\0` | Legacy: raw fixed-width arrays, no varints. Read-only. |
| `GPQM2\0\0\0` | Paged variant, a separate format. See `manifest/paged.py`. |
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

**When to revisit:** the compelling argument is memory, not speed. The current read path —
`io/geoparquet.py`'s `read_geoparquet`, which calls `pq.read_table(path)`, then
`io/prepare.py`'s `_coords_and_counts`, which decodes the WKB geometry column via GeoArrow —
materialises the whole input table and its decoded lon/lat coordinate arrays in memory before
quantization or Hilbert-indexing ever runs. That is O(N) in RAM, which `RESULTS.md` records as
the pipeline's real ceiling ("125M rows of UUID strings would not fit"). Computing quantize and
Hilbert *inside* the DuckDB query would let the read stream instead of materialising up front,
removing that ceiling. That is a capability change, and it is the reason to reopen this.

## A.3 GeoArrow decode has no nesting for points

`ga.as_geoarrow` yields nesting depth 1 for lines and polygons (offsets give vertices per
feature) but depth **0** for points — a flat `struct<x, y>`. Code that derives per-feature vertex
counts by walking list offsets therefore produces no counts at all for point input, rather than
a count of 1 per feature. Any point-decoding path must special-case this.
