# Bring your own reader

The default fetcher is HTTP ranges into a Parquet decoder, but it is only a default.
`fetchRowGroup` replaces it.

```ts
fetchRowGroup?: RowGroupFetcher
```

```ts
type RowGroupFetcher =
  ({ level, start, end, signal }) => Promise<FeatureBatch>;
```

where `[start, end)` is a row range **in file order** and a `FeatureBatch` is

```ts
{ lodLevel, x, y, offsets, attributes?, vertexErr? }
```

— flat coordinate arrays plus one `Int32Array` of offsets per nesting level, and optionally
the passthrough columns and the per-vertex `vertex_err` bytes. `vertexErr` is what
[`simplify`](/guide/simplify) thresholds against, one value per vertex and aligned with
`x`/`y`; leave it out and `simplify` is a silent no-op, exactly as on an artifact that does
not carry the column.

Supply one to read through parquet-wasm, DuckDB-WASM, a server-side decoder, or something
that is not an HTTP-range-served object at all. The package's core then has no Parquet
dependency, and `hyparquet` need not be installed.

## Memoisation is yours

`{ level, start, end }` is a **row group's own identity** — unaffected by the viewport that
selected it — so it works directly as a memoisation key. That also means memoising is your
job in this mode; the default fetcher does exactly that, bounded by bytes
(`cacheBytes`, 192 MiB by default, because decoded is bigger than fetched: 103.90 MB of
row groups decode to 140.42 MB of Arrow, [Measurements §7](/MEASUREMENTS)).

```js
const cache = new Map();

new COGeoParquetLayer({
  id: "byo",
  manifestUrl: "https://…/ca-buildings.gpqm",
  fetchRowGroup: async ({ level, start, end, signal }) => {
    const key = `${level}:${start}:${end}`;
    let hit = cache.get(key);
    if (!hit) {
      hit = readRowsSomehow(start, end, signal);   // your decoder
      cache.set(key, hit);                          // cache the PROMISE, so two
    }                                               // concurrent views share one read
    return hit;
  },
})
```

Honour `signal`. A superseded plan aborts the reads it no longer needs, and a fetcher that
ignores the signal keeps them in flight — which is the difference between a pan that gets
cheaper as it settles and one that does not.

## What you still get

Everything above the fetch is unchanged: the manifest decode, the viewport-to-Hilbert-range
cover, the LOD climb against `budget`, the per-row-group sublayer identity `L{level}:{group}`
and the progressive draw, and the family → deck.gl class table.

What you give up is what the default fetcher owns: the byte probe, range coalescing, the
concurrency gate, the byte and decode caches, and the `ETag` pin. `onFetcher` is **not
called** in this mode, since you already hold whatever handle your reader came from — so
`ready` and `stats()` are yours to provide if your app wants them.

## Planning without a layer

If you want the plan and not the drawing — a server-side prefetcher, a cost estimator, a
test — the planner is exported from the barrel with no deck.gl dependency at all:

```js
import { readManifest, planView } from "@ready.net/co-geoparquet-layers";

const manifest = await readManifest("https://…/ca-buildings.gpqm");
// planView(manifest, bbox, budget = 500_000, options = {})
const plan = planView(manifest, [-118.5, 33.7, -117.5, 34.5], 5_000, { maxRanges: 32 });
```

The options are the Hilbert-range ones (`maxRanges`) plus `maxDilation`, the largest
`max_extent` a row group may widen the query box by before it is simply selected outright;
it defaults to the exported `DEFAULT_MAX_DILATION` (2^25 grid units) and is the same knob
the layer's `maxDilation` prop passes through.

The plan comes back as `{ level, picked, ranges, plannedRows, estimatedRows }` — `picked`
being one `{ level, groups }` entry per selected LOD level. Turning a selected row group
into a byte span is `geometrySpan(layer, group)`, also from the barrel, which returns
`[start, end)` from the layer's `byte_offset_geom`/`byte_length_geom` — one span whatever
the encoding, since the writer puts the GeoArrow `x` and `y` leaf chunks adjacently. It
throws rather than returning a sentinel when a layer declares no geometry range, so a
manifest this reader cannot address fails at the manifest rather than at a decode.

`examples/ten-points/plan_demo.mjs` is a worked example built from these same shipped
primitives rather than a reimplementation of them. Its output is traced line by line in
[How a read works](/WALKTHROUGH).

## Next

- [The deck.gl layer](/guide/deckgl-layer#props) — the props that still apply.
- [Format specification](/FORMAT) — what a from-scratch reader is held to.
