# How a read works, on ten points

A worked example of what co-geoparquet stores and how a viewport turns into byte ranges.
Every number below is real output from `examples/ten-points/`, not an illustration —
reproduce it with:

```sh
python examples/ten-points/build_demo.py /tmp/co-geoparquet-ten-points
node   examples/ten-points/plan_demo.mjs /tmp/co-geoparquet-ten-points/out.gpqm
```

`plan_demo.mjs` needs `@ready.net/co-geoparquet-layers` resolvable and built (`npm run build` in
`packages/layers`). It calls the shipped planner, not a reimplementation of it.

## The input

Ten points — six around downtown LA, four around SF — written in that order, which
is deliberately not Hilbert order. Built with cumulative targets `[2, 5, 10]` (a real build
derives its ladder from the row count — `[131_072, 524_288, 2_097_152, 8_388_608]` for 10M
points) and `row_group_size=3`.

## 1. What is stored

```
row  rg  lod  name              hilbert
  0   0    0  SF-d   915216059288788049   <-- level 0 block starts
  1   0    0  LA-f   916197621134367329
  2   1    1  SF-c   915216079091945100   <-- level 1 block starts
  3   1    1  LA-d   916197596308764506
  4   1    1  LA-c   916197628004724596
  5   2    2  SF-b   915216060162503353   <-- level 2 block starts
  6   2    2  SF-a   915216080077893372
  7   2    2  LA-e   916197627592863280
  8   3    2  LA-b   916197629429431854
  9   3    2  LA-a   916197629603274907
```

```
per-level counts : {0: 2, 1: 3, 2: 5}
cumulative       : {0: 2, 1: 5, 2: 10}   <- matches targets [2, 5, 10]
hilbert ascends WITHIN each level : True
hilbert ascends across WHOLE file : False
```

### LOD is the major sort key

Hilbert ascends inside every level and resets at each level boundary — look at rows
1 → 2, where it drops from `916197621134367329` back to `915216079091945100`. The
sort is:

```sql
ORDER BY lod_level, hilbert, _pos           -- build/density_builder.py (points)
ORDER BY lod_level, hilbert, feature_index  -- build/feature_builder.py (lines/polygons)
```

That is what makes each level a contiguous block, which is what makes a level's row
groups addressable as byte ranges.

The level is the sort key whether or not it is also written out as a column. The demo
above passes `lod_column=True` so it can print each row's level; a normal build leaves the
column out, because the manifest's layer index already is the level (docs/FORMAT.md,
"Output encoding").

### Levels are cumulative and disjoint

Each point is assigned **exactly one** level (`lod/density_selector.py` removes a point from
`unassigned` once placed). The derived targets are *cumulative totals*, not per-level
sizes: level 1's job is to bring the running total from 2 up to 5, so it holds 3
points.

**This is why "download the lod=1 range" fails.** That fetches `SF-c, LA-d, LA-c`
and omits `SF-d` and `LA-f` — the two most important points in the dataset. You
would render the leftovers with the headline features missing. Levels 0..L are drawn
together, always.

## 2. The manifest that indexes it

One layer per LOD level. 350 bytes for this file.

```
layer 0:  rg0  row_start=0  row_count=2  hilbert_start=915216059288788049
                                          916197621134367330   <- end sentinel
layer 1:  rg0  row_start=2  row_count=3  hilbert_start=915216079091945100
                                          916197628004724597   <- end sentinel
layer 2:  rg0  row_start=5  row_count=3  hilbert_start=915216060162503353
          rg1  row_start=8  row_count=2  hilbert_start=916197629429431854
                                          916197629603274908   <- end sentinel
```

`hilbert_start` is `n+1` entries for `n` row groups: entry `i` is where row group
`i`'s Hilbert run begins, and the trailing sentinel bounds the last one. Because it
is sorted, "which row groups intersect this Hilbert range" is a binary search.
`row_start`/`row_count` then turn a hit into actual rows to fetch.

## 3. Planning a view

### LA close-up, bbox to byte ranges

Seven steps, all from `plan_demo.mjs` output.

**1. The viewport, in lon/lat**

```
west=-118.246  south=34.044  east=-118.234  north=34.056
```

**2. Quantise to the order-31 grid** (`lonlatToXY`) — Web Mercator, then scaled to
integers, because the Hilbert curve is defined on an integer grid.

```
x: 368376959 .. 368448542
y: 857448972 .. 857535367
```

**3. Choose a quadtree depth from the box size** (`depthForBox`) → `18`

Depth controls how finely the box is chopped before being turned into curve
intervals. Deeper means more, tighter ranges: more precise, more of them. It is
derived from the box, which is the one place the viewport's *size* enters.

**4. Decompose the box into Hilbert ranges** (`hilbertRanges`) → 14 ranges

```
916197595032846336 .. 916197595099955200
916197595905261568 .. 916197596375023616
916197596509241344 .. 916197596643459072
916197596777676800 .. 916197597784309760
... 10 more
```

