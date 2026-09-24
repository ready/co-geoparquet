# The deck.gl layer

`@ready/co-geoparquet-layers` is a TypeScript package: a manifest decoder, a
viewport-to-byte-range query planner, and a deck.gl layer integration (strict mode, 345
tests).

## Install and import

It is published to GitHub Packages, which serves the `@ready` scope. With the registry and
a token configured as [Installing](/guide/installing#node-ready-co-geoparquet-layers)
describes:

```sh
npm install @ready/co-geoparquet-layers
```

To work on the package itself, from a checkout of this repository:

```sh
cd packages/layers
npm install
npm run build     # tsc -p tsconfig.json -> dist/
npm test          # node --test dist/test/*.test.js
```

`dist/` is gitignored, so that build is not optional in a checkout: the layer is imported
from it, and the docs site and the demo viewer both read it from there.

Peer dependencies: **`@deck.gl/core` 9.3**, **`@geoarrow/deck.gl-geoarrow` 0.4** (which
brings its own deck.gl layer packages and `@geoarrow/geoarrow-js`), **`apache-arrow`
15+**, and **`@loaders.gl/geoarrow` 4.4** — the last one required even for a barrel-only
import, since `layer-support.ts` reaches its `getGeoArrowGeometryInfo` statically. `hyparquet` and `hyparquet-compressors` are *optional*
peers: the layer reaches them through a dynamic `import()` of the package's `./hyparquet`
export, so a consumer who passes [their own `fetchRowGroup`](/guide/byo-reader) never
installs them. **`parquet-wasm` 0.6** is optional for the same reason and by the same
mechanism — it is reached only through `./plain`, on the manifest-less
[plain path](/guide/plain-geoparquet), and it carries a 5.5 MB wasm binary nobody who only
opens real artifacts should have to install. Check `peerDependenciesMeta` in
`packages/layers/package.json` for the current set, since only the paths you actually use
need installing.

### Why the layer has its own subpath

`package.json`'s `exports` map publishes four entries: `.` (the barrel — manifest decode,
`planView`, `ObjectChangedError`), `./layers` (the deck.gl layer, `COGeoParquetLayer`),
`./hyparquet` (the default fetcher, `createHyparquetFetcher`) and `./plain` (the
manifest-less reader, `openPlainParquet`).
`COGeoParquetLayer` is **not in the barrel**, because importing it
pulls in `@geoarrow/deck.gl-geoarrow`, whose published ESM build does not resolve under
plain Node — so re-exporting it from the barrel would break
`import { decodeManifest } from "@ready/co-geoparquet-layers"` for consumers who never construct a layer.

It has a subpath of its own instead, `./layers`, so a consumer that draws imports from there
and one that only decodes manifests never loads deck.gl:

```js
import { COGeoParquetLayer } from "@ready/co-geoparquet-layers/layers";
```

A deep path such as `@ready/co-geoparquet-layers/dist/src/layers.js` will not resolve —
the `exports` map refuses undeclared subpaths (`ERR_PACKAGE_PATH_NOT_EXPORTED`) — so use
the subpath. The [demo viewer](/viewer) is served from the repository without an install, so it reaches
the same module by relative path:

```js
import { COGeoParquetLayer } from "../packages/layers/dist/src/layers.js";
```

::: warning Import-map note
In a browser the layer's dynamic `import()` resolves as `./hyparquet.js` (or `./plain.js`
on the manifest-less path), a relative URL next to the compiled layer — so the page's import
map must be able to resolve *that module's* own bare `hyparquet` /
`hyparquet-compressors` / `parquet-wasm` specifiers, not just the layer's. `parquet-wasm`
additionally fetches its own `.wasm` beside its ESM entry, so the mapped URL has to be one
that resolves. `viewer/index.html` is a worked example of both.
:::

## The minimal layer

```js
new COGeoParquetLayer({ id: "buildings", manifestUrl: "https://…/ca-buildings.gpqm" })
```

That is the whole minimal case: given a manifest URL the layer resolves the companion
Parquet from the manifest's own `parquet` field, plans the viewport, and streams the
selected row groups. It builds the default hyparquet-backed fetcher itself — byte probe,
range coalescing, byte cache, concurrency gate, abortable reads, per-row-group decode cache
— and it picks its own sublayer (Scatterplot / Path / Polygon) from the geometry family the
data turns out to contain, read off the batch's `ARROW:extension:name`.

## Coming from a regular deck.gl layer

