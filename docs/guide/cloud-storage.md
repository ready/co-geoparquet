# Cloud storage

Any static host that serves HTTP `Range` requests works — S3, GCS, Cloudflare R2, GitHub
Pages. Upload the `.parquet` and the `.gpqm` side by side and keep their names in step:
the manifest names its companion Parquet in its header, resolved relative to the manifest
URL.

There is no server component. The read path is `GET` with a `Range` header, and a bucket
policy is the entire deployment.

## Three things the object must do

### 1. Serve ranges

`Accept-Ranges: bytes`, and a `Range` request answered `206` with a `Content-Range`. The
reader's very first act is a one-byte range GET, which is how it learns the object's true
length and its `ETag`. A host that answers `200` with the whole body instead makes every
read *look* like it worked while returning the wrong bytes.

### 2. Serve the bytes uncompressed

A host that gzips `application/octet-stream` reports a compressed `Content-Length`, and
**every byte offset in the manifest then points at the wrong place.** This is not
hypothetical: GitHub Pages was measured serving the 47,558,256 B Texas artifact as a
46,661,322 B response ([Measurements, older
measurements](/MEASUREMENTS#older-measurements)).

Check it with `curl` before trusting a host:

```sh
curl -sI -H 'Range: bytes=0-0' https://…/out.parquet | grep -iE 'content-(range|length|encoding)|accept-ranges|etag'
```

You want `accept-ranges: bytes`, a `content-range: bytes 0-0/<the file's real size>`, and
**no** `content-encoding`.

The manifest is different: it is gzip *content*, not gzip *transport*. It is fetched whole
and decoded by the reader, so a host that also gzips it in transit is merely wasteful.

### 3. Allow the right CORS headers

Defaults are not enough. This is the configuration behind the demo artifacts:

```json
[
  {
    "AllowedOrigins": ["*"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["range", "if-match", "if-none-match"],
    "ExposeHeaders": ["ETag", "Content-Range", "Content-Length", "Accept-Ranges"],
    "MaxAgeSeconds": 7200
  }
]
```

The **exposed** headers are what let a cross-origin reader see the object's real size
(`Content-Range` on the one-byte probe) and its version (`ETag`). Without them the fetch
succeeds and the reader is blind.

On GCS the same policy in its own shape:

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

::: warning `if-match` is the one that is easy to miss
It is a request header, so it belongs in `AllowedHeaders`, and it is what makes ETag
pinning enforceable by the server rather than only detectable by the client. See below.
:::

## ETag pinning, and why `if-match` matters

Reading an object over dozens of range requests takes seconds. An overwrite mid-read hands
back bytes from two different versions of the file — a **torn read** that decodes to
garbage rather than to an error, which is the worst failure mode there is.

The reader pins every request to the `ETag` it saw at open, and enforces that two ways:

- **`If-Match`** on each range request, so the server refuses with `412` instead of
  serving the wrong version's bytes; and
- **a comparison of the `ETag` on each response**, which catches the same overwrite one
  read later.

Neither alone is sufficient, which is why both are there. `If-Match` is not a
CORS-safelisted request header, so a cross-origin range read carrying it needs the
preflight to allow it. A bucket that does not gets its `OPTIONS` answered `403`, and the
fetch fails with a bare `TypeError`. The reader handles that — it retries once without the
header, drops it for the session, and records the downgrade in `getTelemetry().etagEnforcement`
as `"response-etag"` instead of `"if-match"` — but allowing `if-match` is what gets you the
strong guarantee.

`if-none-match` is what lets the browser revalidate instead of re-downloading. The reader
never takes an object's version from the browser cache: the manifest fetch, the `.gpqm`
existence probe, and the one-byte probe that sizes the Parquet and pins its `ETag` all go
out with `cache: "no-cache"`. That costs a round trip that ends in `304` when nothing
changed, and it holds even for an object served as `immutable`, which the browser would
otherwise reuse for a year without asking. Range reads still come from the cache. A read
carrying `If-Match` bypasses the browser cache anyway. In `"response-etag"` mode, a cached
range whose `ETag` differs from the pin is read once more with `cache: "reload"`, and only a
server that still answers with another `ETag` counts as a change.

So a page loaded after an overwrite reads the new version, whatever the cache headers say. A
page that was already open during the overwrite gets
[`ObjectChangedError`](/guide/errors#objectchangederror): ranges already read belong to the
previous version, so retrying cannot help and the app should say "artifact changed, reload".

## Versioned keys

The cleanest way to never see a torn read is to never overwrite. Publish each build under
its own key and switch what the page points at:

```
s3://bucket/co-geoparquet/2026-09-03/ca-buildings.parquet
s3://bucket/co-geoparquet/2026-09-03/ca-buildings.gpqm
s3://bucket/co-geoparquet/2026-09-04/ca-buildings.parquet
s3://bucket/co-geoparquet/2026-09-04/ca-buildings.gpqm
```

That gives you three things at once:

- **No torn reads.** A session that opened yesterday's key keeps reading yesterday's
  bytes; its `ETag` pin never fires because nothing under that key changed.
- **Nothing to purge.** The browser revalidates with whatever answers it, so with a CDN in
  front of the bucket an overwritten key has to be purged there too, or the CDN keeps
  answering with the old version. A new key has nothing cached anywhere.
- **A trivial rollback.** Point the page back at the previous prefix.

Keep the pair together — the manifest resolves its companion Parquet **relative to the
manifest URL**, so a manifest and a Parquet under the same prefix need no absolute URL and
no rewrite when the prefix changes. If you do have to serve the Parquet from somewhere the
manifest does not name (a mirror, a signed URL), pass
[`parquetUrl`](/guide/deckgl-layer#where-the-data-comes-from) alongside the manifest as an
override rather than editing the manifest.

Bucket versioning (S3 object versions, GCS generations) is a weaker version of the same
idea: it preserves the old bytes, but the *unqualified* key still returns the new ones
mid-read, so a reader still needs the `ETag` pin.

## Cache headers worth setting

| Object | Suggested | Why |
|---|---|---|
| `.parquet` under a versioned key | `public, max-age=31536000, immutable` | Ranges are the hot path; revalidation on each is pure latency |
| `.gpqm` under a versioned key | `public, max-age=31536000, immutable` | One fetch per session, and it gates everything after it |
| Either, overwritten in place | `public, max-age=60` or `no-cache` | A cached range from the previous version is a torn read a CDN handed you |

## Checking a deployment

```sh
# 1. Ranges, size, ETag, and no transport compression:
curl -sI -H 'Range: bytes=0-0' https://…/ca-buildings.parquet

# 2. The CORS preflight the browser will actually send:
curl -si -X OPTIONS https://…/ca-buildings.parquet \
  -H 'Origin: https://example.com' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: range, if-match' | head -20

# 3. The manifest downloads and decodes:
curl -s https://…/ca-buildings.gpqm | gzip -dc | head -c 8 | xxd
```

Step 2 should come back `200`/`204` with `access-control-allow-headers` naming both
`range` and `if-match`. Step 3 should print the `GPQM3` magic.

## Next

- [The deck.gl layer](/guide/deckgl-layer) — reading what you just published.
- [Errors](/guide/errors) — `ObjectChangedError` and the rest.
