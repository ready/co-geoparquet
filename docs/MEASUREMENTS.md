# Measurements

Every number quoted in this repo's prose and code comments comes from a run recorded
here, or is marked in place as an older measurement kept for its reasoning. Dated
**2026-09-03**, against the six artifacts published under
`https://463002504035-maptiler-engine.s3.amazonaws.com/cogp/`, all of which were rebuilt
that day with the current writer: **manifest layout 0.2**, the **byte-capped LOD ladder**
(`level_bytes = 2 MiB`), and **no `lod_level` column**.

Read this page as "what the current writer and reader actually do". Where an older number
is still the best evidence for a decision — a comparison against a layout or an attempt
that no longer exists — it stays in the code comment that depends on it, labelled with the
era it was measured in, and is listed in [Older measurements](#older-measurements) below.

## 1. The six artifacts

Built with `co-geoparquet build` and otherwise stock defaults (`row_group_size` 10000;
for the geometry pipeline `target_bytes` 262144, `level_bytes` 2097152, `level_ratio` 4;
for the point pipeline `alpha` 0.6 and the built-in `targets` ladder, except `overture-us`
whose ladder carries two extra rungs). Rows, levels, bytes and seconds are from the build
logs; row groups and footer bytes were measured against the published objects.

| artifact | kind | rows | levels | Parquet | row groups | manifest | Parquet footer | build |
|---|---|---|---|---|---|---|---|---|
| `ca-fabric` | points | 10,064,611 | 5 | 85.25 MB | 1,008 | 10.9 KB | 403.2 KB | 24.7 s |
| `ca-buildings` | MultiPolygon | 16,145,036 | 5 | 2,137.94 MB | 8,849 | 139.7 KB | 10.40 MB | 87.6 s |
| `ca-segments` | LineString | 5,219,738 | 5 | 785.86 MB | 3,158 | 59.6 KB | 3.42 MB | 29.7 s |
| `la-buildings` | MultiPolygon | 2,957,071 | 5 | 475.43 MB | 2,086 | 33.8 KB | 2.45 MB | 17.0 s |
| `la-segments` | LineString | 682,066 | 5 | 68.40 MB | 257 | 5.6 KB | 279.3 KB | 4.4 s |
| `overture-us` | points | 125,449,230 | 7 | 2,926.53 MB | 12,546 | 128.4 KB | 4.79 MB | 664.9 s |

"Parquet footer" is the thrift footer's own length, from the file's trailer — what a
reader that reads the footer must download and parse before it can plan anything.
hyparquet reads it as a 512 KB tail plus a second request for the remainder, so it
transfers `max(footer, 524,288 B)`: 524.3 KB for the two small-footer artifacts, the
footer size itself for the other four. Manifest layout 0.2 makes that read **zero
bytes** — see §3.

## 2. The LOD ladder

Row groups / rows / raw geometry MB per level, from the build logs. The point pipeline
cuts the ladder by cumulative ROW COUNT (`targets`), the geometry pipeline by cumulative
GEOMETRY BYTES (`level_bytes`, ratio 4). The last level in every artifact is the
remainder: everything the budgeted levels did not take.

| artifact | L0 | L1 | L2 | L3 | L4 | L5 | L6 |
|---|---|---|---|---|---|---|---|
| `ca-fabric` | 13 rg · 125,000 · 1.16 MB | 38 · 375,000 · 3.35 | 150 · 1,500,000 · 12.78 | 600 · 6,000,000 · 49.57 | 207 · 2,064,611 · 17.11 | — | — |
| `ca-buildings` | 8 rg · 4,370 · 1.70 MB | 24 · 13,876 · 5.04 | 96 · 69,792 · 19.79 | 384 · 378,012 · 77.37 | 8,337 · 15,678,986 · 1,540.61 | — | — |
| `ca-segments` | 8 rg · 5,250 · 1.87 MB | 24 · 35,468 · 5.17 | 96 · 173,373 · 19.93 | 384 · 623,703 · 79.20 | 2,646 · 4,381,944 · 525.96 | — | — |
| `la-buildings` | 8 rg · 3,254 · 1.62 MB | 24 · 11,669 · 4.78 | 96 · 69,560 · 18.42 | 384 · 384,742 · 74.46 | 1,574 · 2,487,846 · 285.81 | — | — |
| `la-segments` | 8 rg · 12,510 · 1.68 MB | 24 · 74,484 · 4.36 | 96 · 263,228 · 18.04 | 124 · 327,624 · 23.86 | 5 · 4,220 · 1.03 | — | — |
| `overture-us` | 13 rg · 125,000 · 0.67 MB | 38 · 375,000 · 1.95 | 150 · 1,500,000 · 7.07 | 600 · 6,000,000 · 25.01 | 2,400 · 24,000,000 · 88.24 | 9,300 · 93,000,000 · 300.08 | 45 · 449,230 · 0.71 |

**L0 is 1.6–1.9 MB of geometry on every geometry artifact and 0.7–1.2 MB on the point
artifacts** — that is what `level_bytes` buys. Under the old count-based ladder the same
four artifacts' L0 was 98/159/26/22 row groups holding 20.2 MB (`ca-buildings`) and
31.5 MB (`ca-segments`) of geometry, because "the largest n/256 features" says nothing
about bytes.

## 3. What a first paint costs (footer-free)

The whole of L0 for a statewide view, through the shipped
`createHyparquetFetcher` — cold buffer, 8-way concurrency, geometry only, no
`lod_level`, no attributes. Requests and bytes are exact and repeat run to run; times are
the median of four cold runs from a laptop over the public internet and vary by roughly
±30%.

| artifact | open (`ready`) | first row group | whole L0 | features / vertices in L0 |
|---|---|---|---|---|
| `ca-fabric` | 179 ms · 0 req · 0 B | 378 ms · 1 req · 97.1 KB | 756 ms · 13 req · 1.16 MB | 125,000 / 125,000 |
| `ca-buildings` | 88 ms · 0 req · 0 B | 181 ms · 1 req · 218.3 KB | 321 ms · 8 req · 1.70 MB | 4,370 / 131,192 |
| `ca-segments` | 104 ms · 0 req · 0 B | 173 ms · 1 req · 237.0 KB | 277 ms · 8 req · 1.87 MB | 5,250 / 131,087 |

`0 req · 0 B` at `ready` is the point of layout 0.2: no footer, no metadata read at all.
The only network the open does is a **one-byte range probe** for the object's length and
`ETag` (`buffer.ts#probeObject`), which the request counters deliberately do not count as
a payload read. A 0.1 artifact instead pays the footer in the table in §1 — 10.40 MB on
`ca-buildings` — before it can plan anything.

## 4. Manifest size, 0.1 vs 0.2

Same artifacts, same Parquet, both manifests gzipped as shipped. 0.2 replaces the
`byte_offset_x`/`byte_length_x`/`byte_offset_y`/`byte_length_y` quartet with one
`byte_offset_geom`/`byte_length_geom` span plus `num_values`, and adds the footer-free
header keys (`bbox`, `geometry_types`, `codec`, `parquet_schema`, ~300 B gzipped).

| artifact | 0.1 | 0.2 | change |
|---|---|---|---|
| `ca-fabric` | 14.7 KB | 10.9 KB | −25.6% |
| `ca-buildings` | 174.1 KB | 139.7 KB | −19.7% |
| `ca-segments` | 70.4 KB | 59.6 KB | −15.5% |
| `la-buildings` | 41.2 KB | 33.8 KB | −18.0% |
| `la-segments` | 6.3 KB | 5.6 KB | −10.9% |
| `overture-us` | 183.3 KB | 128.4 KB | −30.0% |

The 0.1 manifests measured here are the pre-rebuild ones for the same six datasets; the
0.2 files are what the bucket serves now. Note that the geometry artifacts' 0.2 manifests
also describe a different ladder (§2), so their comparison mixes both changes; the point
artifacts' ladders are identical either way, so `ca-fabric` and `overture-us` isolate the
layout change: **−26% and −30% for strictly more information.**

## 5. Attribute columns

`ca-buildings` statewide L0, adding passthrough columns to the same 8 row groups.
Attributes are the one read that still needs the Parquet footer — nothing else says where
an attribute chunk is — so asking for any of them puts the whole read back on the footer
path and costs its 10.40 MB once, at open.

| columns carried | source | open | whole L0 | payload past the footer |
|---|---|---|---|---|
| geometry only | manifest | 0 req · 0 B | 8 req · 1.70 MB | 1.70 MB |
| `["class", "height"]` | footer | 2 req · 10.40 MB | 10 req · 12.17 MB | 1.77 MB (+4.1%) |
| all 4 (`id`, `class`, `subtype`, `height`) | footer | 2 req · 10.40 MB | 10 req · 12.26 MB | 1.86 MB (+9.4%) |

So the columns themselves are nearly free — 4% for two of them, 9% for all four, because
the chunks sit inside row groups the read already fetches and simply widen its spans. The
footer is what a styled view pays for, and it pays it once per session.

## 6. What a plan selects

`planView` over the 0.2 manifests, no network: row groups selected and the geometry bytes
their spans cover, at the viewer's three budget settings (`viewer/index.html`: 1.5k, 5k,
unlimited = 500,000 rows).

