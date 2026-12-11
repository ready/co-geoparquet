# The deck.gl layer

`@ready.net/co-geoparquet-layers` is a TypeScript package: a manifest decoder, a
viewport-to-byte-range query planner, a loaders.gl 5 `DataSource` ([`COGeoParquetSource`](/guide/source))
and a deck.gl layer on top of it.

## Install and import

```sh
npm install @ready.net/co-geoparquet-layers
```

Peer dependencies: `@deck.gl/core` and `@deck.gl/layers` 10.0.0-alpha.3, `@math.gl/geometry`
5.0.5+ (earcut, for polygon fills), `@loaders.gl/core` 5.0.5+, `@loaders.gl/tables` 5.0.5+ and
`apache-arrow` 21+. [Installing](/guide/installing#node-ready-net-co-geoparquet-layers) has
the details. `@loaders.gl/tables` is loaded through a dynamic `import()`, so the main entry
does not pull it in.

To work on the package from a checkout (the docs site and demo viewer import from `dist/`,
so build it first):

```sh
cd packages/layers
npm install
npm run build     # tsc -p tsconfig.json -> dist/
npm test          # node --test dist/test/*.test.js
```

### Why the layer has its own subpath

The package exports three entries:

- `.`: `COGeoParquetSource`, manifest decoding, `planView`, the error classes.
- `./layers`: `COGeoParquetLayer`. It imports deck.gl, which is an optional peer, so it is
  kept out of `.`. An app that only decodes manifests never loads deck.gl.
- `./plain`: `openPlainParquet`. Deprecated; the source uses it for you.

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";
```

Deep paths such as `.../dist/src/layers.js` do not resolve (`ERR_PACKAGE_PATH_NOT_EXPORTED`).
The [demo viewer](/viewer) runs from the repository without an install, so it imports
`../packages/layers/dist/src/layers.js` by relative path.

::: warning Import maps
In a browser, the source's dynamic `import()` loads `./loaders-reader.js` (or `./plain.js`
for a file with no manifest) next to the compiled layer. The page's import map must resolve
that module's bare `@loaders.gl/tables/parquet` and `@loaders.gl/core` specifiers too.
`viewer/index.html` is a worked example.
:::

## The minimal layer

```js
new COGeoParquetLayer({ id: "buildings", source: "https://…/ca-buildings.parquet" })
```

The layer builds a [`COGeoParquetSource`](/guide/source) for the URL. The source finds the
companion `ca-buildings.gpqm`, plans the viewport and streams the selected row groups (range
coalescing, byte cache, concurrency gate, abortable reads and the decode cache all live in
the source). The layer picks a point, path or polygon sublayer from the geometry type in
the batch's `ARROW:extension:name`.

## Coming from a regular deck.gl layer

It is an ordinary `CompositeLayer`: `id`, `visible`, `opacity`, `pickable`,
`autoHighlight`, `coordinateSystem`, `updateTriggers` and the lifecycle behave as usual. The
closest deck.gl analogue is `TileLayer` / `MVTLayer`. Four things differ.

**There is no `data` prop.** `source` (a Parquet URL, or a `COGeoParquetSource`) names the
artifact and the layer does the fetching. To feed your own deck.gl layer, use the
[source on its own](/guide/source).

**Accessors are nested per geometry family.** The family comes from the data, so accessors
go in the bucket that matches it, and the other buckets are ignored:

```js
new COGeoParquetLayer({
  id: "mixed",
  source: "https://…/whatever.parquet",
  pointProps:   { getRadius: 4 },                 // used if it is Point
  lineProps:    { getWidth: 2 },                  // used if it is LineString
  polygonProps: { getFillColor: [110, 118, 132] } // used if it is Polygon/MultiPolygon
})
```

`id` and `data` are omitted from all three; the layer sets them.

**Accessor functions take `{ index, data }`, not `(d)`.** The batch is columnar, so there is
no per-row object:

```js
// wrong: `d` is undefined
polygonProps: { getFillColor: (d) => palette[d.properties.class] }

// right: index into the batch
polygonProps: {
  getFillColor: ({ index, data }) => {
    const column = data.data.getChild("class");
    return column ? palette[column.get(index)] : [110, 118, 132];
  },
  updateTriggers: { getFillColor: "class" },
}
```

`data.data` is the row group's Arrow `RecordBatch`. Every column requested through
[`columns`](/guide/attributes) is on it, and `lod_level` always is.

**Some props have no deck.gl equivalent:** read planning (`budget`, `maxRanges`,
`simplify`, `maxDilation`, `concurrency`, `cacheBytes`, `columns`, `debounceMs`,
`missingManifest`, `footer`) and streaming callbacks (`onPlan`, `onRowGroup`, `onLodLoad`,
`onSource`).

## What happens on load

With a current manifest, opening reads no Parquet footer: the manifest carries the bbox,
geometry types, codec, Parquet schema and byte offsets. Opening is two requests: the
manifest, and a one-byte range GET of the Parquet for its length and `ETag`. If the footer is
read anyway, `getTelemetry().source` is `"footer"`; the usual cause is a manifest built
before footers were embedded (`co-geoparquet embed-footer <file.parquet>` adds one) or a
`columns` entry the manifest does not describe.

### The decode worker

loaders.gl decodes Parquet on a worker, which it finds with `new URL(…, import.meta.url)`.
Some bundlers leave that file out of the build, and every read then fails. Pass deck.gl's
standard `loadOptions` prop to decode on the main thread, or to load the worker from a URL
you serve:

```js
new COGeoParquetLayer({ source, loadOptions: { core: { worker: false } } });
new COGeoParquetLayer({ source, loadOptions: { parquet: { workerUrl: "/parquet-source-worker.js" } } });
```

For the second, copy `node_modules/@loaders.gl/tables/dist/parquet-source-worker.js` into
your static assets. The options are read when the layer opens its source. On a
`COGeoParquetSource` you create yourself, pass the same `core` and `parquet` keys in its
options.

Each viewport change is debounced, planned once, and fetched progressively: one sublayer
per row group, with the stable id `L{level}:{group}`, drawn as it arrives. deck.gl matches
sublayers by id, so on a pan the row groups the new view still selects keep their GPU
buffers; dropped ones are finalized and new ones added.

## Props

### Where the data comes from

| Prop | Type | Notes |
|---|---|---|
| `source` | `string \| COGeoParquetSource` | A Parquet URL, or a source you built (`createCOGeoParquetSource`, or `createDataSource(url, [COGeoParquetSourceLoader])`) to share options and `core.fetch`. The layer closes a source it built; one you pass in is yours to close. The manifest is always the companion `<name>.gpqm` beside the Parquet |
| `parquetUrl` | `string` | **Deprecated** alias for a string `source`. Setting both to different values is an error, reported through `onError` |
| `missingManifest` | `"error" \| "plain"` | What to do when a `.parquet` URL has no manifest beside it. Default `"plain"`; see [Plain GeoParquet](/guide/plain-geoparquet). URL `source` only |
| `footer` | `ArrayBuffer \| Uint8Array \| string` | Parquet footer bytes or a URL, for the source the layer builds. Default: the manifest's own. See [The Parquet footer](/guide/source#the-parquet-footer) |

::: warning Upgrading from an earlier release
The `manifestUrl`, `manifest`, `fetchRowGroup`, `onFetcher` and `renderer` props are gone. The
layer reports any it finds through `onError` (or one `console.warn` when `onError` is unset)
and ignores it.

- `manifestUrl` / `manifest` → `source`. Put the manifest beside the Parquet as `<name>.gpqm`.
- `fetchRowGroup` → `source`. To use another Parquet reader, use the
  [source](/guide/source) and hand its batches to your own layer.
- `onFetcher` → `onSource`, which passes the `COGeoParquetSource`: `ready` →
  `getMetadata()`, `schema()` → `getColumns()`, `stats()` → `getTelemetry()`, `dispose()` →
  `close()`.
- `renderer` → nothing. The layer no longer uses `@geoarrow/deck.gl-geoarrow`; deck.gl's own
  layers draw every geometry ([Drawing](#drawing)). Remove that package and its npm
  `overrides` entry, and add `@deck.gl/layers` and `@math.gl/geometry`. `pointProps` /
  `lineProps` / `polygonProps` are unchanged. A `sublayer` factory that builds GeoArrow
  layers still works if the app installs `@geoarrow/deck.gl-geoarrow` itself.
:::

::: info Read once, at init
`source`, `columns`, `concurrency`, `cacheBytes`, `footer` and `missingManifest` are read once,
when the layer builds its source. Change them by giving the layer a new `id` (or a new
source). On the [plain path](/guide/plain-geoparquet) `columns` is ignored.
:::

### Planning and fetching

| Prop | Default | Notes |
|---|---|---|
| `budget` | `60000` | Rows expected *on screen* (not rows fetched) before the plan stops climbing to a finer LOD level. The prop to tune first |
| `maxRanges` | `32` | Cap on the Hilbert ranges derived from the viewport |
| `maxDilation` | `2^25` grid units | Largest `max_extent` a row group may widen the viewport query by; a row group claiming more is fetched outright instead |
| `debounceMs` | `200` | Delay between a viewport or prop change and the next fetch |
| `simplify` | `1` | Screen-pixel tolerance for geometry thinning, or `false`; see [Simplify by zoom](/guide/simplify) |
| `columns` | `null` | Attribute columns to carry on every batch, e.g. `["class", "height"]`; see [Attribute columns](/guide/attributes). Ignored on the plain path, which carries every column |
| `concurrency` | `8` | Range reads in flight. Suits HTTP/1.1; try 16–32 behind an HTTP/2 CDN |
| `cacheBytes` | 192 MiB | Decode-cache budget, in bytes |

### Drawing

| Prop | Notes |
|---|---|
| `pointProps` | Forwarded to `NativePointLayer` for Point / MultiPoint. Its `layer` picks the deck.gl class (`ScatterplotLayer` by default) |
| `lineProps` | Forwarded to `NativePathLayer` (deck.gl's `PathLayer`) for LineString / MultiLineString |
| `polygonProps` | Forwarded to `NativePolygonLayer` (deck.gl's `SolidPolygonLayer` for fills, `PathLayer` for outlines) for Polygon / MultiPolygon |
| `sublayer` | `(family, props) => Layer \| null`: replaces the built-in family-to-class table |
| `keepPreviousView` | Default `false`. On a zoom, keep the last completed view's row groups drawn until the new plan has fully drawn, so the map never goes blank between levels |

`sublayer` receives complete `props` (a stable id, the row group's batch as `data`, and the
matching `pointProps` / `lineProps` / `polygonProps`), so `new WhateverLayer(props)` is a full
implementation. `family` comes from the data. Returning `null` draws nothing while fetching
and decoding continue, which helps isolate a memory leak.

#### By geometry type

The artifact decides which bucket applies, so these are three separate examples.

**Point**, drawn with `ScatterplotLayer` unless `layer` names another class:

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

**LineString**, drawn with `PathLayer`:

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

**Polygon / MultiPolygon**, drawn with `SolidPolygonLayer` and a `PathLayer` outline:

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

To colour by an attribute, request it with `columns`, read it with
`data.data.getChild(name).get(index)`, and set `updateTriggers`. See
[Attribute columns and styling](/guide/attributes). Colouring by LOD level needs no
`columns`, since every batch carries `lod_level`:

```js
polygonProps: {
  getFillColor: ({ index, data }) => LOD_PALETTE[data.data.getChild("lod_level").get(index)],
}
```

Points can be drawn by any deck.gl layer with a `getPosition` accessor. Pass the class as
`pointProps.layer` with its props beside it:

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
attributes. No per-feature objects are built.

- Accessors take a constant, a `{ index, data }` function (`index` is the batch row), or an
  Arrow column: an `arrow.Data` or `arrow.Vector` with one value per row
  (`FixedSizeList<Uint8>` for a colour, a float for a width, radius or elevation). An Arrow
  column needs the batch, so pass it from a `sublayer` factory (where `props.data` is the
  batch), not from the static `pointProps` / `lineProps` / `polygonProps`.
- When a Multi* geometry draws more parts than it has rows, or an outline draws a polygon's
  holes, each part uses its row's value, and picking reports the row.
- Polygons are triangulated with earcut from `@math.gl/geometry` on the main thread (no
  worker, no CDN). A per-frame vertex budget (`nativeAdmission.vertexBudget`, default 250,000;
  0 admits everything at once) spreads a burst of row groups over several frames.
- An outline (`filled: false`) is pickable, and no invisible fill is triangulated for it.
- `extruded`, `wireframe` and `getElevation` go to the `SolidPolygonLayer`. An extruded
  layer draws no outline (as in deck.gl's `PolygonLayer`), so `getLineColor` colours the
  wireframe.
- `NativePointLayer`, `NativePathLayer`, `NativePolygonLayer`, `NativeSolidPolygonLayer` and
  `nativeAdmission` are exported from `./layers` for use in a `sublayer` factory.

### Callbacks

| Prop | Payload | Notes |
|---|---|---|
| `onPlan` | `{ bbox, plan, manifest }` | After `planView` runs, before any fetch |
| `onRowGroup` | `{ level, group, rows, rowsHidden, arrived, planned, verticesDecoded, verticesDrawn }` | As each row group arrives; `arrived / planned` is a progress fraction |
| `onLodLoad` | `{ level, features, rowGroups, verticesDecoded, verticesDrawn, qMin }` | Once, when the last row group of a view has landed |
| `onError` | `unknown` | [Real failures only](/guide/errors) |
| `onSource` | `COGeoParquetSource \| null` | The source the layer reads through, once it resolves; `null` when the layer is finalized or `source` is cleared |

`onRowGroup`'s vertex counts are running totals of `onLodLoad`'s, so a HUD can show
[thinning](/guide/simplify) while a view loads.

`onSource` gives access to what the source knows:

- **`getMetadata({ formatSpecificMetadata: true })`**: the bounding box, byte length, the
  `ETag` responses are checked against, the decoded `manifest` (manifest path), and `source`: `"manifest"`
  (the manifest's embedded footer was used), `"footer"` (the file's own was read) or
  `"plain"` (no manifest).
- **`getColumns()`**: the file's columns, for a column picker.
- **`getTelemetry()`**: bytes and requests on the wire, cache occupancy, `coalescedSpans`,
  `footerBytes`, `etagEnforcement`.

It is called for a source you passed in as well; closing that one is still your job. See
[Using the source without deck.gl](/guide/source).

## A fuller example

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";

const layer = new COGeoParquetLayer({
  id: "buildings",
  source: "https://…/ca-buildings.parquet",

  budget: 5_000,          // a small first paint; raise it for detail
  simplify: 1,            // one screen pixel of vertex tolerance
  concurrency: 16,        // behind an HTTP/2 CDN

  polygonProps: { getFillColor: [110, 118, 132], filled: true, stroked: false },

  onSource: (s) => {
    // The manifest's bbox is known before any row group is fetched, so the camera can be
    // framed on the data. `boundingBox` is absent when the artifact does not record one.
    if (s) s.getMetadata().then(({ layers }) => layers[0]?.boundingBox && frameCamera(layers[0].boundingBox));
  },
  onRowGroup: ({ arrived, planned }) => setProgress(arrived / planned),
  onError: (err) => showError(err),
});
```

Each prop is documented at its definition in `packages/layers/src/layers.ts`.

## Next

- [Attribute columns and styling](/guide/attributes)
- [Simplify by zoom](/guide/simplify)
- [Plain GeoParquet](/guide/plain-geoparquet) · [Using the source without deck.gl](/guide/source) ·
  [Errors](/guide/errors)
