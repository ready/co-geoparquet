# How a read works, on ten points

A worked example of what co-geoparquet stores and how a viewport turns into byte ranges.
Every number below is real output from `examples/ten-points/`. Reproduce it with:

```sh
python examples/ten-points/build_demo.py /tmp/co-geoparquet-ten-points
node   examples/ten-points/plan_demo.mjs /tmp/co-geoparquet-ten-points/out.gpqm
```

`plan_demo.mjs` calls the shipped planner, so `@ready.net/co-geoparquet-layers` must be
built (`npm run build` in `packages/layers`).

## The input

Ten points, six around downtown LA and four around SF, written in that order (not Hilbert
order). Built with cumulative targets `[2, 5, 10]` and `row_group_size=3`. A real build
derives its targets from the row count.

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

Hilbert ascends inside every level and resets at each level boundary (rows 1 → 2 drop from
`916197621134367329` to `915216079091945100`). The sort is:

```sql
ORDER BY lod_level, hilbert, _pos           -- build/point_builder.py (points)
ORDER BY lod_level, hilbert, feature_index  -- build/stages.py (lines/polygons)
```

So each level is a contiguous block, and its row groups are addressable as byte ranges.
The demo passes `lod_column=True` only to print each row's level; a normal build omits the
column, because the manifest's layer index is the level.

### Levels are cumulative and disjoint

Each point is in **exactly one** level. Targets are *cumulative totals*, not per-level sizes:
level 1 brings the running total from 2 to 5, so it holds 3 points.

So fetching only level 1 gets `SF-c, LA-d, LA-c` and misses `SF-d` and `LA-f`, the two most
important points. Levels 0..L are always drawn together.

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

`hilbert_start` has `n+1` entries for `n` row groups: entry `i` is where row group `i`'s
Hilbert run begins, and the sentinel bounds the last. Because it is sorted, "which row
groups intersect this Hilbert range" is a binary search. `row_start`/`row_count` turn a hit
into rows.

## 3. Planning a view

### LA close-up, bbox to byte ranges

Seven steps, all from `plan_demo.mjs` output.

**1. The viewport, in lon/lat**

```
west=-118.246  south=34.044  east=-118.234  north=34.056
```

**2. Quantise to the order-31 grid** (`lonlatToXY`): Web Mercator, scaled to integers,
because the Hilbert curve is defined on an integer grid.

```
x: 368376959 .. 368448542
y: 857448972 .. 857535367
```

**3. Choose a quadtree depth from the box size** (`depthForBox`) → `18`

Deeper means more, tighter ranges. This is the one place the viewport's *size* enters.

**4. Decompose the box into Hilbert ranges** (`hilbertRanges`) → 14 ranges

```
916197595032846336 .. 916197595099955200
916197595905261568 .. 916197596375023616
916197596509241344 .. 916197596643459072
916197596777676800 .. 916197597784309760
... 10 more
```

A 2-D box is not one interval on a 1-D curve, hence 14 ranges. They are capped at 32
(`maxRanges`), merging the smallest gaps first.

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

These are real HTTP `Range` headers. Each comes from `geometrySpan(layer, rg)`, the
manifest's `byte_offset_geom`/`byte_length_geom`, and matches the Parquet column chunks:
`L0rg0` is `(112, 172)` in the manifest, and `(112, 86)` + `(198, 86)` for the `x` and `y`
leaves in the Parquet footer, the same 172 bytes. GeoArrow's x and y leaves are written
adjacently, so one range per row group covers both.

**The file's footer is never read.** The manifest carries a trimmed copy of it (header keys
`footer` and `parquet_bytes`; see [FORMAT](/FORMAT#supplied-footer)), which the reader hands
to loaders.gl's `ParquetSource` in place of the file's own. Opening an artifact costs at
most a one-byte probe of the Parquet.

### SF close-up: same code, same file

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

**`L2rg1` (bytes 1008-1179) is never requested.** That row group is `LA-b, LA-a`, entirely
in Los Angeles, so an SF viewport skips it: 548 bytes instead of 720.

Both views fetch levels 0 and 1, because at this size each is one row group spanning both
cities. Coarse levels covering everything is normal; they are the small ones.

### What `covered` means

`coveredFraction` is overlap ÷ **the row group's own Hilbert span**, not a fraction of the
screen. `L2rg1` reads `1.00e+0` because it sits entirely inside the LA query box; the `e-6`
values are row groups spanning LA→SF where the query touches a sliver of the curve.

The planner estimates on-screen rows as `row_count × covered` instead of charging a row
group's full `row_count`, which would let one large, mostly off-screen row group use up the
budget and stop the plan at level 0. Hilbert locality makes covered span a good proxy for
rows in view. **It changes only the accounting; the bytes fetched are the same.**

## 4. Where the budget decides

Ten points never reach a budget. On a 10,064,611-point California build with budget 500,000:

| view        | zoom | level chosen | cumulative est. rows |
|-------------|------|--------------|----------------------|
| statewide   | 6    | 1            | 470,900              |
| LA metro    | 10   | 2            | 103,163              |
| LA district | 14   | 4            | 7,968                |
| LA street   | 14   | 4            | 325                  |

Statewide stops at level 1: levels 0+1 already come to ~471k, and level 2 would exceed the
budget. The zoom-14 views reach level 4 because it is the deepest level and the budget
affords it, not because z14 maps to level 4. They still select different row groups, which a
fixed zoom→LOD table could not express.

The loop is:

```js
if (cumEst + est > budget && L > 0) break;   // query.ts, planView
```

and every level accepted before the break is fetched:

```js
for (const { level, groups } of plan.picked) { ... }   // view-plan.ts, loadViewPlan
```

## 5. Fetching

Each selected row group is fetched with its own `fetchRowGroup` call, all of a level's
groups in flight at once. Adjacent groups are not merged here, because merged row bounds
would shift with the viewport and could not serve as decode-cache keys. loaders.gl's
`ParquetSource` reads each row group's column chunks as range reads, located from the
manifest's trimmed footer, or from the file's own footer when the manifest has none or a
requested column is outside it. `getTelemetry().source` reports which (`"manifest"` or
`"footer"`).

## Attribute columns

A view has everything it needs to *draw* from the manifest: geometry, and the level from the
layer the row group came from. To **style** by data, `COGeoParquetSource`'s
`columns: ["class", "height"]` carries top-level Parquet columns into each row group's Arrow
batch, where an accessor can read them (`data.data.getChild("height").get(index)`).

By default a build addresses every eligible passthrough column (`--attribute-offsets`), so
those columns are read without a footer read: `getTelemetry().source` stays `"manifest"` and
`footerBytes` stays `0`. A column the manifest does not address falls back to the file's
footer, and the reader names it in `footerReason`. The column chunks themselves sit inside
row groups the read already fetches, so they add little; the cost of the fallback is the
footer, which on a large artifact is megabytes. See
[Attribute columns and styling](/guide/attributes).

## See also

- [Format specification](/FORMAT): the normative GPQM3 spec.
- `packages/layers/src/query.ts`: `planView`, `coveredFraction`, `rowGroupsForRanges`.
- `packages/layers/src/loaders-reader.ts`: `chooseFooter`, the manifest path's reader.