| artifact | view | budget 1,500 | budget 5,000 | budget 500,000 |
|---|---|---|---|---|
| `ca-fabric` | California | 13 rg · 1.16 MB | 13 rg · 1.16 MB | 51 rg · 4.51 MB |
| | LA metro | 7 rg · 0.64 MB | 7 rg · 0.64 MB | 54 rg · 4.63 MB |
| | downtown LA | 1 rg · 0.09 MB | 2 rg · 0.18 MB | 21 rg · 1.75 MB |
| `ca-buildings` | California | 8 rg · 1.70 MB | 8 rg · 1.70 MB | **512 rg · 103.90 MB** |
| | LA metro | 5 rg · 1.06 MB | 17 rg · 3.53 MB | 197 rg · 38.88 MB |
| | downtown LA | 6 rg · 1.25 MB | 14 rg · 2.84 MB | 148 rg · 27.09 MB |
| `ca-segments` | California | 8 rg · 1.87 MB | 8 rg · 1.87 MB | 128 rg · 26.97 MB |
| | LA metro | 4 rg · 0.93 MB | 4 rg · 0.93 MB | 128 rg · 25.82 MB |
| | downtown LA | 4 rg · 0.93 MB | 4 rg · 0.93 MB | 86 rg · 17.24 MB |
| `overture-us` | California | 3 rg · 0.13 MB | 3 rg · 0.13 MB | 26 rg · 1.17 MB |
| | LA metro | 5 rg · 0.25 MB | 10 rg · 0.47 MB | 64 rg · 2.38 MB |
| | downtown LA | 3 rg · 0.15 MB | 4 rg · 0.18 MB | 31 rg · 1.07 MB |

