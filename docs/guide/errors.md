# Errors

`onError` receives real failures: an unfetchable manifest, an artifact these layers cannot
render, an unresolvable Parquet, a read failure mid-plan. Reads cancelled because a newer
plan replaced them are expected and not reported.

```js
new COGeoParquetLayer({
  id: "buildings",
  source: "https://…/ca-buildings.parquet",
  onError: (err) => {
    switch (err?.name) {
      case "ObjectChangedError":        return say("Artifact changed on the server. Reload.");
      case "MissingManifestError":      return offerPlainRead(err.parquetUrl);
      case "UnsupportedGeoParquetError": return say(err.message);
      default:                          return say(String(err));
    }
  },
})
```

::: warning Set `onError`
Without it, a failure while opening the source becomes an unhandled rejection, and one
during a load propagates out of the async load. Both reach the console but not your app.
:::

## Three named errors

All three are exported from the main entry, so naming them does not require deck.gl:

```js
import {
  ObjectChangedError,
  MissingManifestError,
  UnsupportedGeoParquetError,
} from "@ready.net/co-geoparquet-layers";
```

### `ObjectChangedError`

The artifact was overwritten on the server mid-session, so ranges already read belong to the
old version and **retrying cannot help**. Tell the user to reload.

[ETag checking](/guide/cloud-storage#etag-checking) is what turns such an overwrite into this
error instead of a torn read; publishing under
[versioned keys](/guide/cloud-storage#versioned-keys) prevents it. A manifest whose embedded
`footer` does not match its Parquet (the Parquet was rebuilt, the manifest was not) raises it
too. The [plain path](/guide/plain-geoparquet) raises it as well when the host exposes an
`ETag`.

### `MissingManifestError`

A `.parquet` URL with no `.gpqm` beside it, under `missingManifest: "error"`. Not raised by
default.

It carries `parquetUrl`, the `manifestUrl` it asked for and the HTTP `status` it got (`403` gets
its own wording, since it usually means a permissions or CORS problem). The fixes: use
`missingManifest: "plain"` to [render the file whole](/guide/plain-geoparquet), or
[build an artifact](/guide/creating-artifacts).

### `UnsupportedGeoParquetError`

The file's GeoParquet `geo` metadata says its geometry is WKB, or is missing. These layers
draw GeoArrow-native geometry only (`geoarrow.point` through `geoarrow.multipolygon`) and
have no WKB decoder.

It carries `parquetUrl` and `encoding` (`null` when the file declared none, which gets its
own message). It is raised on the plain path **before anything is fetched**. The fix in both
cases:

```sh
.venv/bin/co-geoparquet build input.parquet output.parquet --encoding geoarrow
```

## A plain `Error` worth knowing {#two-plain-errors-worth-knowing}

**A manifest these layers cannot draw.** It has no `name` to switch on, so match it by
message; it is raised before any row group is fetched. A manifest header declaring
`encoding: "wkb"` is refused. A header with no `encoding` key is read as the legacy quantized
`x: int32, y: int32` layout, per the format's backward-compatibility rule, unless the
header's `parquet_schema` says otherwise: a group element there means GeoArrow, a
`BYTE_ARRAY` leaf means WKB (refused).

## What is not an error

| Situation | What happens |
|---|---|
| A pan supersedes a plan | The in-flight reads are aborted. Not reported |
| `simplify` on an artifact with no `vertex_err` column | Silent no-op |
| `simplify` on the [plain path](/guide/plain-geoparquet) | Silent no-op, `qMin: 0` ([FORMAT](/FORMAT#reader-recipe)) |
| `columns` on the plain path | Ignored; every column comes along anyway |
| A row group selects zero rows after `lod_level` filtering | An empty batch, drawn as nothing |
| `sublayer` returns `null` | Nothing is drawn; fetching and decoding continue |

## Diagnosing

`onSource` gives you the source:

```js
onSource: async (source) => {
  if (!source) return;                  // finalized, source closed
  const { formatSpecificMetadata: m } = await source.getMetadata({ formatSpecificMetadata: true });
  console.log(m.source, m.footerReason, m.etag);
  console.log(source.getTelemetry());   // requests, bytes, coalescedSpans, footerBytes
}
```

`footerReason` explains a slow open: it is `null` when no footer was read, and otherwise
says why (the manifest has no `footer` key, or lacks a column you asked for). On the plain path, `source` is `"plain"`, `footerReason` says the file has no manifest
and is read whole, and `footerBytes` is `0`.

In the [demo viewer](/viewer), `__cogpDiag()` in the console prints the same counters: plans
issued, in-flight and peak in-flight reads, requests, `coalescedSpans`, and whether offsets
came from the manifest, the footer or a plain read.
