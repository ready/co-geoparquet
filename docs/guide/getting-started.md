# Getting started

Two halves: a Python package that builds artifacts, and a TypeScript package that renders
them. You can start at either end — the six [public artifacts](/viewer) mean you can put
one on screen without building anything.

## Install the writer

The repo is not on PyPI or npm yet, so both halves are installed from a checkout.

```sh
git clone https://github.com/ready/co_geoparquet.git
cd co-geoparquet
python3.12 -m venv .venv
.venv/bin/pip install -e "packages/write[dev]"
```

Python 3.12+. The `[dev]` extra adds pytest and shapely, which only the tests need.
Installing the package also installs a `co-geoparquet` command:

```sh
.venv/bin/co-geoparquet build --help
.venv/bin/python -m pytest packages/write     # 457 passed, 1 skipped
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
npm test          # node --test dist/test/*.test.js — 243 tests
```

`npm run build` is not optional: `dist/` is gitignored, and the layer is imported from
it. Peer dependencies are **deck.gl 9.3** (`@deck.gl/core`, `@deck.gl/layers`,
`@deck.gl/geo-layers`), **`@geoarrow/deck.gl-geoarrow` 0.4**, **`@geoarrow/geoarrow-js`
0.3** and **`apache-arrow` 15+**; `hyparquet` and `hyparquet-compressors` are *optional*
peers, needed only if you use the built-in fetcher rather than
[your own](/guide/byo-reader).

## Put it on screen

```js
import { COGeoParquetLayer } from "./node_modules/@ready/co-geoparquet-layers/dist/src/layers.js";

new COGeoParquetLayer({
  id: "buildings",
  manifestUrl: "https://463002504035-maptiler-engine.s3.amazonaws.com/cogp/ca-buildings.gpqm",
})
```

That is the whole minimal case. Given a manifest URL the layer resolves the companion
Parquet from the manifest's own `parquet` field, plans the viewport, streams the selected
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

  `?url=` loads an artifact directly — a `.gpqm` manifest, or the `.parquet` itself:

  ```
  ?url=https://463002504035-maptiler-engine.s3.amazonaws.com/cogp/ca-buildings.gpqm
  ```

## Next

- [Concepts](/guide/concepts) — Hilbert order, the LOD ladder, the manifest.
- [Creating artifacts](/guide/creating-artifacts) — every `co-geoparquet build` option.
- [How a read works](/WALKTHROUGH) — the same path, traced over ten real points.