A 2-D box is not one interval on a 1-D curve, which is why there are 14 and not 1.
They are capped at 32 (`maxRanges`), merging the smallest gaps first when over.

**5. Per level, binary-search `hilbert_start` for intersecting row groups**

```
level 0: rg0(rows=2, covered=2.60e-6)                          est on-screen=0.000
level 1: rg0(rows=3, covered=4.53e-6)                          est on-screen=0.000
level 2: rg0(rows=3, covered=5.99e-6) rg1(rows=2, covered=1.00e+0)  est on-screen=2.000
=> levels 0..2, running est 2.000 / 100
```

**6. Row groups to rows** (`row_start` / `row_count`)

```
L0rg0: rows 0 .. 1
L1rg0: rows 2 .. 4
L2rg0: rows 5 .. 7
L2rg1: rows 8 .. 9
```

**7. Rows to byte ranges**, merging contiguous chunks

```
Range: bytes=112-283   (  172 B)  L0rg0
Range: bytes=404-591   (  188 B)  L1rg0
Range: bytes=712-899   (  188 B)  L2rg0
Range: bytes=1008-1179   (  172 B)  L2rg1

4 request(s), 720 bytes of geometry
```

Those are real HTTP `Range` headers. Each one comes from `geometrySpan(layer, rg)` —
the manifest's `byte_offset_geom`/`byte_length_geom` — and matches the Parquet column
chunks exactly: `L0rg0` is `(112, 172)` in the manifest, and `(112, 86)` + `(198, 86)`
for the `x` and `y` leaves in the Parquet footer, which is the same 172 bytes.

**The footer is never read** — and as of manifest layout 0.2 that is true of the
TypeScript reader too, not just of this walkthrough's arithmetic. `hyparquet.ts`
synthesizes the Parquet metadata its decoder needs from four header keys the manifest
now carries (`parquet_schema`, `codec`, `geometry_types`, `bbox`) plus the per-row-group
`num_values`, so opening an artifact costs one one-byte probe. On the California
buildings artifact the footer it no longer fetches is 10.40 MB.