Viewports: California `[-124.5, 32.5, -114.1, 42.0]`, LA metro
`[-118.7, 33.7, -117.6, 34.4]`, downtown LA `[-118.30, 33.99, -118.20, 34.09]`.

**512 row groups is the largest plan measured**, and it is what the reader's concurrency
gate and its decode cache are sized against: uncoalesced, a Parquet reader issues one
fetch per column chunk per row group, so that plan is 1,024 simultaneous range requests.

## 7. Decoded size (why the decode cache is 192 MiB)

Same plans, fetched and decoded through `createHyparquetFetcher` with the cache budget
raised out of the way, reading `stats().cacheBytes`:

| plan | row groups | fetched | decoded | features / vertices |
|---|---|---|---|---|
| `ca-buildings` California, budget 5,000 | 8 | 1.70 MB | 2.16 MB | 4,370 / 131,192 |
| `ca-buildings` California, budget 500,000 | 512 | 103.90 MB | **140.42 MB** | 466,050 / 8,388,618 |
| `ca-segments` California, budget 500,000 | 128 | 26.97 MB | 34.63 MB | 214,091 / 2,097,159 |

Decoded is ~1.3x fetched here (float64 x/y plus offsets against zstd +
BYTE_STREAM_SPLIT chunks). `CACHE_BYTE_BUDGET` is 192 MiB = 201 MB, which holds the
largest single view measured with room to spare and stays well inside a tab's budget.

