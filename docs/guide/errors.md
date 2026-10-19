# Errors

`onError` receives **real failures** — an unfetchable manifest, an artifact these layers
cannot render, an unresolvable companion Parquet, a read failure mid-plan.

A superseded plan's cancelled reads are *not* reported; they are expected, and a viewer
that surfaced them would flash an error on every pan.

```js
new COGeoParquetLayer({
  id: "buildings",
  manifestUrl: "https://…/ca-buildings.gpqm",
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

::: warning Leave `onError` unset and failures get loud but unpresentable
A failure during the manifest/fetcher open is re-thrown as an unhandled rejection, and one
during a load propagates out of the async load. Both are visible in a console and hard for
an app to do anything with.
:::

## Three named errors

All three are exported from the **main barrel** (`@ready.net/co-geoparquet-layers`), and that placement is
deliberate: an app that offers the user a way forward has to be able to *name* the error to
offer it, and naming it must not cost a `@geoarrow/deck.gl-geoarrow` dependency — which
importing `layers.js` would.

```js
import {
  ObjectChangedError,
  MissingManifestError,
  UnsupportedGeoParquetError,
} from "@ready.net/co-geoparquet-layers";
```

### `ObjectChangedError`

The artifact was overwritten on the server mid-session, so ranges already read belong to
the previous version and **retrying cannot help**. The app should say "artifact changed,
reload".

This is the failure [ETag pinning](/guide/cloud-storage#etag-pinning-and-why-if-match-matters)
exists to convert: without the pin the same overwrite is a *torn read* that decodes to
garbage rather than raising anything. Publishing under
[versioned keys](/guide/cloud-storage#versioned-keys) is how you make it unreachable.

::: warning Unreachable on the plain path
The [plain GeoParquet path](/guide/plain-geoparquet) cannot raise this, because there is no
pin to violate: parquet-wasm owns its own fetches, so `stats().etagEnforcement` is
`"unpinned"` and `ready.etag` is `null`. A manifest-less file replaced mid-read is read as a
mix of versions, silently. That is one more reason to build an artifact.
:::

### `MissingManifestError`

A `.parquet` URL with no `.gpqm` beside it, under `missingManifest: "error"`. Not raised by
default — `"plain"`, the default, renders the file whole instead.

It carries `parquetUrl`, the `manifestUrl` that was probed, and the HTTP `status` the probe
answered with (`403` gets its own wording, since on most hosts that is a permissions or CORS
problem rather than a missing file). The two ways forward are dropping back to the default
`missingManifest: "plain"` to [render the file whole](/guide/plain-geoparquet), or
[building an artifact](/guide/creating-artifacts).

### `UnsupportedGeoParquetError`

The file's own GeoParquet `geo` metadata says its geometry is WKB, or says nothing at all.
These layers render GeoArrow-native geometry only — `geoarrow.point` through
`geoarrow.multipolygon`; `@geoarrow/deck.gl-geoarrow` has no WKB support anywhere.

It carries `parquetUrl` and `encoding` (`null` when the file declared none — a distinct
problem, since the file may not be GeoParquet in any sense, and it gets its own message).

Raised on the plain path **before anything is fetched**, so a large unrenderable file costs
a metadata read rather than a download. All six GeoArrow encodings are accepted there,
including `multipoint` and `multilinestring`, which a co-geoparquet artifact never carries. The fix
in both cases:

```sh
.venv/bin/co-geoparquet build input.parquet output.parquet --encoding geoarrow
```

## Two plain `Error`s worth knowing

Neither carries a `name` to switch on, so both are matched by message; both are raised
before any row group is fetched.

**An artifact these layers cannot draw.** A manifest header declaring `encoding: "wkb"` is
refused, for the same reason `UnsupportedGeoParquetError` refuses a WKB file. A header with
no `encoding` key at all is refused as the legacy quantized `x: int32, y: int32` layout,
which the format's backward-compatibility rule assigns that meaning — but only after the
header's own `parquet_schema` has been consulted, when it carries one: that key is the
geometry column's Parquet schema, so a group element there is GeoArrow and a `BYTE_ARRAY`
leaf is WKB, whichever way the `encoding` key went missing.

**A relative `manifestUrl` with nothing to resolve it against.** In a browser `./data/x.gpqm`
resolves against the page. Outside one (SSR, a Node test) there is no page, so it is refused
rather than resolved against an invented base that no fetch could serve. Pass an absolute
`manifestUrl`, or pass `parquetUrl` explicitly.

## What is not an error

| Situation | What actually happens |
|---|---|
| A pan supersedes a plan | The in-flight reads are aborted. Not reported |
| `simplify` set on an artifact with no `vertex_err` column | Silent no-op |
| `simplify` set on the [plain path](/guide/plain-geoparquet) | Silent no-op, pinned at `qMin: 0` — no manifest declares the column's quantisation, so it is not read at all ([FORMAT](/FORMAT#reader-recipe)) |
| `columns` set on the plain path | Ignored — the table *is* the file, so every column comes along anyway |
| A bucket that forbids `If-Match` in CORS (a bare `TypeError` from the refused preflight, or a `403`) | The reader retries that read once without the header, drops it for the session, and records `stats().etagEnforcement === "response-etag"`. A `412` is *not* this case: it is a real precondition failure, and it raises `ObjectChangedError` |
| A row group selects zero rows after `lod_level` filtering | An empty batch, drawn as nothing |
| `sublayer` returns `null` | Nothing is drawn, and the fetch/decode path keeps running — which is how you isolate a memory leak |

## Diagnosing

`onFetcher` gives you the handle the errors came from:

```js
onFetcher: async (f) => {
  if (!f) return;                       // finalized, fetcher disposed
  const ready = await f.ready;
  console.log(ready.source, ready.footerReason, ready.etag);
  console.log(f.stats());               // requests, bytes, coalescedSpans, footerBytes
}
```

`ready.footerReason` is the useful one when a read is slower than it should be: it is
`null` when no footer was read, and otherwise **names the missing manifest header key** —
i.e. what a rebuild with the current writer would fix.

On the plain path the handle is the same shape but thinner: `source` is `"plain"`, `etag`
is `null` (the read is unpinned), `footerReason` is a sentence saying the file has no
manifest and is being read whole, and `stats()` reports `footerBytes: 0` with no decode
cache — parquet-wasm reads the file's metadata inside the wasm module, where this package
cannot count the bytes. It is typed as `COGeoParquetSource` (`ready` / `schema()` /
`stats()` / `dispose()`) rather than `COGeoParquetFetcher`, because the two read paths do
not share a `fetchRowGroup`.

In the [demo viewer](/viewer), `__cogpDiag()` in the console dumps the same counters:
plans issued, in-flight and peak in-flight reads, requests, `coalescedSpans`, and whether
offsets came from the manifest, the footer, or a plain manifest-less read.
