# Cloud storage

Any static host that serves HTTP `Range` requests works: S3, GCS, Cloudflare R2, GitHub
Pages. There is no server component. Upload the `.parquet` and the `.gpqm` side by side and
keep their names in step: the manifest names its Parquet in its header, resolved relative
to the manifest URL.

## Three things the object must do

### 1. Serve ranges

`Accept-Ranges: bytes`, and a `Range` request answered `206` with a `Content-Range`. The
reader opens with a one-byte range GET to learn the object's length and `ETag`. A host that
answers `200` with the whole body returns the wrong bytes for every read.

For local samples, Vite's `public/` folder works: its dev server answers the one-byte GET
with the whole file under a `206`, and the reader keeps only the byte it asked for. Files
Vite serves from anywhere else come back `200`, without range support.

### 2. Serve the bytes uncompressed

If a host gzips `application/octet-stream` in transit, it reports a compressed
`Content-Length` and **every byte offset in the manifest points at the wrong place.**
GitHub Pages does this. Check a host with `curl`:

```sh
curl -sI -H 'Range: bytes=0-0' https://…/out.parquet | grep -iE 'content-(range|length|encoding)|accept-ranges|etag'
```

You want `accept-ranges: bytes`, `content-range: bytes 0-0/<the file's real size>`, and
**no** `content-encoding`.

The manifest is gzip *content*, fetched whole and decoded by the reader, so transport
compression on it is harmless.

### 3. Allow the right CORS headers

Defaults are not enough. On S3 or R2:

```json
[
  {
    "AllowedOrigins": ["*"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["range"],
    "ExposeHeaders": ["ETag", "Content-Range", "Content-Length", "Accept-Ranges"],
    "MaxAgeSeconds": 7200
  }
]
```

The **exposed** headers let a cross-origin reader see the object's real size
(`Content-Range` on the one-byte probe) and its version (`ETag`). Without them the fetch
succeeds but the reader cannot see either.

On GCS:

```json
[
  {
    "origin": ["*"],
    "method": ["GET", "HEAD"],
    "responseHeader": ["ETag", "Content-Range", "Content-Length", "Accept-Ranges"],
    "maxAgeSeconds": 7200
  }
]
```

```sh
gcloud storage buckets update gs://BUCKET --cors-file=cors.json
```

## ETag checking

A read spans many range requests. If the object is overwritten mid-read, the reader gets
bytes from two versions: a **torn read**, which decodes to garbage rather than failing.

The reader goes through loaders.gl's `HttpFile`, which records the object's length and
`ETag` at open and checks **every range response** against them; a response from a
different version fails the read. `getTelemetry().etagEnforcement` is `"response-etag"` when
that check is in force and `"unpinned"` when the host exposed no `ETag`; then only a change
of length is caught.

The manifest request uses `cache: "no-cache"`, so the reader
never takes an object's version from the browser cache, even for an object served as
`immutable`. A page loaded after an overwrite reads the new version. A page that was open
during the overwrite gets [`ObjectChangedError`](/guide/errors#objectchangederror):
retrying cannot help, and the app should say "artifact changed, reload".

## Versioned keys

The simplest way to avoid torn reads is to never overwrite. Publish each build under its
own key and switch what the page points at:

```
s3://bucket/co-geoparquet/2026-09-03/ca-buildings.parquet
s3://bucket/co-geoparquet/2026-09-03/ca-buildings.gpqm
s3://bucket/co-geoparquet/2026-09-04/ca-buildings.parquet
s3://bucket/co-geoparquet/2026-09-04/ca-buildings.gpqm
```

- **No torn reads.** A session that opened yesterday's key keeps reading yesterday's bytes.
- **Nothing to purge.** An overwritten key must also be purged from any CDN in front of the
  bucket; a new key has nothing cached.
- **Easy rollback.** Point the page back at the previous prefix.

Keep each manifest and Parquet under the same prefix so the relative reference keeps
working. To serve the Parquet from somewhere the manifest does not name (a mirror, a signed
URL), pass [`parquetUrl`](/guide/deckgl-layer#where-the-data-comes-from) instead of editing
the manifest.

Bucket versioning (S3 object versions, GCS generations) keeps the old bytes, but the
unqualified key still returns the new ones mid-read, so you still rely on the `ETag` check.

## Cache headers worth setting

| Object | Suggested | Why |
|---|---|---|
| `.parquet` under a versioned key | `public, max-age=31536000, immutable` | Ranges are the hot path; revalidating each one adds latency |
| `.gpqm` under a versioned key | `public, max-age=31536000, immutable` | Fetched once per session |
| Either, overwritten in place | `public, max-age=60` or `no-cache` | A CDN-cached range from the previous version is a torn read |

## Checking a deployment

```sh
# 1. Ranges, size, ETag, and no transport compression:
curl -sI -H 'Range: bytes=0-0' https://…/ca-buildings.parquet

# 2. The CORS preflight the browser sends:
curl -si -X OPTIONS https://…/ca-buildings.parquet \
  -H 'Origin: https://example.com' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: range' | head -20

# 3. The manifest downloads and decodes:
curl -s https://…/ca-buildings.gpqm | gzip -dc | head -c 8 | xxd
```

Step 2 should return `200`/`204` with `access-control-allow-headers` naming `range`. Step 3
should print the `GPQM3` magic.

## Next

- [The deck.gl layer](/guide/deckgl-layer): reading what you just published.
- [Errors](/guide/errors): `ObjectChangedError` and the rest.
