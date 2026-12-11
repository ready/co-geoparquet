# Getting started

Two halves: a Python package that builds artifacts, and a TypeScript package that renders
them. To use them in your own project, see [Installing](/guide/installing). This page sets
up a checkout of the repository. To see an artifact on screen without building anything,
open the [live viewer](/viewer).

## Install the writer

```sh
git clone https://github.com/ready/co-geoparquet.git
cd co-geoparquet
python3.12 -m venv .venv
.venv/bin/pip install -e "packages/write[dev]"
```

Python 3.12+. The `[dev]` extra adds pytest and shapely for the tests. The install also
provides a `co-geoparquet` command:

```sh
.venv/bin/co-geoparquet build --help
.venv/bin/python -m pytest packages/write
```

## Build an artifact

The input must be **GeoParquet in lon/lat degrees** (OGC:CRS84 / EPSG:4326). See
[Creating artifacts](/guide/creating-artifacts#input-requirements) for converting other
data and for every flag.

```sh
.venv/bin/co-geoparquet build input.parquet out.parquet    # -> out.parquet + out.gpqm
.venv/bin/co-geoparquet inspect out.gpqm --rows 2
```

`inspect` prints the manifest's header keys and, per LOD layer, each row group's Hilbert
start, row range and geometry byte span.

## Build the renderer

```sh
cd packages/layers
npm install
npm run build     # tsc -p tsconfig.json -> dist/
npm test          # node --test dist/test/*.test.js
```

`dist/` is gitignored and the layer is imported from it, so build before use. Peer
dependencies are listed in [Installing](/guide/installing).

## Put it on screen

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";

new COGeoParquetLayer({
  id: "buildings",
  source: "https://data.example.com/cogp/ca-buildings.parquet",  // wherever you put it
})
```

The layer finds `ca-buildings.gpqm` beside the Parquet, plans the viewport, streams the
selected row groups, and picks its deck.gl sublayer (Scatterplot / Path / Polygon) from the
geometry it finds.

`COGeoParquetLayer` is imported by subpath, not the bare package name; see
[the deck.gl layer](/guide/deckgl-layer#install-and-import) for why, and for the
import-map form for a build-free page.

## Run the viewer locally

The viewer imports the compiled layer from `packages/layers/dist/`, so build it first, then
serve the repo with the range-capable dev server:

```sh
node viewer/devserver.mjs
# then open http://127.0.0.1:5199/viewer/index.html
```

`?url=` loads an artifact directly, by its `.parquet` or its `.gpqm`:

```
?url=https://data.example.com/cogp/ca-buildings.parquet
```

## Next

- [Concepts](/guide/concepts) — Hilbert order, the LOD ladder, the manifest.
- [Creating artifacts](/guide/creating-artifacts) — every `co-geoparquet build` option.
- [Using the source without deck.gl](/guide/source) — the same reads, no layer.
- [How a read works](/WALKTHROUGH) — the same path, traced over ten real points.
