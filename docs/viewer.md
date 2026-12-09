---
title: Live viewer
description: The co-geoparquet demo viewer, embedded — five public artifacts read straight from S3 over HTTP Range requests.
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

The frame above is `viewer/index.html` from the repo, unmodified, served from this site.
It is a build-free page — plain ES modules, deck.gl and Arrow pulled from a CDN via an
import map — driving `COGeoParquetLayer` against artifacts read straight from object
storage.

deck.gl itself comes from its prebuilt bundle (`deck.gl/dist.min.js`), loaded once, with
`viewer/deck-shim.js` handing that single copy to every `@deck.gl/*` import. Per-package CDN
builds load several copies of deck.gl and luma.gl, and every layer then fails with a shader
module name collision.

Pick an artifact from the row above the map, or paste a URL into the viewer's own **Open a
URL** box (give it a `.parquet`, or the `.gpqm` directly). Any host that serves Range
requests with CORS will do; see [Cloud storage](/guide/cloud-storage).

The left panel leads with **This view**: the bytes the current view cost, the share of the
file read so far, and the features and row groups drawn. Below it are the layer types the
geometry supports, then **Display** (basemap, feature budget, simplify) and **Colour by
column**, both collapsed. Labels with an explanation show a help cursor; hover or focus one
to read it.

**Show internals** opens a second panel for people working on the format: the plan (level
of detail, Hilbert ranges, vertices), the source (where the footer came from, footer bytes,
ETag, cache), the manifest queries behind each view, a row-group inspector, the Hilbert
curve overlay, and the missing-manifest setting. `?internals=1` opens it from a link, and
the choice is remembered per browser.

## What to look at

- **The open costs nothing.** `0 req · 0 B` at `ready`: the manifest header carries the
  bbox, geometry types, codec and schema, so no Parquet footer is read. On CA buildings
  that footer is 10.40 MB.
- **First paint is progressive.** Row groups are drawn as they arrive, each as its own
  sublayer under a stable `L{level}:{group}` id. On CA buildings the first row group lands
  at 181 ms and the last at 321 ms.
- **Panning is cheap.** Row groups the new view still selects keep their sublayers and
  their GPU buffers; only the difference is fetched.
- **Raising the budget changes everything.** Statewide CA buildings is 8 row groups /
  1.70 MB at a 5,000-row budget and 512 row groups / 103.90 MB at 500,000
  ([Measurements §6](/MEASUREMENTS)).
