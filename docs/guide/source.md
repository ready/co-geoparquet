# Using the source without deck.gl

`COGeoParquetLayer` is a thin shell over `COGeoParquetSource`, a
[loaders.gl 5](https://loaders.gl) `DataSource`. The source owns everything that touches the
network: the companion-manifest probe, viewport planning, the range reads and the decode.
You can use it on its own, in Node or in a browser, with no deck.gl involved.

It is exported from the main entry point, which pulls in no Parquet reader (`hyparquet` and
`@loaders.gl/tables` are reached through dynamic imports, only on the path that needs them):

```js
import {
  COGeoParquetSource,
  COGeoParquetSourceLoader,
  createCOGeoParquetSource,
} from "@ready.net/co-geoparquet-layers";
```

Installing for the source alone needs no deck.gl: `@deck.gl/core` and
`@geoarrow/deck.gl-geoarrow` are optional peers that only the `./layers` entry point imports.
Add `@loaders.gl/core` 5 and `apache-arrow`, plus the reader for each path you read --
`hyparquet` + `hyparquet-compressors` for artifacts with a manifest, `@loaders.gl/tables` for
[plain GeoParquet](/guide/plain-geoparquet):

```bash
npm install @ready.net/co-geoparquet-layers @loaders.gl/core@5.0.4 apache-arrow hyparquet hyparquet-compressors
```

See [Installing](/guide/installing) for the full peer list.

## Open one

Through loaders.gl, which is how you route `core.fetch` (auth headers, retries, a test
double) into every request the source makes:

```js
import { createDataSource } from "@loaders.gl/core";
import { COGeoParquetSourceLoader } from "@ready.net/co-geoparquet-layers";

const source = await createDataSource("https://data.example.com/cogp/ca-buildings.parquet",
  [COGeoParquetSourceLoader], {
    core: {
      fetch: (url, init = {}) => {
        // Keep the request's own headers (`Range`, `If-Match`): replacing them breaks every
        // range read. `init.headers` may be a plain object or a `Headers` (loaders.gl merges
        // into one when it adds options of its own), and `new Headers()` takes either.
        const headers = new Headers(init.headers);
        headers.set("Authorization", token);
        return fetch(url, { ...init, headers });
      },
    },
    cogeoparquet: { columns: ["class", "height"], missingManifest: "plain" },
  });
```

`createDataSource` returns a promise in `@loaders.gl/core` 5, so `await` it. Without
loaders.gl's registry, build one directly; it does no I/O until the first call that needs the
artifact:

```js
const source = createCOGeoParquetSource(url, { cogeoparquet: { columns: ["class"] } });
```

The `cogeoparquet` options are fixed for the life of the source:

| Option | Default | Meaning |
|---|---|---|
| `missingManifest` | `"plain"` | With no `<name>.gpqm` beside the Parquet: read it as [plain GeoParquet](/guide/plain-geoparquet), or reject with `MissingManifestError` (`"error"`) |
| `columns` | `[]` | Passthrough attribute columns, as in [Attribute columns](/guide/attributes). `[]` is the footer-free read |
| `concurrency` | `8` | Range reads in flight |
| `cacheBytes` | 192 MiB | Decode-cache budget (manifest path) |
| `reader` | `"hyparquet"` | Manifest path's row-group reader; `"loaders.gl"` is [experimental](#experimental-the-loaders-gl-reader) |
| `footer` | none | With `reader: "loaders.gl"`: the Parquet footer as bytes or a URL ([below](#experimental-the-loaders-gl-reader)) |

The URL names the **Parquet**. The manifest is always the companion `<name>.gpqm` beside
it, and there is no way to hand the source a manifest URL or an inline manifest. A `.gpqm`
anywhere else means copying or renaming it next to the Parquet.

### Experimental: the loaders.gl reader

`reader: "loaders.gl"` reads a manifest-backed artifact's row groups through
`@loaders.gl/tables`' `ParquetSource` instead of hyparquet. The manifest still plans the view,
and reads, thinning (`simplify`), `columns` and `rebuild` behave as with hyparquet. The
reader yields the same rows and coordinates. `@loaders.gl/tables` must be installed (it is
an optional peer dependency, loaded only when this reader is chosen).

```js
const source = createCOGeoParquetSource(url, {
  cogeoparquet: { reader: "loaders.gl", concurrency: 8 },
});
```

What changes:

- **It reads the Parquet footer.** `ParquetSource` finds row groups from the footer, so
  opening costs a footer read that the hyparquet reader skips on a layout 0.2 manifest.
  `getTelemetry()` reports `source: "footer"` and the bytes in `footerBytes`.
- **`footer`** passes the serialized footer (`FileMetaData` thrift bytes, possibly trimmed to
  the columns you read) to `ParquetSource` as `parquet.footer`. Give it as an `ArrayBuffer`
  or a `Uint8Array`, or as a URL that the source fetches through its own `fetch`. The
  published `@loaders.gl/tables` 5.0.4 ignores it and still reads the footer; `footerBytes`
  shows what was read either way.
- **Reads are unpinned.** `ParquetSource` sends no `If-Match`, so `etagEnforcement` is
  `"unpinned"`.
- **`getColumns()`** reports Arrow types rather than Parquet physical types.

`COGeoParquetLayer` takes the same `reader` and `footer` props for the source it builds.

## What is in it: `getMetadata`

```js
const meta = await source.getMetadata({ formatSpecificMetadata: true });
meta.layers[0].boundingBox;                     // [[west, south], [east, north]], for framing a camera
meta.formatSpecificMetadata.source;             // "manifest" | "footer" | "plain"
meta.formatSpecificMetadata.byteLength;         // size of the Parquet
meta.formatSpecificMetadata.etag;               // what reads are pinned to, or null
meta.formatSpecificMetadata.manifest;           // the decoded manifest (manifest path only)
```

`getSchema()` is the loaders.gl `Schema` that reads yield, `getColumns()` lists the file's
top-level columns for a column picker (the first call reads the Parquet footer, once), and
`getTelemetry()` returns the wire and cache counters: requests, bytes, `coalescedSpans`,
`footerBytes`, `etagEnforcement`. It answers before opening (all zero) and after `close()`.

## What a read will cost: `explain`

`explain` plans a read without fetching a row group:

```js
const options = { boundingBox: [[-122.6, 37.2], [-121.7, 38.0]], zoom: 11, budget: 20_000 };
const explain = await source.explain(options);

explain.spatial;     // { enabled: true, support: "pushdown" }  ("none" on the plain path)
explain.viewPlan;    // our ViewPlan: the level, the row groups picked, the ranges, the estimated rows
explain.simplify;    // the thinning the read will apply
```

::: warning It is `.viewPlan`, not `.plan`
`explain()` returns loaders.gl's `TableQueryExplain`, whose `.plan` is loaders.gl's
backend-neutral `TableQueryPlan`. This package's own plan, the one with the row groups and
Hilbert ranges, is at `.viewPlan`.
:::

## Reading: `read`, `query`

```js
for await (const batch of source.read({ boundingBox, zoom: 11 })) {
  // an Arrow RecordBatch per row group, as each arrives
}

const table = await source.query({ boundingBox, zoom: 11 });  // the same, concatenated
```

The read options are the same for `explain`, `read` and `query`:

| Option | Default | Meaning |
|---|---|---|
| `boundingBox` | the artifact's bbox | `[[west, south], [east, north]]` |
| `zoom` | none | With `simplify`, sets the thinning threshold. Omitted thins nothing |
| `budget` | `60000` (`DEFAULT_BUDGET`) | Rows expected on screen, before the plan stops climbing to a finer level |
| `maxRanges` | `32` | Cap on the Hilbert ranges derived from the viewport |
| `maxDilation` | `2^25` grid units | See the [layer's prop](/guide/deckgl-layer#planning-and-fetching) |
| `simplify` | `1` | Screen-pixel tolerance, or `false` |
| `columns` | all of the source's | Narrow the attribute columns (must be among the source's own) |
| `signal` | none | An `AbortSignal` |

Every batch carries its provenance under the Arrow metadata key `cogeoparquet.provenance`.
`close()` aborts reads in flight, drops the caches and makes every later call reject.

### Low-level: `readRowGroups` and `rebuild`

`readRowGroups()` yields the drawable row groups a layer sublayer is made from, and
`rebuild()` re-thins one with a new `simplify` without refetching it. Pass the `.simplify`
that `explain()` returned.

::: warning Those batches are not type-conformed
Batches from `readRowGroups()` / `rebuild()` are as the reader produced them: a row group
whose attribute is all null is typed `Null`, not the field's real type. Concatenating such
batches into one table can fail or silently change a column's type. `read()` and `query()`
conform every batch to the schema `getSchema()` announced, so **use those when you
concatenate**.
:::

## deck.gl 10: `data` as an `AsyncIterable`

deck.gl 10 layers accept `data: AsyncIterable<RecordBatch>`, which the GeoArrow layers
consume as Arrow batches. For a **static view**, a fixed box and zoom that you do not re-plan on every pan, hand it the
source's iterator directly:

```js
import { GeoArrowPolygonLayer } from "@geoarrow/deck.gl-geoarrow";

new GeoArrowPolygonLayer({
  id: "buildings",
  data: source.read({ boundingBox, zoom: 11, signal }),
  getFillColor: [110, 118, 132],
})
```

For a view that follows the camera, use `COGeoParquetLayer`: it re-plans on each viewport
change and keeps unchanged row groups on the GPU by id.

## Limits

- **The plain path is unpinned.** It sends every request through `core.fetch` (auth headers
  and a proxy work), but it sends no `If-Match`, so a file replaced mid-read is read as a mix
  of versions. The manifest path pins every read to the object's ETag.
- **The plain path re-downloads the whole file on every read.** Each `read()`, `query()` and
  `getFeatures()` call on a manifest-less file streams the entire file again; nothing is
  cached between calls. Collect once with `query()` and reuse the `Table` if you need it
  more than once.
- **No ETag pin on the plain path**, for the same reason; see
  [Plain GeoParquet](/guide/plain-geoparquet#and-what-it-does-not-have).
- **Row-group batches are not type-conformed** (above).
- **A manifest is always found at the companion `<name>.gpqm`.** There is no manifest URL input.
