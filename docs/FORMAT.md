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

Readers MUST ignore unknown keys. `layout` and `cell_order` were written by the earlier
`gpq` implementation and are absent from `cogp` output; nothing reads them.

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

Measured: 76 M points/sec vs 5.4 M/s for the NumPy implementation — 14x faster, and irrelevant,
because the resolution is unusable.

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

1. **Speed is not the bottleneck.** Quantize + Hilbert is 1.06 s for 5 M points against a ~40 s
   build — roughly 3% of the pipeline. A 14x speedup on 3% saves under 3%.
2. **It is a community extension.** `INSTALL lindel FROM community` is third-party and needs
   network access at install time — a real dependency cost for a library whose stated stack is
   duckdb + geoarrow.
3. The measured parity above is of *values*, not of the code path; adopting it deserves its own
   verification rather than riding along with an unrelated change.

**When to revisit:** the compelling argument is memory, not speed. `ingest()` currently
materialises an Arrow table and runs NumPy over it — O(N) in RAM, which `RESULTS.md` records as
the pipeline's real ceiling ("125M rows of UUID strings would not fit"). Computing quantize and
Hilbert *inside* the DuckDB query would make ingest streaming and remove that ceiling. That is a
capability change, and it is the reason to reopen this.

## A.3 GeoArrow decode has no nesting for points

`ga.as_geoarrow` yields nesting depth 1 for lines and polygons (offsets give vertices per
feature) but depth **0** for points — a flat `struct<x, y>`. Code that derives per-feature vertex
counts by walking list offsets therefore produces no counts at all for point input, rather than
a count of 1 per feature. Any point-decoding path must special-case this.