It *is* an ordinary `CompositeLayer`, so everything on `CompositeLayerProps` behaves
normally: `id`, `visible`, `opacity`, `pickable`, `autoHighlight`, `coordinateSystem`,
`updateTriggers`, the lifecycle, the prop diffing. The nearest thing in deck.gl proper is
`TileLayer` / `MVTLayer` — self-fetching, composite, with a `renderSubLayers`-shaped escape
hatch.

Three things are genuinely different.

**There is no `data` prop.** Exactly one of `manifestUrl` / `manifest` / `parquetUrl` names
the artifact and the layer owns the fetching. `fetchRowGroup` swaps the reader out; nothing
hands it rows.

**Accessors are nested per geometry family, not top-level.** A regular layer takes
`getFillColor` directly. Here the family is discovered from the data — it is read off the
batch's `ARROW:extension:name`, never declared — so accessors go in the bucket that matches
the geometry the artifact turns out to hold, and the other buckets are ignored:

```js
new COGeoParquetLayer({
  id: "mixed",
  manifestUrl: "https://…/whatever.gpqm",
  pointProps:   { getRadius: 4 },                 // used if it is Point
  lineProps:    { getWidth: 2 },                  // used if it is LineString
  polygonProps: { getFillColor: [110, 118, 132] } // used if it is Polygon/MultiPolygon
})
```

`id` and `data` are `Omit`ted from all three — the layer owns them, because the id is what
makes a pan cheap and the data is one row group's batch.

**Accessor functions take `{ index, data }`, not `(d)`.** This is the one that bites. The
batch is columnar, so there is no per-row object to hand you:

```js
// ✗ the reflex from every other deck.gl layer — `d` is undefined
polygonProps: { getFillColor: (d) => palette[d.properties.class] }

// ✓ index into the batch yourself
polygonProps: {
  getFillColor: ({ index, data }) => {
    const column = data.data.getChild("class");
    return column ? palette[column.get(index)] : [110, 118, 132];
  },
  updateTriggers: { getFillColor: "class" },
}
```

`data.data` is the row group's Arrow `RecordBatch`. Any column you asked for through
[`columns`](/guide/attributes) is a field on it, and `lod_level` is always there.

