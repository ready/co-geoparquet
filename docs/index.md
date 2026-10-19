---
layout: home
titleTemplate: cloud-optimized GeoParquet

hero:
  name: co-geoparquet
  text: Cloud-optimized GeoParquet
  tagline: Store each vertex once, fetch only the bytes a viewport needs.
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: Open the viewer
      link: /viewer
    - theme: alt
      text: How a read works
      link: /WALKTHROUGH

features:
  - title: Opens without reading a footer
    details: >
      Manifest 0.2 carries the bbox, geometry types, codec and Parquet schema in its
      header, so an open costs 0 requests and 0 bytes past a one-byte length probe. The
      10.40 MB footer of the 2.14 GB California buildings artifact is never fetched.
    link: /WALKTHROUGH
  - title: First paint at a fixed cost
    details: >
      A byte budget, not a row count, closes LOD level 0 — so it lands at 1.6–1.9 MB on
      every geometry artifact regardless of input size: 1.70 MB for 16.1M California
      buildings, 1.62 MB for 3.0M LA buildings. 8 requests, 321 ms cold over the public
      internet.
    link: /guide/concepts
  - title: Still an ordinary GeoParquet file
    details: >
      DuckDB, GDAL and geopandas open the Parquet unchanged — one row per feature, a
      GeoParquet 1.1 geometry column, and no extra column added. The manifest is a 5.6 KB
      to 139.7 KB sidecar, and it is the only thing that is new.
    link: /FORMAT
  - title: No tile server, no request-time work
    details: >
      125.4M Overture places live in one 2,926.53 MB object with a 128.4 KB manifest on
      S3. A browser turns its viewport into Hilbert ranges, those into byte ranges, and
      draws each row group as it lands.
    link: /guide/deckgl-layer
---

<div class="vp-doc home-extra">

::: warning Developed with AI
Most of this project's code, tests and documentation were written by AI coding assistants (Anthropic's Claude, through Claude Code), directed and reviewed by a human maintainer. It has a test suite and its performance numbers are measured, not estimated, but AI-written code can be wrong in ways that look right. Check its output against your own data, review it before you depend on it in production, and report anything that looks off.
:::

## Two files, and nothing else

A co-geoparquet artifact is a **GeoParquet file** whose rows are sorted along a Hilbert curve and
grouped into LOD levels, plus a small gzipped **manifest** (`.gpqm`) recording, per row
group, the Hilbert range its rows cover and the byte range that holds their geometry.

Because the manifest carries the byte offsets, a browser can turn a viewport into HTTP
range requests and download only the row groups it needs — straight from S3, GCS or any
static host, with no tile server, no preprocessing step at request time, and no Parquet
footer read.

```sh
.venv/bin/co-geoparquet build input.parquet out.parquet    # -> out.parquet + out.gpqm
```

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";

new COGeoParquetLayer({ id: "mine", manifestUrl: "https://…/out.gpqm" })
```

[![3.0M LA buildings at z13, drawn from the LOD level a 5,000-row budget selected](./la-buildings-z13.jpeg)](/viewer)

*3.0M LA buildings at z13 in the [demo viewer](/viewer), coloured by LOD level. Every
number on this page comes from a recorded run in [Measurements](/MEASUREMENTS).*

</div>

<style>
.home-extra {
  max-width: 768px;
  margin: 0 auto;
  padding: 16px 24px 96px;
}
.home-extra em {
  color: var(--vp-c-text-2);
}
</style>