## 8. Range-read coalescing (`DEFAULT_RUN_BYTES`)

`coalescedBuffer` at four settings, over the rebuilt artifacts, geometry only. "statewide
L0" is the whole of L0; "zoom to a city" is `planView`'s answer for downtown LA at the
viewer's default 5,000-row budget, fetched run by run. Every configuration decodes
byte-identically — the harness asserts equal row/vertex/depth counts across all four.

| dataset | setting | statewide L0 reqs | bytes | wall | zoom reqs | bytes | wall |
|---|---|---|---|---|---|---|---|
| `ca-fabric` | baseline (per column chunk) | 26 | 1.16 MB | 0.4 s | 4 | 0.18 MB | 0.1 s |
| | `runBytes 0` | 13 | 1.16 MB | 0.2 s | 2 | 0.18 MB | 0.1 s |
| | 1 MB runs | 2 | 1.96 MB | 0.2 s | 2 | 1.96 MB | 0.2 s |
| | 2 MB runs | 1 | 2.05 MB | 0.3 s | 2 | 4.13 MB | 0.3 s |
| `ca-buildings` | baseline | 16 | 1.70 MB | 0.2 s | 28 | 2.84 MB | 0.7 s |
| | `runBytes 0` | 8 | 1.70 MB | 0.1 s | 14 | 2.84 MB | 0.5 s |
| | 1 MB runs | 2 | 1.82 MB | 0.2 s | 8 | 7.38 MB | 0.7 s |
| | 2 MB runs | 1 | 2.08 MB | 0.3 s | 5 | 10.03 MB | 0.8 s |
| `ca-segments` | baseline | 16 | 1.87 MB | 0.2 s | 8 | 0.93 MB | 0.1 s |
| | `runBytes 0` | 8 | 1.87 MB | 0.1 s | 4 | 0.93 MB | 0.1 s |
| | 1 MB runs | 2 | 1.99 MB | 0.2 s | 2 | 1.99 MB | 0.1 s |
| | 2 MB runs | 1 | 2.02 MB | 0.2 s | 1 | 2.02 MB | 0.1 s |

`runBytes = 0` halves requests for byte-identical transfers (two GeoArrow leaves become
one span; three chunks became one when artifacts still carried `lod_level`). Merging
further keeps cutting requests but never beat `runBytes = 0` on wall clock, and the bytes
it adds land exactly where a viewer spends its time: `ca-fabric`'s city view pays 11x the
bytes at 1 MB and 23x at 2 MB **for no reduction in requests at all** (2 either way).

## Reproducing all of it

Prerequisites: `pip install -e "packages/write[dev]"`, and `cd packages/layers && npm
install && npm run build` (the harnesses import `packages/layers/dist`, i.e. the shipped
code, not a copy of it).

**Build an artifact** (what §1 and §2 record):

    .venv/bin/co-geoparquet build INPUT.parquet OUTPUT.parquet
    .venv/bin/co-geoparquet inspect OUTPUT.gpqm          # header keys, per-level row groups/rows

`co-geoparquet build` prints rows, levels, Parquet bytes, manifest bytes and seconds; the six-row
build record for §1 is the JSON in the rebuild logs (one object per artifact, `label`,
`seconds`, `rows`, `levels`, `parquet_bytes`, `manifest_bytes`, `level_bytes`, and a
`layers` array of `{L, row_groups, rows, geom_MB}`).

**Reader measurements** (§3–§8) run in Node against the published objects. Each harness
imports `packages/layers/dist/src/{manifest,query,hyparquet,buffer}.js` and needs only
`hyparquet` + `hyparquet-compressors` installed, plus the six `.gpqm` files (fetch them
next to the harness — they are 5–140 KB):

    for n in ca-fabric ca-buildings ca-segments la-buildings la-segments overture-us; do
      curl -sO "https://463002504035-maptiler-engine.s3.amazonaws.com/cogp/$n.gpqm"
    done

