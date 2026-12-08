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
      The manifest header carries the bbox, geometry types, codec and Parquet schema, so
      opening an artifact reads no Parquet bytes beyond a one-byte length probe.
    link: /WALKTHROUGH
  - title: First paint at a fixed cost
    details: >
      Lines and polygons cap LOD level 0 by bytes (2 MiB by default), so the first
      full-extent view costs about the same whatever the input size.
    link: /guide/concepts
  - title: Still an ordinary GeoParquet file
    details: >
      DuckDB, GDAL and geopandas open the Parquet unchanged: one row per feature, a
      GeoParquet 1.1 geometry column, no extra column. The manifest is a small sidecar
      (139.7 KB for 16.1M buildings) and the only thing that is new.
    link: /FORMAT
  - title: No tile server, no request-time work
    details: >
      Put both files on S3 or any static host. A browser turns its viewport into Hilbert
      ranges, those into byte ranges, and draws each row group as it lands.
    link: /guide/deckgl-layer
---

<div class="vp-doc home-extra">

::: warning Developed with AI
Most of this project's code, tests and documentation were written by AI coding assistants (Anthropic's Claude, through Claude Code), directed and reviewed by a human maintainer. It has a test suite, but AI-written code can be wrong in ways that look right. Check its output against your own data, review it before you depend on it in production, and report anything that looks off.
:::

## Two files, and nothing else

A co-geoparquet artifact is a **GeoParquet file** whose rows are sorted along a Hilbert curve and
grouped into LOD levels, plus a small gzipped **manifest** (`.gpqm`) recording, per row
group, the Hilbert range its rows cover and the byte range that holds their geometry.
A browser turns a viewport into HTTP range requests and downloads only the row groups it
needs, straight from S3, GCS or any static host.

```sh
co-geoparquet build input.parquet out.parquet    # -> out.parquet + out.gpqm
```

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";

new COGeoParquetLayer({ id: "mine", source: "https://…/out.parquet" })
```

[![3.0M LA buildings at z13, drawn from the LOD level a 5,000-row budget selected](./la-buildings-z13.jpeg)](/viewer)

*3.0M LA buildings at z13 in the [demo viewer](/viewer), coloured by LOD level.*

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
