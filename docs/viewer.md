---
title: Live viewer
description: The co-geoparquet demo viewer, embedded — public artifacts read straight from S3 over HTTP Range requests.
sidebar: false
aside: false
outline: false
prev: false
next: false
editLink: false
---

<ViewerFrame />

<div class="viewer-prose">

# Live viewer

The frame above is `viewer/index.html` from the repo, unmodified: a build-free page (plain
ES modules, deck.gl and Arrow from a CDN via an import map) driving `COGeoParquetLayer`
against artifacts read straight from object storage. deck.gl is loaded once from its
prebuilt bundle, and `viewer/deck-shim.js` hands that single copy to every `@deck.gl/*`
import.

Pick an artifact from the row above the map, or paste a `.parquet` or `.gpqm` URL into
**Open a URL**. Any host that serves Range requests with CORS works; see
[Cloud storage](/guide/cloud-storage).

## The panels

The left panel shows:

- **This view**: bytes and range requests for the current view, the share of the file read
  so far, and the features and row groups drawn.
- The layer types the geometry supports.
- **Display** (collapsed): basemap, **Feature budget** (1.5k, 5k, No limit) and
  **Simplify lines**.
- **Colour by column** (collapsed): **List columns**, then pick a column to colour by.

Labels with a help cursor explain themselves on hover or focus.

**Show internals** opens a second panel: **Plan** (level of detail, Hilbert ranges,
vertices), **Source** (where the footer came from, footer bytes, ETag, file size, cache),
**Manifest queries**, **Row-group inspector**, **Hilbert curve overlay**, **Zoom** (the
**Between levels** setting: keep the previous level drawn until the new one loads, or clear
it) and **Missing manifest**. `?internals=1` opens it from a link, and the choice is
remembered per browser.

## What to look at

- **The open costs nothing.** The manifest header carries the bbox, geometry types, codec
  and schema, so no Parquet footer is read: **Footer from** reads `manifest`.
- **First paint is progressive.** Row groups are drawn as they arrive, each as its own
  sublayer with a stable `L{level}:{group}` id.
- **Panning is cheap.** Row groups the new view still selects keep their sublayers and GPU
  buffers; only the difference is fetched.
- **The budget sets the cost.** A higher feature budget selects finer levels and many more
  row groups for the same view.