A third form exists that has no deck.gl analogue: these accessors also accept an **Arrow
column directly** (`FloatAccessor` is `arrow.Data<arrow.Float> | …`, `ColorAccessor` is
`arrow.Data<FixedSizeList<Uint8>> | …`), which is uploaded to the GPU without a per-row
callback. It needs the batch in hand, so it is reachable from the
[`sublayer` factory](#drawing) — where `props.data` is that batch — and not from the static
`pointProps` / `lineProps` / `polygonProps` objects.

**And two prop groups have no deck.gl equivalent at all:** read planning (`budget`,
`maxRanges`, `simplify`, `maxDilation`, `concurrency`, `cacheBytes`, `columns`,
`debounceMs`, `missingManifest`) and streaming callbacks (`onPlan`, `onRowGroup`,
`onLodLoad`, `onFetcher`).

## What happens on load

On a manifest 0.2 artifact the open reads **no Parquet footer at all**: the manifest's
header carries the bbox, geometry types, codec and Parquet schema, and its layers carry
the geometry byte offsets, so the only network the open does is a one-byte range probe for
the object's length and `ETag`.

Then each viewport change is debounced, planned once, and fetched **progressively**: one
sublayer per row group under the stable id `L{level}:{group}`, drawn as it arrives.

That id is also what makes a pan cheap. deck.gl matches sublayers by id, so the row groups
the new view still selects keep their sublayers *and* their `data` prop object and are not
re-uploaded to the GPU, while the ones it dropped are finalized and the ones it gained are
added.

Progressive matters most where plans are big: a statewide California buildings view is
8 row groups / 1.70 MB at the viewer's 5,000-row budget but 512 row groups / 103.90 MB at
its unlimited 500,000-row one ([Measurements §6](/MEASUREMENTS)) — and even at the small
one, the first row group is drawn at 181 ms against 321 ms for the last (§3).

## Props

### Where the data comes from

| Prop | Type | Notes |
|---|---|---|
| `manifestUrl` | `string` | Fetched and gzip-decoded once when the layer initializes |
| `manifest` | `Manifest` | A manifest you already have in hand — for tests, SSR, or sharing one fetch across several layers |
| `parquetUrl` | `string` | **Alone:** names the artifact by its Parquet file, and the manifest is looked for beside it. **Alongside a manifest:** the companion-Parquet override — normally unnecessary, but required when the manifest is passed inline, or when the Parquet lives somewhere the manifest does not name (a mirror, a signed URL) |
| `missingManifest` | `"error" \| "plain"` | What to do when a `.parquet` URL has no manifest beside it. Default `"plain"` — see [Plain GeoParquet](/guide/plain-geoparquet) |
| `fetchRowGroup` | `RowGroupFetcher` | [Bring your own Parquet reader](/guide/byo-reader) |

Exactly one of `manifestUrl` / `manifest` / `parquetUrl` identifies the artifact: passing
`manifestUrl` and `manifest` together throws, and so does passing none of the three.
`parquetUrl` is the exception that is not a conflict — beside either manifest prop it keeps
its older meaning as the companion-Parquet override (the manifest is still the source), and
only a `parquetUrl` given *alone* means "go find the manifest beside this file".

::: info Read once, at init
`manifestUrl`, `manifest`, `parquetUrl`, `fetchRowGroup` and `columns` are all read
**once**, when the layer initializes, because they decide how the fetcher reads. Give the
layer a new `id` to change any of them. (`columns` is the exception on the
[plain path](/guide/plain-geoparquet): it is ignored outright rather than read once, so
recolouring by another attribute there needs neither a new `id` nor a refetch.)
:::

### Planning and fetching

| Prop | Default | Notes |
|---|---|---|
| `budget` | `60000` | Rows expected *on screen* (not rows fetched) before the plan stops climbing to a finer LOD level |
| `maxRanges` | `32` | Cap on the Hilbert ranges derived from the viewport |
| `maxDilation` | `2^25` grid units | Largest `max_extent` a row group may widen the viewport query by; a row group claiming more is fetched outright instead of dilating the whole level |
| `debounceMs` | `200` | Delay between a viewport/prop change and the next fetch, so a pan gesture does not re-plan every frame |
| `simplify` | `1` | Screen-pixel tolerance for geometry thinning, or `false` for none — see [Simplify by zoom](/guide/simplify) |
| `columns` | `null` | Passthrough attribute columns to carry through to every batch, e.g. `["class", "height"]` — see [Attribute columns](/guide/attributes). Ignored on the [plain path](/guide/plain-geoparquet), where every column is carried anyway |
| `concurrency` | `8` | Range reads in flight, for the default fetcher. Sized for HTTP/1.1's ~6 connections per origin; try 16–32 behind an HTTP/2 CDN |
| `cacheBytes` | 192 MiB | Decode-cache budget, for the default fetcher. Bounded by bytes, not entries, because row-group sizes vary by two orders of magnitude |

`budget` is the one to reach for first. [Measurements §6](/MEASUREMENTS) is a table of what
the same three views select at three budgets, and the spread is large: statewide
`ca-buildings` is 8 row groups / 1.70 MB at 1,500 or 5,000 rows and 512 row groups /
103.90 MB at 500,000.

`cacheBytes` is 192 MiB because decoded is bigger than fetched: 103.90 MB of fetched row
groups decode to 140.42 MB of Arrow ([Measurements §7](/MEASUREMENTS)).

### Drawing

| Prop | Notes |
|---|---|
| `pointProps` | Forwarded to the internal `GeoArrowScatterplotLayer` when the geometry turns out to be Point |
| `lineProps` | Forwarded to the internal `GeoArrowPathLayer` for LineString |
| `polygonProps` | Forwarded to the internal `GeoArrowPolygonLayer` for Polygon / MultiPolygon |
| `sublayer` | `(family, props) => Layer \| null` — replaces the built-in family → class table entirely |

`sublayer` receives `props` already complete — a stable id, the row group's batch as
`data`, and the matching `pointProps`/`lineProps`/`polygonProps` — so
`new WhateverLayer(props)` is a full implementation. Returning `null` draws nothing while
keeping the fetch/decode path running, which is how you isolate a memory leak.

`family` comes from the data's own `ARROW:extension:name`, never from a prop, so one
factory can serve an artifact whose shape it does not know in advance.

#### By geometry type

The bucket that applies is decided by the artifact, so these are three independent
examples, not three layers. Each shows the two accessor forms reachable from a static
props object: a constant, and a `{ index, data }` function.

**Point** — forwarded to `GeoArrowScatterplotLayer`:

```js
new COGeoParquetLayer({
  id: "sensors",
  manifestUrl: "https://…/sensors.gpqm",
  columns: ["reading"],
  pointProps: {
    radiusUnits: "pixels",
    getRadius: 3,
    radiusMinPixels: 1.5,
    radiusMaxPixels: 6,
    getFillColor: ({ index, data }) => {
      const column = data.data.getChild("reading");
      const value = column ? column.get(index) : null;
      return value == null ? [130, 130, 130] : ramp(value);
    },
    updateTriggers: { getFillColor: "reading" },
  },
})
```

**LineString** — forwarded to `GeoArrowPathLayer`:

```js
new COGeoParquetLayer({
  id: "roads",
  manifestUrl: "https://…/roads.gpqm",
  lineProps: {
    widthUnits: "pixels",
    getWidth: 2,
    widthMinPixels: 1,
    getColor: [90, 140, 200],
  },
})
```

**Polygon / MultiPolygon** — forwarded to `GeoArrowPolygonLayer`:

```js
new COGeoParquetLayer({
  id: "buildings",
  manifestUrl: "https://…/ca-buildings.gpqm",
  polygonProps: {
    filled: true,
    stroked: false,
    getFillColor: [110, 118, 132],
  },
})
```

Colouring any of them by an attribute column is the same shape in each case — request the
column with `columns`, read it with `data.data.getChild(name).get(index)`, and set an
`updateTriggers` entry. [Attribute columns and styling](/guide/attributes) covers the rules
and what carrying a column costs.

Colouring by LOD level needs no `columns` at all, since every batch carries `lod_level`:

```js
polygonProps: {
  getFillColor: ({ index, data }) => LOD_PALETTE[data.data.getChild("lod_level").get(index)],
}
```

### Callbacks

| Prop | Payload | Notes |
|---|---|---|
| `onPlan` | `{ bbox, plan, manifest }` | Right after `planView` runs, before any fetch |
| `onRowGroup` | `{ level, group, rows, arrived, planned, verticesDecoded, verticesDrawn }` | As each row group arrives — the only progress signal that moves while a view loads; `arrived / planned` is a progress fraction |
| `onLodLoad` | `{ level, features, rowGroups, verticesDecoded, verticesDrawn, qMin }` | Once, when the *last* row group of a view has landed — long after the first pixels |
| `onError` | `unknown` | [Real failures only](/guide/errors) |
| `onFetcher` | `COGeoParquetSource \| null` | Once, with the source the layer built for itself; `null` when the layer is finalized and has disposed it |

`onRowGroup`'s `verticesDecoded` / `verticesDrawn` are the running counterparts of
`onLodLoad`'s whole-view figures, so a HUD can show
[thinning](/guide/simplify) while a view is still loading.

`onFetcher` is how an app reaches the two things only the fetcher knows:

- **`ready`** — the artifact's bbox (for framing the camera), its byte length, the `ETag`
  reads are pinned to, and `source`: `"manifest"` for a footer-free read, `"footer"`
  otherwise, `"plain"` for a manifest-less read.
- **`stats()`** — bytes and requests actually on the wire, cache occupancy,
  `coalescedSpans`, `footerBytes`, and `etagEnforcement`.

It is not called when you supplied your own `fetchRowGroup`, since you already hold
whatever handle it came from.

The type is `COGeoParquetSource` — `ready` / `schema()` / `stats()` / `dispose()`. It
deliberately exposes no `fetchRowGroup`, because the two read paths do not share one:
a manifest-backed read hands over the hyparquet fetcher, which has one, and
a [plain read](/guide/plain-geoparquet) hands over the parquet-wasm source, which has no
`FeatureBatch` stage to expose one from. Everything an app reads off this handle is common
to both.

## A fuller example

```js
import { COGeoParquetLayer } from "@ready/co-geoparquet-layers/layers";

let fetcher = null;

const layer = new COGeoParquetLayer({
  id: "buildings",
  manifestUrl: "https://…/ca-buildings.gpqm",

  budget: 5_000,          // a small first paint; raise it for detail
  simplify: 1,            // one screen pixel of vertex tolerance
  concurrency: 16,        // behind an HTTP/2 CDN

  polygonProps: { getFillColor: [110, 118, 132], filled: true, stroked: false },

  onFetcher: (f) => {
    fetcher = f;
    // `ready.bbox` is the artifact's own extent, straight from the manifest header —
    // available before a single row group has been fetched, so the camera can be framed
    // on the data rather than on a guess.
    // `bbox` is `null` when the artifact does not say, so guard it.
    if (f) f.ready.then(({ bbox }) => bbox && frameCamera(bbox));
  },
  onRowGroup: ({ arrived, planned }) => setProgress(arrived / planned),
  onError: (err) => showError(err),
});
```

Every layer prop is documented at its definition in `packages/layers/src/layers.ts`, which
stays the reference.

## Next

- [Attribute columns and styling](/guide/attributes)
- [Simplify by zoom](/guide/simplify)
- [Plain GeoParquet](/guide/plain-geoparquet) · [Bring your own reader](/guide/byo-reader) ·
  [Errors](/guide/errors)