One range per row group, whatever the encoding. A GeoArrow artifact keeps x and y in
separate Parquet leaves and a WKB artifact has one, but co-geoparquet writes the GeoArrow pair
adjacently, so the fetch was always their union — which is why 0.2 records the union
and nothing else. (Splitting the two leaves back apart is the *reader's* problem, and it
solves it without extra bytes: Parquet page headers are self-describing, so it walks
`num_values` worth of pages from the start of the range to find where `x` ends. See
`packages/layers/src/hyparquet.ts`'s `splitGeometrySpan`.)

### SF close-up — same code, same file

```
level 0: rg0(rows=2, covered=5.34e-6)
level 1: rg0(rows=3, covered=2.10e-6)
level 2: rg0(rows=3, covered=4.59e-6)
=> levels 0..2

Range: bytes=112-283   (  172 B)  L0rg0
Range: bytes=404-591   (  188 B)  L1rg0
Range: bytes=712-899   (  188 B)  L2rg0

3 request(s), 548 bytes of geometry
```

**`L2rg1` — bytes 1008-1179 — is never requested.** That row group is `LA-b, LA-a`,
entirely in Los Angeles, so an SF viewport does not pay for it. That is the pruning,
visible at ten rows: 548 bytes instead of 720.

Levels 0 and 1 are fetched by both views, because at this size each holds a single
row group spanning both cities. Coarse levels being near-global is normal and cheap
— they are the small ones.

### What `covered` means

`coveredFraction` is overlap ÷ **the row group's own Hilbert span** — not a fraction
of the screen. `L2rg1` reads `1.00e+0` because that row group sits entirely inside
the LA query box. The `e-6` values are row groups spanning LA→SF where the query
touches a sliver of the curve.

It exists because charging a row group's full `row_count` is what broke deep zoom: a
10,000-row group exhausted a 20,000 budget when ~50 of its rows were on screen, so
the plan never climbed past L0 and the map showed a sparse scatter. Hilbert
preserves locality, so covered span is a good proxy for rows in view. **It changes
only the accounting — the bytes fetched are identical.**

## 4. Where the budget decides

Ten points cannot show this; everything is far under any budget. From a real
10,064,611-point California build, budget 500,000:

| view        | zoom | level chosen | cumulative est. rows |
|-------------|------|--------------|----------------------|
| statewide   | 6    | 1            | 470,900              |
| LA metro    | 10   | 2            | 103,163              |
| LA district | 14   | 4            | 7,968                |
| LA street   | 14   | 4            | 325                  |

Statewide stops at level 1 because levels 0+1 already come to ~471k and level 2
would exceed the budget. LA district reaches level 4 — the deepest that exists — with
~8k rows on screen, because the whole pyramid fits.

The three zoom-14 views all land on level 4, but not because z14 maps to 4: it is the
last level available and the budget affords it. They still select different row
groups (6 vs 5), which a zoom→LOD table could not express.

These numbers survived the 0.2 rebuild unchanged, and verifiably so: the point pipeline
cuts its ladder by cumulative ROW COUNT (`targets`), which `level_bytes` does not touch,
and the rebuilt `ca-fabric` manifest's `hilbert_start`, `row_start` and `row_count`
arrays compare equal to the 0.1 manifest's, layer for layer and value for value. The
geometry pipeline is the one the byte-capped ladder reshapes — statewide L0 there went
from 98 row groups to 8 (`docs/MEASUREMENTS.md` §2).

The loop is literally:

```js
if (cumEst + est > budget && L > 0) break;   // query.ts, planView
```

and every level accepted before the break is fetched:

```js
for (const { level, groups } of plan.picked) { ... }   // view-plan.ts, loadViewPlan
```

## 5. Fetching

Each selected row group is fetched on its own — one `fetchRowGroup` call per row
group, all of a level's groups in flight at once. A statewide plan on the California
points file selects 51 row groups at the 500,000-row budget §4 uses, so that is 51
calls; 13 at the viewer's default 5,000, which stops at level 0. *Adjacent* groups are
deliberately not merged into row runs here: a run's row bounds shift with the viewport,
which makes them useless as a decode-cache key, and the requests are already coalesced a
layer lower down — `packages/layers/src/buffer.ts` plans one byte range per row group,
either from the ranges the manifest itself carries (`planSpansFromRanges`) or from the
Parquet footer (`planSpans`, for a requested column the manifest does not address).

Which of those two it is shows up in `fetcher.stats().source` and in the demo viewer's
"offsets from" row. Measured on the shipped Texas artifact (47.48 MB, 5M points, 501 row
groups) — one file, one set of row groups, read both ways, served from a local file so
the footer read is the only difference. The footer row is the same 0.2 manifest with its
footer-free header keys removed, which is the read path every 0.1 artifact takes:

| | open (`ready`) | first row group drawn | whole statewide L0 (13 row groups) |
|---|---|---|---|
| footer path | 6 ms · 1 req · 524.3 KB | 12 ms · 2 req · 637.7 KB | 81 ms · 14 req · 1.95 MB |
| 0.2, footer-free | 1 ms · 0 req · 0 B | 7 ms · 1 req · 113.4 KB | 78 ms · 13 req · 1.42 MB |

The gap grows with the file, because a Parquet footer grows with the row-group count
while a manifest header does not. Over S3 on the 2.14 GB California buildings artifact
(8,849 row groups, 10.40 MB footer), first pixels go from 699 ms / 10.61 MB to
137 ms / 218.3 KB — and the whole statewide L0, all 8 row groups of it, from
785 ms / 12.10 MB to 216 ms / 1.70 MB.


## Attribute columns

Geometry and the LOD level are what a view needs to *draw* — and it has both from the
manifest alone, the level being the layer the row group came from (no `lod_level` column
is read, or even required to exist). A view that wants to **style** by the data needs
more. `createHyparquetFetcher({ columns: ["class", "height"] })`
carries any top-level Parquet column through to each row group's Arrow batch, so a
deck.gl accessor can read it (`data.data.getChild("height").get(index)`).

Where those chunks are is the question, and the manifest usually answers it. A build
addresses every eligible passthrough column by default (`--attribute-offsets`), recording
each one's byte range per row group, so the fetcher plans an attribute span exactly the way
it plans a geometry span — through `planSpansFromRanges`, coalesced with the geometry
ranges it already asked for, and with no footer read at all. `stats().source` stays
`"manifest"` and `stats().footerBytes` stays `0`.

The footer is the fallback, for a column the manifest does not address: one built with
`--attribute-offsets none`, or a column narrowed out of the set. `planManifestGeometry`
names the offending column in `ready.footerReason` rather than quietly dropping to the slow
path. On the California buildings statewide L0 (8 row groups, 4,370 features, 131,192
vertices), whose manifest addresses nothing:

| columns carried | offsets from | open | whole L0 | payload past the footer |
|---|---|---|---|---|
| geometry only | manifest | 0 req · 0 B | 8 req · 1.70 MB | 1.70 MB |
| `["class", "height"]` | footer | 2 req · 10.40 MB | 10 req · 12.17 MB | 1.77 MB (+4.1%) |
| all 4 (`id`, `class`, `subtype`, `height`) | footer | 2 req · 10.40 MB | 10 req · 12.26 MB | 1.86 MB (+9.4%) |

The columns themselves are close to free either way — their chunks sit inside row groups
the read already fetches, so two cost 4% more payload and all four cost 9%. What the
unaddressed case adds is the one-off 10.40 MB for the footer that locates them. Addressing
them at build time is what removes that line from the table; the price moves to the
manifest, which grows by about a fifth per addressed column
([Attribute columns](guide/attributes.md)).


## See also

- `docs/FORMAT.md` — normative GPQM3 spec.
- `docs/MEASUREMENTS.md` — every number quoted here, on the real artifacts, and how to
  re-run it.
- `packages/layers/src/query.ts` — `planView`, `coveredFraction`, `rowGroupsForRanges`.
- `packages/layers/src/hyparquet.ts` — `planManifestGeometry`, `splitGeometrySpan`.
