# Getting started

Two halves: a Python package that builds artifacts, and a TypeScript package that renders
them. You can start at either end — the six [public artifacts](/viewer) mean you can put
one on screen without building anything.

## Install the writer

Both packages are released from this repository: the Python writer as `co-geoparquet` and
the layers as `@ready.net/co-geoparquet-layers`. To USE them in a project of your own, follow
[Installing](/guide/installing), which covers both registries and their authentication. The
instructions below set up a checkout for working ON them.

```sh
git clone https://github.com/ready/co-geoparquet.git
cd co-geoparquet
python3.12 -m venv .venv
.venv/bin/pip install -e "packages/write[dev]"
```

Python 3.12+. The `[dev]` extra adds pytest and shapely, which only the tests need.
Installing the package also installs a `co-geoparquet` command:

```sh
.venv/bin/co-geoparquet build --help
.venv/bin/python -m pytest packages/write     # 460 passed, 6 skipped
```

## Build an artifact

The input must already be **GeoParquet in lon/lat degrees** (OGC:CRS84 / EPSG:4326) — see
[Creating artifacts](/guide/creating-artifacts#input-requirements) for how to get there
from something else, and for every flag.

```sh
.venv/bin/co-geoparquet build input.parquet out.parquet    # -> out.parquet + out.gpqm
```

Two files come out: the Parquet, and the manifest beside it. Read the manifest back with

```sh
.venv/bin/co-geoparquet inspect out.gpqm --rows 2
```

which prints the header keys and, per LOD layer, each row group's Hilbert start, row range
and geometry byte span.

## Build the renderer

```sh
cd packages/layers
npm install
npm run build     # tsc -p tsconfig.json -> dist/
npm test          # node --test dist/test/*.test.js
```

`npm run build` is not optional: `dist/` is gitignored, and the layer is imported from
it. Peer dependencies are **`@deck.gl/core` 10.0.0-alpha.3**, **`@geoarrow/deck.gl-geoarrow`
0.4.2** (which brings its own deck.gl layer packages and `@geoarrow/geoarrow-js`),
**`@loaders.gl/core` 5.0.3+** and **`apache-arrow` 21+**; `hyparquet` + `hyparquet-compressors`
(the manifest path) and `@loaders.gl/tables` (the plain path) are *optional* peers. An app on
deck.gl 10 needs one `overrides` entry; see [Installing](/guide/installing#apps-on-deck-gl-10-one-override).

## Put it on screen

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";

new COGeoParquetLayer({
  id: "buildings",
  source: "https://data.example.com/cogp/ca-buildings.parquet",  // wherever you put it
})
```

That is the whole minimal case. Given the Parquet URL the layer looks for the companion
`ca-buildings.gpqm` beside it, plans the viewport, streams the selected
row groups, and picks its own deck.gl sublayer (Scatterplot / Path / Polygon) from the
geometry family the data turns out to contain.

`COGeoParquetLayer` is imported **by file path**, not as a bare specifier — the reason, and
the import-map form for a build-free page, are in
[the deck.gl layer](/guide/deckgl-layer#install-and-import).

## Or skip the build entirely

Every artifact the measurements are taken against is public and CORS-enabled, so the
fastest path to a picture is the demo viewer:

- In the docs: **[Live viewer](/viewer)**, with all six as presets.
- From a checkout, with the range-capable dev server the local artifact needs. The
  viewer imports the compiled layer from `packages/layers/dist/`, so run the build above
  first:

  ```sh
  node viewer/devserver.mjs
  # then open http://127.0.0.1:5199/viewer/index.html
  ```

  `?url=` loads an artifact directly — the `.parquet` itself, or its `.gpqm` manifest:

  ```
  ?url=https://data.example.com/cogp/ca-buildings.parquet
  ```

## Next

- [Concepts](/guide/concepts) — Hilbert order, the LOD ladder, the manifest.
- [Creating artifacts](/guide/creating-artifacts) — every `co-geoparquet build` option.
- [Using the source without deck.gl](/guide/source) — the same reads, no layer.
- [How a read works](/WALKTHROUGH) — the same path, traced over ten real points.
