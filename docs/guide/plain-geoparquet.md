# Plain GeoParquet (no manifest)

By default the layer also renders an ordinary GeoParquet file that has no `.gpqm` beside it.
The whole file is downloaded, so this suits small files. For large ones,
[build an artifact](/guide/creating-artifacts).

## Identifying an artifact by its Parquet

```js
new COGeoParquetLayer({
  id: "someone-elses-file",
  source: "https://…/buildings.parquet",
  // missingManifest defaults to "plain"; pass "error" to refuse instead
})
```

Given a `.parquet` URL (`.parq` and `.pq` also work, case-insensitively; a query string is
kept), the source asks for `<same>.gpqm` beside it with one GET, which returns the manifest
when there is one.

- **If the manifest is there**, the read is the normal LOD-planned one. The manifest's own
  `parquet` field is ignored in favour of the URL you gave, so a mirrored or signed Parquet
  URL needs no manifest edit. `getTelemetry().manifestUrl` records which manifest was found.
- **If it is missing**, `missingManifest` decides.

## `missingManifest`

| Value | Behaviour |
|---|---|
| `"plain"` *(default)* | The file is read as ordinary GeoParquet, whole. The layer prints one notice saying so |
| `"error"` | A [`MissingManifestError`](/guide/errors#missingmanifesterror) is reported through `onError` and the layer stays empty. The error carries `parquetUrl`, the `manifestUrl` it asked for and the HTTP `status` it got, and its message names the `co-geoparquet build` command that creates a manifest |

Use `"error"` in pipelines where every Parquet should have been built into an artifact, so a
missing manifest is reported instead of triggering a whole-file download. The file's size is
`byteLength` in `source.getMetadata({ formatSpecificMetadata: true })`, with the source from
`onSource`.

A 404 or 410 for the manifest means "no manifest". A 403 is ambiguous (a permissions or
CORS problem on most hosts, but S3 without public ListBucket returns 403 for a missing
object), so it is treated as absent. Under the default, a manifest that exists but cannot be
read therefore falls back to the whole-file path; `"error"` mode surfaces it, with the
status. Any other answer (a 5xx, a refused request) is not taken as an answer: the source
asks again with a one-byte range GET and then HEAD before deciding.

## How it reads

A manifest-less file has nothing to plan byte ranges from, so it is read through
`@loaders.gl/tables`' `ParquetSource` (the same reader the planned path uses, so nothing
extra to install) into Arrow record batches, one per row group. These feed the same
per-row-group sublayers as the planned path.

- **The whole file is downloaded on first load**, wherever the camera is.
- **One read per row group** (`ParquetSource.read({rowGroups: [n], signal})`), each drawn as
  it arrives through the same concurrency gate and abort handling, so a plain read is
  progressive and cancellable.
- **Every column comes along.** `columns` is ignored, `getColumns()` answers from metadata
  already in hand (no extra bytes), and recolouring by another attribute needs no refetch or
  new layer `id`.
- **There is no plan.** `onPlan` is never called, and `budget` / `maxRanges` do nothing.
- **There are no LOD levels.** `onLodLoad` reports level 0 and every row group.
- **`simplify` is a no-op.** Only a manifest header declares how a `vertex_err` column is
  quantised, so without one the column is not read, even if present. `onLodLoad` reports
  `qMin: 0` and `verticesDrawn === verticesDecoded`. This is normative in
  [FORMAT](/FORMAT#reader-recipe).
- **Object identity is checked as on the planned path.** Every range response's length and
  `ETag` are compared with those the file was opened at; a mismatch raises
  [`ObjectChangedError`](/guide/errors#objectchangederror). `getTelemetry().etagEnforcement`
  is `"response-etag"`, or `"unpinned"` (with metadata `etag: null`) when the host exposes no
  `ETag`, leaving only the length checked.
- **Batches from `readRowGroups()` / `rebuild()` are not type-conformed**; use `read()` /
  `query()` to concatenate. See [Using the source without deck.gl](/guide/source).
- **`getMetadata({ formatSpecificMetadata: true }).source` is `"plain"`.**

Every request goes through your `fetch` (`core.fetch`), including the `<name>.gpqm` request,
and an abort cancels the request in flight.

`getTelemetry()` is thinner here: `footerBytes` is `0` (`ParquetSource` reads the metadata
itself, so those bytes are not counted), the decode-cache counters are `0` (there is no
decode cache on this path), and `coalescedSpans` equals `requests` equals the row-group
count.

## What it refuses

A file whose geometry these layers cannot draw raises
[`UnsupportedGeoParquetError`](/guide/errors#unsupportedgeoparqueterror) **before any row
group is fetched**, so a large WKB file costs a metadata read, not a download. Two cases,
each with its own message:

- the file declares GeoParquet encoding `"wkb"` (these layers draw GeoArrow-native geometry
  only and have no WKB decoder), or
- it has no readable GeoParquet `geo` metadata, so nothing says how its geometry is encoded.

Both are fixed the same way, which also gives you a manifest and the planned read:

```sh
.venv/bin/co-geoparquet build input.parquet output.parquet --encoding geoarrow
```

All six GeoArrow encodings are accepted, including `multipoint` and `multilinestring`, which
a co-geoparquet artifact never carries. The geometry type the sublayers use comes from the
file's `geo` encoding string (the column's `ARROW:extension:name` is rewritten to match),
not from the nesting depth, since `multipoint` nests as deeply as `linestring`.

## When to use which

| Situation | Do this |
|---|---|
| A file you control, of any size | [Build an artifact](/guide/creating-artifacts). Two files, one command |
| Someone else's small file | Pass its `.parquet` URL as `source`; it is read whole |
| Someone else's large file | Build an artifact from it. The plain path works but downloads everything |
| A `.parquet` URL that *might* have a manifest | Pass it as `source`. Finding out costs one request, which returns the manifest when there is one |

## Next

- [Errors](/guide/errors): the three named failures.
- [Using the source without deck.gl](/guide/source): `read()`, `query()`, `explain()`.
