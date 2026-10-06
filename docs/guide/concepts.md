# Concepts

Three ideas carry the whole format: rows are ordered so that nearby features are nearby
*in the file*, features are partitioned into levels so a coarse view can stop early, and a
sidecar records where each row group's bytes are. Everything else is a consequence.

## Hilbert order

Every feature is reduced to one point (its bbox centre for a line or polygon), projected
to Web Mercator, quantized to a **31-bit integer grid per axis** — `2^31 - 1`, about
**18.7 mm** at the equator — and indexed on a Hilbert curve of that order. Rows are then
sorted by that index.

Order 31 is fixed by the format, and it is load bearing rather than surplus precision: a
coarser grid cannot discriminate between row groups at deep zoom, because two features a
few metres apart collapse to the same curve index and the planner can no longer tell which
row group holds which ([FORMAT Appendix A](/FORMAT)). A 62-bit index still fits an
`int64`.

What the order buys the reader is that **a bounding box becomes a small number of
contiguous index ranges.** A Hilbert curve keeps 2D locality: a query box of any size is
covered by a handful of runs along the curve, so "which rows are on screen" turns into
"which row groups overlap these ranges" — an interval intersection against the
`hilbert_start` array in the manifest, with no spatial index to load.

Row groups inherit the property. Because rows are sorted, a row group covers one
contiguous stretch of the curve, and the manifest only has to store where that stretch
*starts* — the next row group's start is this one's end, and each layer carries one extra
sentinel entry to close the last.

## The LOD ladder

Hilbert order alone still means a statewide view touches every row group in the file. The
LOD ladder is what stops it. Features are partitioned into levels — level 0 the coarsest,
each level above it adding detail — and each level becomes its own **manifest layer** with
its own row groups. A level is a disjoint set of rows, not a resampling: **each vertex is
stored exactly once, in exactly one row, in exactly one row group.**

The reader climbs levels until it has enough on screen and then stops. That is the whole
mechanism: `budget` rows expected on screen, and the plan takes level 0, then level 1, and
so on until adding the next level would exceed it.

How features are assigned differs by geometry:

- **Points** get a cumulative row-count ladder, blended with density
  (`--targets`, `--alpha`). It is derived from the input's row count and the same level-0
  byte budget the geometry pipeline uses — `[131072, 524288, 2097152, 8388608]` for a
  10M-point input — with everything left over landing in one remainder level.
- **Lines and polygons** get a *byte* budget: `--level-bytes` (2 MiB by default) is the
  cumulative raw-geometry budget for level 0, and each level above gets `--level-ratio`
  (4x) more. Which features are coarse is decided by area, a class column, line length
  per byte, or a per-cell quota for even coverage (`--selector`).

Byte-budgeting level 0 is the design decision worth naming, because it is what makes first
paint cost the same on any input. Level 0 comes out at **1.6–1.9 MB of geometry on every
geometry artifact** this repo publishes — 1.70 MB for 16.1M California buildings, 1.62 MB
for 3.0M LA buildings, 1.68 MB for 682k LA road segments — regardless of how big the input
was ([Measurements §2](/MEASUREMENTS)):

| artifact | L0 | L1 | L2 | L3 | L4 |
|---|---|---|---|---|---|
| `ca-buildings` | 8 rg · 4,370 · 1.70 MB | 24 · 13,876 · 5.04 | 96 · 69,792 · 19.79 | 384 · 378,012 · 77.37 | 8,337 · 15,678,986 · 1,540.61 |
| `ca-segments` | 8 rg · 5,250 · 1.87 MB | 24 · 35,468 · 5.17 | 96 · 173,373 · 19.93 | 384 · 623,703 · 79.20 | 2,646 · 4,381,944 · 525.96 |
| `ca-fabric` | 13 rg · 125,000 · 1.16 MB | 38 · 375,000 · 3.35 | 150 · 1,500,000 · 12.78 | 600 · 6,000,000 · 49.57 | 207 · 2,064,611 · 17.11 |

Read each cell as *row groups · rows · MB of geometry*. The final level is the remainder:
everything the budgeted levels did not take, which is where the bulk of a large input
lands and which only a deep zoom ever reaches.

The LOD level a row landed in **is not a column**. It is the manifest layer index the row
group appears under, and a row group never straddles a level — so the level is known before
any Parquet byte is read. `--lod-column` writes it anyway, for LOD filtering from a plain
GeoParquet reader; it costs ~0.16% of a point artifact's bytes.

## The manifest

A gzipped sidecar named `<output>.gpqm`: an 8-byte magic (`GPQM3\0\0\0`), a JSON header,
then one delta+varint-encoded array group per LOD layer. Per row group each layer records

- `hilbert_start` — where this row group's stretch of the curve begins,
- `row_start` / `row_count` — its row range in file order,
- `byte_offset_geom` / `byte_length_geom` — the byte span holding its geometry,
- `num_values` — the vertex count, and `max_extent` for lines and polygons,

with a self-describing `header.fields` list saying which arrays a given manifest actually
carries. That list is what lets the format gain a field — `max_extent`, `byte_length_verr`,
the addressed-attribute pairs — without a new magic number, and what a reader drives its
per-layer decode off instead of a hardcoded field set.

The header is the other half of the trick. Manifest **0.2** carries the `bbox`,
`geometry_types`, `codec` and `parquet_schema` in the header, which is exactly the set of
things a reader would otherwise open the Parquet footer to learn — so an open costs one
range request for the manifest and a one-byte probe against the Parquet (for its true
length and its `ETag`), and **no footer read at all**. On the California buildings artifact
that footer is 10.40 MB.

Manifests for the six published artifacts run **5.6 KB to 139.7 KB**, 10.9% to 30.0%
smaller than the same content in layout 0.1 ([Measurements §4](/MEASUREMENTS)). The gzip
container is written with `MTIME = 0` and no `FNAME`, so a manifest's bytes are a pure
function of its content — two builds of the same input produce the same manifest, byte for
byte.

Read one with `co-geoparquet inspect`:

```sh
.venv/bin/co-geoparquet inspect out.gpqm --rows 2
```

The full normative description is [the format specification](/FORMAT).

## Putting it together

A viewport becomes bytes in five steps, and nothing in the middle involves a server:

1. The viewport is projected to the quantized grid and covered with at most `maxRanges`
   Hilbert ranges.
2. Those ranges are intersected against each layer's `hilbert_start` array, level 0 first,
   climbing until the rows that would land on screen exceed `budget`.
3. The surviving row groups become byte spans from `byte_offset_geom` /
   `byte_length_geom`.
4. Adjacent spans are coalesced, and the rest are issued as range requests behind a
   concurrency gate, each pinned to the `ETag` seen at open.
5. Each response is decoded and drawn as it arrives — so the first pixels land on the
   first row group, not the last.

Traced over ten real points, with the actual numbers at every step:
[How a read works](/WALKTHROUGH).
