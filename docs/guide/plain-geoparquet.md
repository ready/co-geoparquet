# Plain GeoParquet (no manifest)

The layer can render an ordinary GeoParquet file that has no `.gpqm` beside it, and does so
by default. It is the right escape hatch for a small file and a poor deal for a large one —
the whole thing is downloaded either way — so the size of what you are opening is worth
knowing, and `missingManifest: "error"` is there for the pipelines where a missing manifest
should be reported rather than worked around.

## Identifying an artifact by its Parquet

```js
new COGeoParquetLayer({
  id: "someone-elses-file",
  source: "https://…/buildings.parquet",
  // missingManifest defaults to "plain"; pass "error" to refuse instead
})
```

Given a `.parquet` URL, the source probes `<same>.gpqm` beside it with a one-byte
range GET. `.parq` and `.pq` are recognised too, case-insensitively, and a query string is
carried over untouched.

- **If the manifest is there**, it is used and the read is the ordinary LOD-planned one.
  The manifest's own `parquet` field is ignored in favour of the URL you gave — so a
  mirrored or signed Parquet URL needs no manifest edit. `getTelemetry().manifestUrl`
  records which manifest was found.
- **If it is missing**, `missingManifest` decides.

The manifest is always the companion `<name>.gpqm` beside the Parquet: there is no manifest
URL or inline manifest input any more. (`parquetUrl` is a deprecated alias of a string
`source`.)

## `missingManifest`

