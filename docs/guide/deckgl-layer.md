# The deck.gl layer

`@ready.net/co-geoparquet-layers` is a TypeScript package: a manifest decoder, a
viewport-to-byte-range query planner, a loaders.gl 5 `DataSource` ([`COGeoParquetSource`](/guide/source))
and a deck.gl layer on top of it (strict mode).

## Install and import

It is published to npmjs.com; [Installing](/guide/installing#node-ready-net-co-geoparquet-layers)
covers the peer dependencies:

```sh
npm install @ready.net/co-geoparquet-layers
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

Peer dependencies: **`@deck.gl/core`** and **`@deck.gl/layers` 10.0.0-alpha.3**,
**`@math.gl/geometry` 5.0.5+** (earcut, for polygon fills), **`@loaders.gl/core` 5.0.5+**,
**`@loaders.gl/tables` 5.0.5+** and **`apache-arrow` 21+**. `@loaders.gl/tables`'
`ParquetSource` reads every row group, on the manifest path and the manifest-less
[plain path](/guide/plain-geoparquet) alike; it is reached through a dynamic `import()`, so
the main entry does not load it. Check `packages/layers/package.json` for the current set.

### Why the layer has its own subpath

`package.json`'s `exports` map publishes three entries: `.` (the barrel — `COGeoParquetSource`,
manifest decode, `planView`, `ObjectChangedError`), `./layers` (the deck.gl layer,
`COGeoParquetLayer`), and the deprecated `./plain` (`openPlainParquet`), which stays for one
more release. The source reaches it for you; new code does not import it.
`COGeoParquetLayer` is **not in the barrel**, because importing it
pulls in deck.gl, an optional peer dependency — so re-exporting it from the barrel would make
`import { decodeManifest } from "@ready.net/co-geoparquet-layers"` require deck.gl for
consumers who never construct a layer.

It has a subpath of its own instead, `./layers`, so a consumer that draws imports from there
and one that only decodes manifests never loads deck.gl:

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";
```

A deep path such as `@ready.net/co-geoparquet-layers/dist/src/layers.js` will not resolve —
the `exports` map refuses undeclared subpaths (`ERR_PACKAGE_PATH_NOT_EXPORTED`) — so use
the subpath. The [demo viewer](/viewer) is served from the repository without an install, so it reaches
the same module by relative path:

```js
import { COGeoParquetLayer } from "../packages/layers/dist/src/layers.js";
```

::: warning Import-map note
In a browser the source's dynamic `import()` resolves as `./loaders-reader.js` (or
`./plain.js` on the manifest-less path), a relative URL next to the compiled layer — so the
page's import map must be able to resolve *that module's* own bare
`@loaders.gl/tables/parquet` / `@loaders.gl/core` specifiers, not just the layer's. `viewer/index.html` is a worked example.
:::

## The minimal layer

```js
new COGeoParquetLayer({ id: "buildings", source: "https://…/ca-buildings.parquet" })
```

That is the whole minimal case: given the Parquet URL the layer builds a
[`COGeoParquetSource`](/guide/source), which finds the companion `ca-buildings.gpqm` beside
it, plans the viewport, and streams the selected row groups — byte probe,
range coalescing, byte cache, concurrency gate, abortable reads, per-row-group decode cache
all live in the source — and the layer picks its own sublayer (Scatterplot / Path / Polygon) from the geometry family the
data turns out to contain, read off the batch's `ARROW:extension:name`.

## Coming from a regular deck.gl layer

It *is* an ordinary `CompositeLayer`, so everything on `CompositeLayerProps` behaves
normally: `id`, `visible`, `opacity`, `pickable`, `autoHighlight`, `coordinateSystem`,
`updateTriggers`, the lifecycle, the prop diffing. The nearest thing in deck.gl proper is
`TileLayer` / `MVTLayer` — self-fetching, composite, with a `renderSubLayers`-shaped escape
hatch.

Three things are genuinely different.

**There is no `data` prop.** `source` (a Parquet URL, or a `COGeoParquetSource` you built)
names the artifact and the layer owns the fetching; nothing hands it rows. To feed a
deck.gl layer batches yourself, use the [source on its own](/guide/source).

**Accessors are nested per geometry family, not top-level.** A regular layer takes
`getFillColor` directly. Here the family is discovered from the data — it is read off the
batch's `ARROW:extension:name`, never declared — so accessors go in the bucket that matches
the geometry the artifact turns out to hold, and the other buckets are ignored:

