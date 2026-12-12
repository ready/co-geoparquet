# Using the source without deck.gl

`COGeoParquetLayer` is a thin shell over `COGeoParquetSource`, a
[loaders.gl 5](https://loaders.gl) `DataSource`. The source does everything that touches the
network: the companion-manifest probe, viewport planning, range reads and decoding. It works
on its own, in Node or a browser.

It is exported from the main entry point, which loads no Parquet reader until a file is
opened:

```js
import {
  COGeoParquetSource,
  COGeoParquetSourceLoader,
  createCOGeoParquetSource,
} from "@ready.net/co-geoparquet-layers";
```

The source needs no deck.gl (`@deck.gl/*` and `@math.gl/geometry` are optional peers used
only by `./layers`):

```bash
npm install @ready.net/co-geoparquet-layers @loaders.gl/core@5.0.5 @loaders.gl/tables@5.0.5 apache-arrow
```

See [Installing](/guide/installing) for the full peer list.

## Open one

Through loaders.gl, which routes `core.fetch` (auth headers, retries, a test double) into
every request the source makes:

```js
import { createDataSource } from "@loaders.gl/core";
import { COGeoParquetSourceLoader } from "@ready.net/co-geoparquet-layers";

const source = await createDataSource("https://data.example.com/cogp/ca-buildings.parquet",
  [COGeoParquetSourceLoader], {
    core: {
      fetch: (url, init = {}) => {
        // Keep the request's own headers (`Range`): replacing them breaks every range read.
        // `init.headers` may be a plain object or a `Headers`; `new Headers()` takes either.
        const headers = new Headers(init.headers);
        headers.set("Authorization", token);
        return fetch(url, { ...init, headers });
      },
    },
    cogeoparquet: { columns: ["class", "height"], missingManifest: "plain" },
  });
```

`createDataSource` returns a promise, so `await` it. Without loaders.gl's registry, build one
directly; it does no I/O until a call needs the artifact:

```js
const source = createCOGeoParquetSource(url, { cogeoparquet: { columns: ["class"] } });
```

The `cogeoparquet` options are fixed for the life of the source:

| Option | Default | Meaning |
|---|---|---|
| `missingManifest` | `"plain"` | With no `<name>.gpqm` beside the Parquet: read it as [plain GeoParquet](/guide/plain-geoparquet), or reject with `MissingManifestError` (`"error"`) |
| `columns` | `[]` | Attribute columns to carry, as in [Attribute columns](/guide/attributes). A column outside the manifest's `attributes` costs a read of the file's own footer |
| `concurrency` | `8` | Range reads in flight |
| `cacheBytes` | 192 MiB | Decode-cache budget (manifest path) |
| `footer` | the manifest's | The Parquet footer as bytes or a URL ([below](#the-parquet-footer)) |
| `fileByteLength` | the manifest's `parquet_bytes` | The Parquet object's size, sent with the footer |
| `etag` | none | The Parquet object's `ETag`, sent with the footer |

The URL names the **Parquet**. The manifest is always the companion `<name>.gpqm` beside it;
there is no manifest URL or inline manifest option.

### The Parquet footer

Row groups are read through `@loaders.gl/tables`' `ParquetSource`, which needs a Parquet
footer to locate them. A current manifest carries a trimmed copy of the footer and the file
size (header keys `footer` and `parquet_bytes`; see [FORMAT](/FORMAT#supplied-footer)). The
source passes both to `ParquetSource`, so the file's own footer is never read, and
`getTelemetry()` reports `source: "manifest"` and `footerBytes: 0`.

The file's own footer is read (`source: "footer"`, its size in `footerBytes`) when the
manifest has no `footer` key, or when `columns` names a column outside the manifest's
`attributes`. `getMetadata`'s `footerReason` says which. To add a footer to an existing
manifest, run `co-geoparquet embed-footer <file.parquet>`.

The `footer` option overrides the manifest's: the serialized `FileMetaData` thrift bytes
(possibly trimmed to the columns you read) as an `ArrayBuffer` or `Uint8Array`, or a URL the
source fetches through its own `fetch`. Pass `fileByteLength` and `etag` with it and opening
sends no request for the Parquet at all; without `etag`, `ParquetSource` makes one one-byte
request to learn it. `COGeoParquetLayer` takes the same `footer` prop.

## What is in it: `getMetadata`

```js
const meta = await source.getMetadata({ formatSpecificMetadata: true });
meta.layers[0].boundingBox;                     // [[west, south], [east, north]], for framing a camera
meta.formatSpecificMetadata.source;             // "manifest" | "footer" | "plain"
meta.formatSpecificMetadata.byteLength;         // size of the Parquet
meta.formatSpecificMetadata.etag;               // what responses are checked against, or null
meta.formatSpecificMetadata.manifest;           // the decoded manifest (manifest path only)
```

- `getSchema()`: the loaders.gl `Schema` that reads yield.
- `getColumns()`: the file's top-level columns, with Arrow types, for a column picker. The
  first call reads the Parquet footer, once.
- `getTelemetry()`: requests, bytes, `coalescedSpans`, `footerBytes`, `etagEnforcement`. It
  answers before opening (all zero) and after `close()`.

## What a read will cost: `explain`

`explain` plans a read without fetching a row group:

```js
const options = { boundingBox: [[-122.6, 37.2], [-121.7, 38.0]], zoom: 11, budget: 20_000 };
const explain = await source.explain(options);

explain.spatial;     // { enabled: true, support: "pushdown" }  ("none" on the plain path)
explain.viewPlan;    // the level, the row groups picked, the ranges, the estimated rows
explain.simplify;    // the thinning the read will apply
```

::: warning It is `.viewPlan`, not `.plan`
`explain()` returns loaders.gl's `TableQueryExplain`, whose `.plan` is loaders.gl's generic
`TableQueryPlan`. This package's plan, with the row groups and Hilbert ranges, is `.viewPlan`.
:::

## Reading: `read`, `query`

```js
for await (const batch of source.read({ boundingBox, zoom: 11 })) {
  // an Arrow RecordBatch per row group, as each arrives
}

const table = await source.query({ boundingBox, zoom: 11 });  // the same, concatenated
```

`explain`, `read` and `query` take the same options:

| Option | Default | Meaning |
|---|---|---|
| `boundingBox` | the artifact's bbox | `[[west, south], [east, north]]` |
| `zoom` | none | With `simplify`, sets the thinning threshold. Omitted, nothing is thinned |
| `budget` | `60000` (`DEFAULT_BUDGET`) | Rows expected on screen before the plan stops climbing to a finer level |
| `maxRanges` | `32` | Cap on the Hilbert ranges derived from the viewport |
| `maxDilation` | `2^25` grid units | See the [layer's prop](/guide/deckgl-layer#planning-and-fetching) |
| `simplify` | `1` | Screen-pixel tolerance, or `false` |
| `columns` | all of the source's | Narrow the attribute columns (must be among the source's own) |
| `signal` | none | An `AbortSignal` |

For adaptive line artifacts the planner also applies the manifest’s vertex budget.
Equally sized views can select different levels in dense and sparse parts of a network.
See the [adaptive line header](/FORMAT#adaptive-line-overview).

Every batch carries its provenance under the Arrow metadata key `cogeoparquet.provenance`.
`close()` aborts reads in flight, drops the caches and makes every later call reject.

### Low-level: `readRowGroups` and `rebuild`

`readRowGroups()` yields the drawable row groups a layer sublayer is made from, and
`rebuild()` re-thins one with a new `simplify` without refetching it. Pass the `.simplify`
that `explain()` returned.

::: warning Those batches are not type-conformed
A row group whose attribute is all null is typed `Null`, not the field's real type, so
concatenating these batches can fail or change a column's type. `read()` and `query()`
conform every batch to `getSchema()`: **use those when you concatenate**.
:::

## Drawing a static view yourself

Each batch `read()` yields is one row group, ready to hand to the layer classes the
`./layers` entry exports. For a **static view** (a fixed box and zoom):

```js
import { NativePolygonLayer } from "@ready.net/co-geoparquet-layers/layers";

const layers = [];
for await (const batch of source.read({ boundingBox, zoom: 11, signal })) {
  layers.push(new NativePolygonLayer({ id: `rg-${layers.length}`, data: batch, getFillColor: [110, 118, 132] }));
  deck.setProps({ layers: [...layers] });
}
```

For a view that follows the camera, use `COGeoParquetLayer`: it re-plans on each viewport
change and keeps unchanged row groups on the GPU.

## Limits

- **The plain path downloads the whole file on every read.** Each `read()`, `query()` and
  `getFeatures()` on a manifest-less file streams the entire file; nothing is cached between
  calls. Call `query()` once and reuse the `Table`.
- **Row-group batches are not type-conformed** (above).