- **Asking for a column costs the footer once — on these presets.** Use "List columns" and
  then colour by one: the "Footer from" row under Internals flips from `manifest` to `footer`,
  because none of the published artifacts addresses its attribute columns. Build with
  `--attribute-offsets` (the default) and the row stays on `manifest`
  ([Attribute columns](/guide/attributes#what-it-costs)).
- **`simplify` costs no requests.** Moving the tolerance rebuilds the Arrow batches from
  the decode cache. On an artifact built with `--vertex-err` you can watch
  `verticesDrawn / verticesDecoded` move without a single byte on the wire.

`__cogpDiag()` in the browser console dumps the live counters — plans issued, in-flight and
peak in-flight reads, requests, `coalescedSpans`, and whether offsets came from the
manifest, the footer, or a plain manifest-less read.

## The presets

The preset row is driven by `COGP_ARTIFACT_BASE`, the bucket a deploy of this site points
at. This repository carries no bucket of its own — a hostname names whoever owns it — so a
checkout or a fork shows only the bundled Texas artifact, and setting the variable to a host
serving the files below restores the rest:

```sh
cd docs && COGP_ARTIFACT_BASE=https://data.example.com/cogp npm run docs:build
```

The seven remote entries are the artifacts every number in [Measurements](/MEASUREMENTS) is
taken against, by filename (`<base>/ca-buildings.gpqm` and so on):

| preset | kind | rows | Parquet | manifest |
|---|---|---|---|---|
| CA buildings | MultiPolygon | 16,145,036 | 2,137.94 MB | 139.7 KB |
| CA road segments | LineString | 5,219,738 | 785.86 MB | 59.6 KB |
| LA buildings | MultiPolygon | 2,957,071 | 475.43 MB | 33.8 KB |
| LA road segments | LineString | 682,066 | 68.40 MB | 5.6 KB |
| Overture US places | points | 125,449,230 | 2,926.53 MB | 128.4 KB |

Two more are the same data rebuilt with `co-geoparquet build --vertex-err`
(`la-buildings-verr.gpqm`, `la-segments-verr.gpqm`): **LA buildings + vertex_err**
(2,957,071 MultiPolygons, 515.01 MB Parquet, 37.2 KB manifest, 5 levels) and **LA road
segments + vertex_err** (682,066 lines, 73.27 MB Parquet, 6.0 KB manifest). They are the two
presets where the **simplify** control does anything: the other five carry no `vertex_err`
column, so the control is greyed out on them. Neither is part of the Measurements numbers.

**Texas (bundled)** is different: 5M Overture points that ship *with the repo*, in
`viewer/data/tx.parquet`, so the viewer works with no external storage. It is loaded by a
same-origin relative path rather than a `?url=` parameter, and it needs two things this
site cannot always provide:

- **A host that serves `Range` requests** for a 47 MB local file, and
- **a host that does not gzip it.** A gzipped Parquet reports a compressed
  `Content-Length`, and every byte offset in the manifest then points at the wrong place —
  GitHub Pages was measured doing exactly that to this artifact
  ([Measurements](/MEASUREMENTS#older-measurements)).

So the local artifact is **not staged into the deployed site by default**, and the preset
greys itself out when it is absent. The S3 presets need none of this. To get the local
one:

```sh
# the viewer's own dev server, which does Range properly:
node viewer/devserver.mjs
# then http://127.0.0.1:5199/viewer/index.html

# or the docs dev server, which serves viewer/ from the repo with Range support
# (the docs manifest lives in docs/, so run these from there):
cd docs && npm run docs:dev

# or a docs build that includes the 47 MB artifact:
cd docs && DOCS_VIEWER_DATA=1 npm run docs:build && npm run docs:preview
```

Every preset is built from [Overture Maps](https://overturemaps.org) data: places under
CDLA-Permissive-2.0, buildings and road segments under ODbL. © OpenStreetMap contributors,
Overture Maps Foundation. The basemap is OpenStreetMap's vector tiles, © OpenStreetMap
contributors.

## Running it from a checkout

The viewer imports the compiled layer from `packages/layers/dist/`, which is gitignored,
so build it once (`npm install && npm run build` in `packages/layers`). It also needs a
static server with HTTP Range support — `viewer/devserver.mjs` is one:

```sh
node viewer/devserver.mjs [port] [logfile]
# then open http://127.0.0.1:5199/viewer/index.html
```

Use the dataset picker to try points, lines, polygons, multi-geometries, and plain GeoParquet.
**Buildings with attributes** reads all scalar properties in one open. After clicking a map
feature, open **Picked feature** to see its row group, row index, GeoJSON geometry type,
and properties. **Polygons with vertex thinning** lets you try the fill while changing
simplification.

To add your own datasets, copy `viewer/datasets.local.example.js` to `viewer/datasets.local.js`
and set the bucket URL.

```sh
cp viewer/datasets.local.example.js viewer/datasets.local.js
# then edit BASE in that file
```

It is gitignored for the same reason `COGP_ARTIFACT_BASE` is not hardcoded — a bucket
hostname names whoever owns it. `app.js` imports it if it is there and falls back to the
bundled artifact alone when it is not, so a fresh clone still works; `devserver.mjs` answers
with an empty module so its absence is not even a console line.

`?url=` loads an artifact directly, so a link can point at one without the recipient
pasting anything:

```
?url=https://data.example.com/cogp/ca-buildings.parquet
?url=https://data.example.com/cogp/ca-buildings.gpqm
```

Either form works: point it at the `.parquet` and the page finds the manifest beside it
(same name, `.gpqm`), or name the `.gpqm` and the page reads its companion `.parquet`. The
companion probe runs either way: the source always looks for the manifest beside the
Parquet, so naming the `.gpqm` saves no request. A `.parquet` with no
manifest beside it is governed by **Internals > Missing manifest** (**Read whole** by
default, which downloads the file whole; **Stop** to refuse instead);
[`?missingManifest=error`](/guide/plain-geoparquet) presets the strict mode. On the plain
path the "Footer from" row reads `none (whole file read)`, the **Simplify lines** control is
greyed out with a note saying it needs a co-geoparquet artifact (it is greyed the same way on
an artifact built without `--vertex-err`, and the threshold row reads `n/a`), "Footer bytes
read" reads `n/a` (loaders.gl's `ParquetSource` reads the file's metadata itself, so those
bytes are not counted), and the ETag row shows the file's `ETag` as on the manifest path
(`not exposed` when the host hides it). `?basemap=none` turns the basemap off.

## Working on the viewer and the docs together

`npm run docs:dev` (from `docs/`) serves `viewer/` and `packages/layers/dist/` straight from the working
tree, so a viewer edit shows up on reload. To point the frame at the viewer's own dev
server instead — useful when that server's request log is what you are reading:

```sh
node viewer/devserver.mjs &
cd docs && VIEWER_DEV_URL=http://127.0.0.1:5199 npm run docs:dev
```

For the deployed site the viewer is copied in at build time (`docs/.vitepress/stage-viewer.mts`),
reproducing the repo's own layout — `/viewer/` and `/packages/layers/dist/` as siblings —
so the viewer's relative import of `../packages/layers/dist/src/index.js` resolves with no
edit to the viewer itself.

</div>

<style>
.viewer-prose {
  max-width: 768px;
  margin: 0 auto;
  padding: 32px 24px 96px;
}
</style>