| Value | Behaviour |
|---|---|
| `"plain"` *(default)* | The file is read as ordinary GeoParquet, whole |
| `"error"` | A [`MissingManifestError`](/guide/errors#missingmanifesterror) is reported through `onError` and the layer stays empty. The error carries `parquetUrl`, the `manifestUrl` that was probed, and the HTTP `status` the probe got, and its message names them plus the `co-geoparquet build` that would create one |

`"plain"` is the default so that a bare `.parquet` link renders through the GeoArrow layers
the way any other GeoArrow tool would draw it. The layer prints one notice saying it took
that route; the notice carries no figures, so an ordinary load does not read like a warning.
If you want the file's size, it is `byteLength` in
`source.getMetadata({ formatSpecificMetadata: true })`, with the source from `onSource`.

Pass `"error"` when a `.parquet` without a manifest means something went wrong upstream
rather than a file to read anyway — the plain path does download the entire file, and for a
pipeline where every Parquet is supposed to have been built into an artifact, hearing about
it beats working around it.

Only a 404 or 410 from the probe means "no manifest". A 403 is ambiguous: on most hosts it
is a permissions or CORS problem with a manifest that exists, while an S3 bucket without
public ListBucket answers 403 for a missing object too. A 403 is treated as absent, so
under the default a manifest that exists but cannot be read falls back to the whole-file
path; `"error"` mode is what surfaces it, and the error says which status it saw.

## It is not this package's read stack

`missingManifest: "plain"` does **not** run the manifest path with the manifest taken away.
A manifest-less file has nothing to plan byte ranges from, so it is read on the route every
other GeoArrow tool uses:

    @loaders.gl/tables ParquetSource → Arrow record batches → the same per-row-group GeoArrow sublayers

That is `packages/layers/src/plain.ts`, which `COGeoParquetSource` reaches for you (the `@ready.net/co-geoparquet-layers/plain` subpath and `openPlainParquet` are deprecated, kept for one more release). What the
two paths still share is the *shape* of what arrives — one drawable row group at a time, in
arrival order — so the per-row-group sublayers, the `(level, group)` key arithmetic and the
synthetic constant plan are the same code the planned path uses.

::: info `@loaders.gl/tables` is an optional peer dependency
It is reached through a dynamic `import()` on this path alone, exactly as `hyparquet` is on
the planned one, so a consumer who only ever opens real artifacts never installs it and
never loads it. `viewer/index.html` is a worked example of resolving it through an import
map from a CDN.
:::

## What the plain path guarantees

- **The whole file is downloaded on first load**, wherever the camera is. There is no
  spatial index to consult without a manifest. The layer prints one notice naming the file
  and the route it took; it carries no size or row-group figures, since this is the default
  path and not an incident. The size is `byteLength` in the source's `getMetadata({ formatSpecificMetadata: true })` if you
  want to show it.
- **One read per row group, and the file is fetched once end to end.** Each read is
  `ParquetSource.read({rowGroups: [n], signal})`, which returns that row group as exactly one
  Arrow record batch, which is what a sublayer's `data` prop wants.
- **Every row group is drawn as it arrives**, as its own sublayer, through the same
  concurrency gate and abort handling as the planned path — so a plain read is progressive
  and cancellable.
- **Every column comes along, for free.** In this mode the table *is* the file, so
  `columns` is **ignored** — there is nothing to select — and an attribute-column picker
  works with **no footer step at all**: `getColumns()` answers from metadata already in hand, at
  0 extra bytes. Recolouring by another attribute costs no refetch and no new layer `id`.
- **There is no plan.** `onPlan` is never called, and `budget` / `maxRanges` do nothing.
- **There are no LOD levels.** `onLodLoad` reports level 0 and every row group.
- **`getMetadata({ formatSpecificMetadata: true }).source` reports `"plain"`.**

### And what it does not have

Three things a manifest-backed read has are structurally absent, and each is worth knowing
before you reach for this mode:

- **No `vertex_err`, so [`simplify`](/guide/simplify) is a no-op.** What makes that column
  interpretable is the *manifest header* declaring its quantisation
  (`vertex_err: {"encoding": "log2x8"}`), so a file with no manifest declares no scale — and
  the reader does not read a column of that name even if the Parquet happens to have one,
  rather than thresholding bytes against a tolerance nobody stated. `onLodLoad` reports
  `qMin: 0` and `getTelemetry()` reports `verticesDrawn === verticesDecoded`, whatever `simplify`
  says. This is normative in [FORMAT](/FORMAT#reader-recipe).
- **No ETag pin.** `ParquetSource` issues its own range requests and this package does not
  claim a pin it does not enforce, so nothing sends `If-Match` or compares a response header:
  `getTelemetry().etagEnforcement` is `"unpinned"` and the metadata's `etag` is `null`. A file replaced on
  the server mid-read would be read as a mix of versions, undetected — which is
  [`ObjectChangedError`](/guide/errors#objectchangederror)'s whole job on the planned path.
- **Batches from `readRowGroups()` / `rebuild()` are not type-conformed.** A row group whose
  attribute is entirely null is typed `Null`. Use `read()` / `query()`, which conform every
  batch to the announced schema, when you concatenate. See
  [Using the source without deck.gl](/guide/source).

Every request on this path goes through your `fetch` (set through `core.fetch`), so auth
headers, a proxy or a test double reach the reads as well as the `<name>.gpqm` probe, and an
abort really aborts the request in flight.

`getTelemetry()` is correspondingly thinner: `footerBytes` is `0` (`ParquetSource` reads the
file's metadata itself, so those bytes are not observable here — reported
as 0 rather than guessed at), and the decode-cache counters
(`cachedRowGroups` / `cacheBytes` / `cacheEvicted`) are `0` because there is no decode cache
on this path: the layer already holds every batch it drew, and a second copy of an
already-resident file would buy nothing. `coalescedSpans` equals `requests` equals the row
group count.

## What it costs

Small files are milliseconds either way. The one trade-off is speed on a large file:
loaders.gl's `ParquetSource` read a 47 MB, 5,000,000-point file in about 1.4 s, where the
`parquet-wasm` reader this path used before took about 0.4 s. In return the path has no wasm
binary to ship, sends every request through your `fetch`, and can be cancelled mid-read.

For contrast, the first implementation of this path — a synthesized manifest pushed through
the planned read stack — was slower still and carried the geometry column only.

## What it refuses

A file whose geometry these layers cannot draw raises
[`UnsupportedGeoParquetError`](/guide/errors#unsupportedgeoparqueterror) **before any row
group is fetched** — so a 2 GB WKB file costs a metadata read, not a download. Two cases,
with their own messages:

- the file declares GeoParquet encoding `"wkb"` (these layers render GeoArrow-native
  geometry only — `geoarrow.point` through `geoarrow.multipolygon`, and
  `@geoarrow/deck.gl-geoarrow` has no WKB support anywhere), or
- it carries no readable GeoParquet `geo` metadata at all, so nothing says how (or whether)
  its geometry column is encoded.

Both are fixed the same way, and the message says so:

```sh
.venv/bin/co-geoparquet build input.parquet output.parquet --encoding geoarrow
```

which also gets you a manifest, and with it the LOD ladder and the planned read.

All **six** GeoArrow encodings are accepted, including `multipoint` and `multilinestring`,
which a co-geoparquet artifact never carries. The file's own `geo` encoding string is what picks the
`ARROW:extension:name` the sublayers match on: loaders.gl 5.0.3+ already tags the column, but
a reader that returns it correctly *shaped* with empty field metadata would draw nothing,
silently, so the tag is always rewritten to match the file's `geo` encoding. The name comes from the encoding rather than the nesting depth because
`multipoint` nests exactly as deeply as `linestring`, and a depth-keyed guess would draw a
bag of points as a path.

## When to use which

| Situation | Do this |
|---|---|
| A file you control, of any size | [Build an artifact](/guide/creating-artifacts). Two files, one command |
| Someone else's small file, once | a `.parquet` URL as `source`, which finds no manifest and reads it whole |
| Someone else's large file | Build an artifact from it. The plain path will work and will download the whole thing |
| A `.parquet` URL that *might* have a manifest | a `.parquet` URL as `source`. The probe costs one range request and finds it if it is there |

## Next

- [Errors](/guide/errors) — the three named failures.
- [Using the source without deck.gl](/guide/source) — `read()`, `query()`, `explain()`.
