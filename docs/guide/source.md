# Using the source without deck.gl

`COGeoParquetLayer` is a thin shell over `COGeoParquetSource`, a
[loaders.gl 5](https://loaders.gl) `DataSource`. The source owns everything that touches the
network: the companion-manifest probe, viewport planning, the range reads and the decode.
You can use it on its own, in Node or in a browser, with no deck.gl involved.

It is exported from the main entry point, which pulls in no Parquet reader
(`@loaders.gl/tables` is reached through a dynamic import, only once a file is opened):

```js
import {
  COGeoParquetSource,
  COGeoParquetSourceLoader,
  createCOGeoParquetSource,
} from "@ready.net/co-geoparquet-layers";
```

Installing for the source alone needs no deck.gl: `@deck.gl/core` and
`@geoarrow/deck.gl-geoarrow` are optional peers that only the `./layers` entry point imports.
Add `@loaders.gl/core` 5, `@loaders.gl/tables` 5 (its `ParquetSource` reads artifacts with a
manifest and [plain GeoParquet](/guide/plain-geoparquet) alike) and `apache-arrow`:

```bash
npm install @ready.net/co-geoparquet-layers @loaders.gl/core@5.0.5 @loaders.gl/tables@5.0.5 apache-arrow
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
        // Keep the request's own headers (`Range`): replacing them breaks every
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
| `columns` | `[]` | Attribute names, or `"all"` for every supported scalar attribute. `"all"` uses the file's full footer. See [Attribute columns](/guide/attributes). |
| `concurrency` | `8` | Range reads in flight |
| `cacheBytes` | 192 MiB | Decode-cache budget (manifest path) |
| `footer` | the manifest's | The Parquet footer as bytes or a URL ([below](#the-parquet-footer)) |
| `fileByteLength` | the manifest's `parquet_bytes` | The Parquet object's size, sent with the footer |
| `etag` | none | The Parquet object's `ETag`, sent with the footer |

The URL names the **Parquet**. The manifest is always the companion `<name>.gpqm` beside
it, and there is no way to hand the source a manifest URL or an inline manifest. A `.gpqm`
anywhere else means copying or renaming it next to the Parquet.

### The Parquet footer

Row groups are read through `@loaders.gl/tables`' `ParquetSource`, which locates them from a
Parquet footer. A manifest written by a current `co-geoparquet` carries a trimmed copy of the
file's footer and the file's size (header keys `footer` and `parquet_bytes`; see
[FORMAT](/FORMAT#supplied-footer)), and the source passes both to `ParquetSource` as
`parquet.footer` and `parquet.fileByteLength`, so the file's own footer is never read.
`getTelemetry()` then reports `source: "manifest"` and `footerBytes: 0`.

The file's own footer is read instead, with `source: "footer"` and its size in
`footerBytes`, when the manifest has no `footer` key (an older artifact: run
`co-geoparquet embed-footer <file.parquet>` to add one), or when `columns` names a column
outside the manifest's `attributes`. `getMetadata`'s `footerReason` says which.

The `footer` option overrides the manifest's: the serialized `FileMetaData` thrift bytes,
possibly trimmed to the columns you read, as an `ArrayBuffer` or `Uint8Array`, or as a URL
that the source fetches through its own `fetch`. `fileByteLength` and `etag` go with it.
With both, opening sends no request for the Parquet at all; without `etag`, `ParquetSource`
makes one one-byte request to learn it.

Using a supplied footer needs `ParquetSource`'s `footer` option, new in loaders.gl 5.0.5.
`footerBytes` shows how much footer was read: 0 when the supplied one was used.

`getColumns()` reports Arrow types rather than Parquet physical types.

`COGeoParquetLayer` takes the same `footer` prop for the source it builds.

## What is in it: `getMetadata`

```js
const meta = await source.getMetadata({ formatSpecificMetadata: true });
meta.layers[0].boundingBox;                     // [[west, south], [east, north]], for framing a camera
meta.formatSpecificMetadata.source;             // "manifest" | "footer" | "plain"
meta.formatSpecificMetadata.byteLength;         // size of the Parquet
meta.formatSpecificMetadata.etag;               // what responses are checked against, or null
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

For adaptive line artifacts the planner also applies the manifest’s vertex budget.
Equally sized views can select different levels in dense and sparse parts of a network.
See the [adaptive line header](/FORMAT#adaptive-line-overview).

Every batch carries its provenance under the Arrow metadata key `cogeoparquet.provenance`.
`close()` aborts reads in flight and drops the caches. Interrupted and later reads reject
with `COGeoParquetSourceClosedError`. Use `isPlanAborted(error)` to identify cancellation.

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

- **The plain path re-downloads the whole file on every read.** Each `read()`, `query()` and
  `getFeatures()` call on a manifest-less file streams the entire file again; nothing is
  cached between calls. Collect once with `query()` and reuse the `Table` if you need it
  more than once.
- **Row-group batches are not type-conformed** (above).
- **A manifest is always found at the companion `<name>.gpqm`.** There is no manifest URL input.