- **Columns can cost a footer read.** Colour by a column on an artifact that does not
  address its attribute columns and **Footer from** changes from `manifest` to `footer`.
  Artifacts built with `--attribute-offsets` (the default) stay on `manifest`; see
  [Attribute columns](/guide/attributes#what-it-costs).
- **Simplify costs no requests.** On an artifact built with `--vertex-err`, changing
  **Simplify lines** rebuilds the batches from the decode cache, and **Vertices drawn**
  changes with no bytes on the wire.

`__cogpDiag()` in the browser console dumps the live counters: plans issued, in-flight and
peak in-flight reads, requests, `coalescedSpans`, and whether offsets came from the
manifest, the footer, or a plain manifest-less read.

## The presets

The preset row comes from `COGP_ARTIFACT_BASE`, the bucket a deploy of this site points at.
The repository names no bucket, so a checkout or fork without it shows only the bundled
Texas artifact. Set it to a host serving the files below:

```sh
cd docs && COGP_ARTIFACT_BASE=https://data.example.com/cogp npm run docs:build
```

The remote presets, by filename (`<base>/ca-buildings.gpqm` and so on):

| preset | file | kind | rows | Parquet | manifest |
|---|---|---|---|---|---|
| CA buildings | `ca-buildings.gpqm` | MultiPolygon | 16,145,036 | 2,137.94 MB | 139.7 KB |
| CA road segments | `ca-segments.gpqm` | LineString | 5,219,738 | 785.86 MB | 59.6 KB |
| LA buildings | `la-buildings.gpqm` | MultiPolygon | 2,957,071 | 475.43 MB | 33.8 KB |
| LA buildings + vertex_err | `la-buildings-verr.gpqm` | MultiPolygon | 2,957,071 | 515.01 MB | 37.2 KB |
| LA road segments | `la-segments.gpqm` | LineString | 682,066 | 68.40 MB | 5.6 KB |
| LA road segments + vertex_err | `la-segments-verr.gpqm` | LineString | 682,066 | 73.27 MB | 6.0 KB |
| Overture US places | `overture-us.gpqm` | points | 125,449,230 | 2,926.53 MB | 128.4 KB |

The two `+ vertex_err` presets are built with `co-geoparquet build --vertex-err`. They are
the only presets where **Simplify lines** has an effect; on the others it is greyed out.

**Texas (bundled)** is 5M Overture points shipped with the repo in
`viewer/data/tx.parquet` (47 MB), loaded by a same-origin relative path. It needs a host
that serves `Range` requests and does not gzip the file (a gzipped response reports a
compressed `Content-Length`, which breaks every manifest byte offset). It is therefore not
staged into the deployed site by default, and its preset is greyed out when absent. To
include it in a docs build:

```sh
cd docs && DOCS_VIEWER_DATA=1 npm run docs:build && npm run docs:preview
```

All presets are built from [Overture Maps](https://overturemaps.org) data: places under
CDLA-Permissive-2.0, buildings and road segments under ODbL. © OpenStreetMap contributors,
Overture Maps Foundation. The basemap is OpenStreetMap's vector tiles, © OpenStreetMap
contributors.

## Running it from a checkout

Build the layer once (`npm install && npm run build` in `packages/layers`; the viewer
imports `packages/layers/dist/`). Then serve the repo with a Range-capable server, either
the viewer's own:

```sh
node viewer/devserver.mjs [port] [logfile]
# then open http://127.0.0.1:5199/viewer/index.html
```

or the docs dev server (`cd docs && npm run docs:dev`), which serves `viewer/` and
`packages/layers/dist/` from the working tree.

The standalone viewer lists only the bundled Texas artifact. To list your own, copy the
example and set `BASE` in it:

```sh
cp viewer/datasets.local.example.js viewer/datasets.local.js
```

`datasets.local.js` is gitignored; without it the viewer falls back to the bundled
artifact.

### URL parameters

| Parameter | Effect |
|---|---|
| `?url=<.parquet or .gpqm>` | Load an artifact directly. Given the `.parquet`, the manifest is looked for beside it (same name, `.gpqm`); given the `.gpqm`, its companion `.parquet` is read |
| `?missingManifest=error` | Refuse a `.parquet` with no manifest instead of reading it whole (the viewer's default is **Read whole**; see [Plain GeoParquet](/guide/plain-geoparquet)) |
| `?internals=1` | Open the internals panel |
| `?basemap=none` | Turn the basemap off |
| `?keep=0` | Set **Between levels** to **Clear** |

On a plain `.parquet` (no manifest), **Footer from** reads `none (whole file read)`,
**Footer bytes read** reads `n/a` (loaders.gl's `ParquetSource` reads the metadata itself),
and **Simplify lines** is greyed out because it needs a co-geoparquet artifact.

## Working on the viewer and the docs together

`npm run docs:dev` (from `docs/`) serves the viewer from the working tree, so a viewer edit
shows on reload. To point the frame at `viewer/devserver.mjs` instead, for example to read
its request log:

```sh
node viewer/devserver.mjs &
cd docs && VIEWER_DEV_URL=http://127.0.0.1:5199 npm run docs:dev
```

A docs build copies the viewer in with `docs/.vitepress/stage-viewer.mts`, keeping
`/viewer/` and `/packages/layers/dist/` as siblings so the viewer's relative import
resolves unchanged.

</div>

<style>
.viewer-prose {
  max-width: 768px;
  margin: 0 auto;
  padding: 32px 24px 96px;
}
</style>
