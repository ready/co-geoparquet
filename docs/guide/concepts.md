# Concepts

The format rests on three ideas: rows are ordered so that nearby features are nearby *in
the file*, features are partitioned into levels so a coarse view can stop early, and a
sidecar records where each row group's bytes are.

## Hilbert order

Every feature is reduced to one point (its bbox centre for a line or polygon), projected
to Web Mercator, quantized to a **31-bit integer grid per axis** (about **18.7 mm** at the
equator) and indexed on a Hilbert curve of that order. Rows are sorted by that index. The
order is fixed by the format; a coarser grid would merge features a few metres apart into
one index and stop the planner telling row groups apart at deep zoom
([FORMAT Appendix A](/FORMAT)). The 62-bit index fits an `int64`.

Because a Hilbert curve keeps 2D locality, **a bounding box becomes a small number of
contiguous index ranges.** "Which rows are on screen" becomes "which row groups overlap
these ranges": an interval intersection against the manifest's `hilbert_start` array, with
no spatial index to load.

Since rows are sorted, each row group covers one contiguous stretch of the curve. The
manifest stores only where each stretch *starts*; the next row group's start is this one's
end, and each layer has one extra sentinel entry to close the last.

## The LOD ladder

Features are partitioned into levels, level 0 the coarsest, and each level becomes its own
**manifest layer** with its own row groups. Levels are disjoint sets of rows, not
resamplings: **each vertex is stored exactly once, in one row, in one row group.**

The reader takes level 0, then level 1, and so on, and stops before the rows expected on
screen would exceed its `budget`.

Features are assigned differently by geometry:

- **Points** get a cumulative row-count ladder. The default L0 covers 90% of occupied
  marker-sized cells in a reference overview. Subsequent targets grow fourfold and use a
  density-weighted spatial quota. Explicit `--targets` use the density quota from L0.
- **Lines and polygons** get a *byte* budget: `--level-bytes` (2 MiB by default) is the raw
  geometry budget for level 0. Subsequent stroke levels are spaced by measured line
  coverage, with a separate full-extent overview target. Other selectors and explicit
  ratio settings use fixed growth.

The geometry-byte ceiling bounds the size of the first level for points. Lines and
polygons can also promote an oversized feature needed across viewports. The
final level is the remainder: everything the budgeted levels did not take. On a large input
that is most of the data, and only a deep zoom reaches it.

The LOD level of a row **is not a column**. It is the manifest layer the row group appears
under, and a row group never spans two levels, so the level is known before any Parquet
byte is read. `--lod-column` writes it anyway, for LOD filtering from a plain GeoParquet
reader.

## The manifest

A gzipped sidecar named `<output>.gpqm`: an 8-byte magic (`GPQM3\0\0\0`), a JSON header,
then one delta+varint-encoded array group per LOD layer. For each row group a layer records

- `hilbert_start`: where the row group's stretch of the curve begins,
- `row_start` / `row_count`: its row range in file order,
- `byte_offset_geom` / `byte_length_geom`: the byte span holding its geometry,
- `num_values`: the vertex count, and `max_extent` for lines and polygons.

A `header.fields` list says which arrays the manifest carries, so optional fields
(`max_extent`, `byte_length_verr`, addressed attribute columns) are read from it rather than
assumed.

The header also carries what a reader would otherwise read the Parquet footer for: `bbox`,
`geometry_types`, `codec`, `parquet_schema`, and a trimmed copy of the footer itself. Opening
an artifact therefore costs the manifest fetch and at most a one-byte probe of the Parquet
(for its length and `ETag`), with **no footer read**.

The gzip container is written with `MTIME = 0` and no `FNAME`, so two builds of the same
input produce byte-identical manifests.

Read one with `co-geoparquet inspect`:

```sh
.venv/bin/co-geoparquet inspect out.gpqm --rows 2
```

The full normative description is [the format specification](/FORMAT).

## Putting it together

A viewport becomes bytes in five steps, with no server involved:

1. The viewport is projected to the quantized grid and covered with at most `maxRanges`
   Hilbert ranges.
2. Those ranges are intersected with each layer's `hilbert_start` array, level 0 first,
   climbing until the rows expected on screen would exceed `budget`.
3. The selected row groups become byte spans from `byte_offset_geom` /
   `byte_length_geom`.
4. Adjacent spans are coalesced and issued as range requests behind a concurrency limit,
   each checked against the `ETag` seen at open.
5. Each response is decoded and drawn as it arrives, so the first pixels appear after the
   first row group, not the last.

[How a read works](/WALKTHROUGH) traces these steps over ten real points.