```js
new COGeoParquetLayer({
  id: "mixed",
  source: "https://…/whatever.parquet",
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
`onLodLoad`, `onSource`).

## What happens on load

On a manifest 0.2 artifact the source's open reads **no Parquet footer at all**: the manifest's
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
| `source` | `string \| COGeoParquetSource` | A Parquet URL, or a source you built (`createCOGeoParquetSource`, or `createDataSource(url, [COGeoParquetSourceLoader])`) to share its options and `core.fetch`. A URL is read through a source the layer builds, owns and closes; one you pass in is yours to close. The manifest is always the companion `<name>.gpqm` beside the Parquet |
| `parquetUrl` | `string` | **Deprecated:** a shorthand for a string `source`. Setting both to different values is an error, reported through `onError` |
| `missingManifest` | `"error" \| "plain"` | What to do when a `.parquet` URL has no manifest beside it. Default `"plain"` — see [Plain GeoParquet](/guide/plain-geoparquet). Applies to a URL `source` only |

::: warning Upgrading from an earlier release
The `manifestUrl`, `manifest`, `fetchRowGroup`, `onFetcher` and `renderer` props are gone. The layer
reports any of them it still finds through `onError` (or one `console.warn` when `onError` is
unset) and otherwise ignores it.

- `manifestUrl` / `manifest` → `source`. To read a manifest from somewhere else, put it beside
  the Parquet as `<name>.gpqm`.
- `fetchRowGroup` → `source`. To read through another Parquet reader, use the
  [source](/guide/source) and hand its batches to your own layer.
- `onFetcher` → `onSource`, which hands you the `COGeoParquetSource`. Its methods replace the
  old handle's: `ready` → `getMetadata()`, `schema()` → `getColumns()`, `stats()` →
  `getTelemetry()`, `dispose()` → `close()`.
- `renderer` → nothing. The layer no longer uses `@geoarrow/deck.gl-geoarrow`: deck.gl's own
  layers draw every geometry ([Drawing](#drawing)). Drop that package and its npm
  `overrides` entry, and add `@deck.gl/layers` and `@math.gl/geometry` if the app does not
  already have them. `pointProps` / `lineProps` / `polygonProps` keep their names, accessor
  forms included. A `sublayer` factory that builds GeoArrow layers still works, as long as
  the app installs `@geoarrow/deck.gl-geoarrow` itself: the props it receives have not
  changed.
:::

::: info Read once, at init
`source`, `columns`, `concurrency`, `cacheBytes` and `missingManifest` are read **once**, when
the layer initializes a source it builds, because they decide how the source reads. Give the
layer a new `id` (or pass a new source) to change any of them. (`columns` is the exception on
the [plain path](/guide/plain-geoparquet): it is ignored outright rather than read once, so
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
| `concurrency` | `8` | Range reads in flight, for the source the layer builds. Sized for HTTP/1.1's ~6 connections per origin; try 16–32 behind an HTTP/2 CDN |
| `cacheBytes` | 192 MiB | Decode-cache budget, for the source the layer builds. Bounded by bytes, not entries, because row-group sizes vary by two orders of magnitude |

`budget` is the one to reach for first. [Measurements §6](/MEASUREMENTS) is a table of what
the same three views select at three budgets, and the spread is large: statewide
`ca-buildings` is 8 row groups / 1.70 MB at 1,500 or 5,000 rows and 512 row groups /
103.90 MB at 500,000.

`cacheBytes` is 192 MiB because decoded is bigger than fetched: 103.90 MB of fetched row
groups decode to 140.42 MB of Arrow ([Measurements §7](/MEASUREMENTS)).

### Drawing

| Prop | Notes |
|---|---|
| `pointProps` | Forwarded to the internal `NativePointLayer` when the geometry turns out to be Point / MultiPoint. Its `layer` picks the deck.gl class (`ScatterplotLayer` by default) |
| `lineProps` | Forwarded to the internal `NativePathLayer` (deck.gl's `PathLayer`) for LineString / MultiLineString |
| `polygonProps` | Forwarded to the internal `NativePolygonLayer` (deck.gl's `SolidPolygonLayer` for fills, `PathLayer` for outlines) for Polygon / MultiPolygon |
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

**Point** — drawn with `ScatterplotLayer` unless `layer` names another class:

```js
new COGeoParquetLayer({
  id: "sensors",
  source: "https://…/sensors.parquet",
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

**LineString** — drawn with `PathLayer`:

```js
new COGeoParquetLayer({
  id: "roads",
  source: "https://…/roads.parquet",
  lineProps: {
    widthUnits: "pixels",
    getWidth: 2,
    widthMinPixels: 1,
    getColor: [90, 140, 200],
  },
})
```

**Polygon / MultiPolygon** — drawn with `SolidPolygonLayer` and a `PathLayer` outline:

```js
new COGeoParquetLayer({
  id: "buildings",
  source: "https://…/ca-buildings.parquet",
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

Points can be drawn by any deck.gl layer with a `getPosition` accessor. Pass the class as
`pointProps.layer` and that class's props beside it:

```js
import { HeatmapLayer } from "@deck.gl/aggregation-layers";

new COGeoParquetLayer({
  id: "sensors-heat",
  source: "https://…/sensors.parquet",
  pointProps: { layer: HeatmapLayer, radiusPixels: 30, getWeight: 1 },
})
```

#### How the layers draw

Every geometry is drawn by deck.gl's own layers, fed the row group's coordinates as binary
attributes: no per-feature objects are built. On a 512-row-group view of 3M LA buildings
this cost a 0.45 s frame on zoom-out where `@geoarrow/deck.gl-geoarrow`'s outline layer, which
earlier releases used, cost 3.1 s, and a filled view went from fourteen slow frames (worst
1.05 s) to none, with up to a third less heap.

| Prop | Default | Notes |
|---|---|---|
| `keepPreviousView` | `false` | On a zoom, the last completed view's row groups stay drawn under the new ones until the new plan has fully drawn, so the map never goes blank between levels |

- Accessors take a constant, a `{ index, data }` function (`index` is the batch row), or
  an Arrow column: an `arrow.Data` or `arrow.Vector` with one value per row
  (`FixedSizeList<Uint8>` for a colour, a float for a width, radius or elevation). Where a
  MultiPoint, MultiLineString or MultiPolygon draws more parts than it has rows, or an
  outline draws a polygon's holes, each part reads its row's value, and picking reports
  the row.
- Polygons are triangulated with earcut on the main thread, using `@math.gl/geometry`
  (a peer dependency). There is no worker and nothing loads from a CDN. A per-frame vertex
  budget (`nativeAdmission.vertexBudget`, 250k by default) spreads a burst of row groups
  over several frames.
- An outline (`filled: false`) is pickable, and no invisible fill is triangulated for it.
- `extruded` / `wireframe` / `getElevation` go to the `SolidPolygonLayer`. An extruded layer
  draws no outline (as in deck.gl's `PolygonLayer`), so `getLineColor` colours the wireframe.
- A `sublayer` factory can use the exported `NativePointLayer`, `NativePathLayer`,
  `NativePolygonLayer` and `NativeSolidPolygonLayer` directly, with the `props` it receives.

### Callbacks

| Prop | Payload | Notes |
|---|---|---|
| `onPlan` | `{ bbox, plan, manifest }` | Right after `planView` runs, before any fetch |
| `onRowGroup` | `{ level, group, rows, rowsHidden, arrived, planned, verticesDecoded, verticesDrawn }` | As each row group arrives — the only progress signal that moves while a view loads; `arrived / planned` is a progress fraction |
| `onLodLoad` | `{ level, features, rowGroups, verticesDecoded, verticesDrawn, qMin }` | Once, when the *last* row group of a view has landed — long after the first pixels |
| `onError` | `unknown` | [Real failures only](/guide/errors) |
| `onSource` | `COGeoParquetSource \| null` | With the source the layer reads through, as soon as it resolves (built from a URL, or the one you passed); `null` when the layer is finalized or `source` changes to nothing |

`onRowGroup`'s `verticesDecoded` / `verticesDrawn` are the running counterparts of
`onLodLoad`'s whole-view figures, so a HUD can show
[thinning](/guide/simplify) while a view is still loading.

`onSource` is how an app reaches what only the source knows:

- **`getMetadata({ formatSpecificMetadata: true })`** — the artifact's bounding box (for
  framing the camera), its byte length, the `ETag` every response is checked against, and
  `source`: `"manifest"` when the manifest's embedded footer was used and the file's own was
  never read, `"footer"` when it was read, `"plain"` for a manifest-less read. On the manifest path the decoded `manifest` is there too.
- **`getColumns()`** — the file's columns, for a column picker.
- **`getTelemetry()`** — bytes and requests actually on the wire, cache occupancy,
  `coalescedSpans`, `footerBytes`, and `etagEnforcement`.

The layer calls it for a source you passed in as well as one it built; closing a source you
passed is still your job. See [Using the source without deck.gl](/guide/source) for the
full surface.

## A fuller example

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";

let source = null;

const layer = new COGeoParquetLayer({
  id: "buildings",
  source: "https://…/ca-buildings.parquet",

  budget: 5_000,          // a small first paint; raise it for detail
  simplify: 1,            // one screen pixel of vertex tolerance
  concurrency: 16,        // behind an HTTP/2 CDN

  polygonProps: { getFillColor: [110, 118, 132], filled: true, stroked: false },

  onSource: (s) => {
    source = s;
    // `boundingBox` is the artifact's own extent, straight from the manifest header —
    // available before a single row group has been fetched, so the camera can be framed
    // on the data rather than on a guess. It is absent when the artifact does not say.
    if (s) s.getMetadata().then(({ layers }) => layers[0]?.boundingBox && frameCamera(layers[0].boundingBox));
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
- [Plain GeoParquet](/guide/plain-geoparquet) · [Using the source without deck.gl](/guide/source) ·
  [Errors](/guide/errors)