- **§3 first paint, §4 manifest sizes, §5 attributes, §1 footers.** Open a fetcher with
  `createHyparquetFetcher({ parquetUrl, manifest })`, `await fetcher.ready`, then
  `fetchRowGroup` every L0 row group (`row_start`/`row_count` from
  `manifest.layers[0]`) behind an 8-way limiter, reading `fetcher.stats()` after each
  stage: `requests`, `bytes`, `footerBytes`, `cacheBytes`, and `ready.source`
  (`"manifest"` = footer-free). Pass `columns: ["class", "height"]` for §5. For the
  footer column of §1, hand `parquetMetadataAsync` (hyparquet) a buffer that counts its
  own range reads.
- **§6 plan cost.** `planView(manifest, bbox, budget)`, then sum
  `geometrySpan(layer, group)` widths over `plan.picked`. No network.
- **§7 decoded size.** The §3 loop with `cacheBytes` raised above the plan's size, over
  the §6 plans instead of L0 alone; read `stats().cacheBytes`.
- **§8 coalescing.** Wrap the range buffer in `coalescedBuffer(base, metadata, ["geometry"],
  { runBytes })` at `null` (unwrapped), `0`, `1 << 20` and `2 << 20`, drive `parquetRead`
  over the same row runs for each, and assert the decoded row/vertex counts match across
  configurations before comparing requests and bytes.

Times are wall clock from a laptop over the public internet; requests and bytes are
exact. Re-run any table before quoting it as current — the artifacts are immutable, but
the network is not.

## Older measurements

These are kept in the code comment or document that depends on them, because they compare
against something that no longer exists to measure. Each is labelled in place.

| number | what it measured | where it is quoted |
|---|---|---|
| L0 = 20.2 MB (`ca-buildings`), 31.5 MB (`ca-segments`); 98 / 159 row groups | the count-based LOD ladder these artifacts had before `level_bytes` | `packages/write/src/co_geoparquet/lod/feature_selector.py`, `packages/layers/src/buffer.ts` |
| 294 / 477 requests for a statewide L0 | the same artifacts read with `geometry` + `lod_level`, one request per column chunk | `packages/layers/src/buffer.ts` |
| 22.1 s / 31.5 MB, 42.4 s / 281.6 MB, 42.2 s / 1000.3 MB | three read-ahead strategies tried before span planning, on the 0.1 `ca-segments` artifact | `packages/layers/src/buffer.ts#planSpans` |
| 5.8 s median duration for a 66 KB chunk; 3042 MB heap of 4192 MB | a browser session against S3 over HTTP/1.1 | `packages/layers/src/buffer.ts`, `viewer/app.js` |
| 47,558,256 B reported as 46,661,322 B | GitHub Pages gzipping a Parquet, on the Texas artifact while it still carried `lod_level` | `packages/layers/src/buffer.ts#probeObject` |
| ~2,667 B/feature marginal, ~43 GB extrapolated | a naive whole-table (in-memory) build's marginal cost, from the `geoparquet-tiling` research repo | `docs/FORMAT.md`, `packages/write/src/co_geoparquet/io/sidecar.py` |
| 1,461 → 870 → 638 B/feature at 100k → 400k → 800k features | the streaming `VertexPipeline` path's marginal cost (falls as input grows, unlike the naive whole-table cost above), from the same research repo | `docs/FORMAT.md` |
| 403.63 s / 44.21 GB vs 440.12 s / 36.38 GB | in-memory vs streaming on a 125M-row Overture build | `docs/FORMAT.md` Appendix A.2 |
| 223.7 MB / 19,949 B / 2.22 MB per statewide trace vs layout B | the pyramid-major vs cell-major layout decision, in `geoparquet-tiling` | `docs/DESIGN.md` §5 |
| 1.85 MB against a 256 KB budget (7.1x) | row-count-only row-group planning on LA buildings, measured against the now-deleted `build/vertex.py` | source removed; the byte-bounded fix it motivated lives in `packages/write/src/co_geoparquet/build/rowgroup.py` and `build/feature_builder.py`, but this exact number is not quoted in either |
