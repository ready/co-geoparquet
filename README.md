# co-geoparquet — cloud-optimized GeoParquet

[![PyPI](https://img.shields.io/pypi/v/co-geoparquet?label=PyPI&style=flat-square)](https://pypi.org/project/co-geoparquet/)
[![Python](https://img.shields.io/pypi/pyversions/co-geoparquet?style=flat-square)](https://pypi.org/project/co-geoparquet/)
[![npm](https://img.shields.io/npm/v/@ready.net/co-geoparquet-layers?label=npm&style=flat-square)](https://www.npmjs.com/package/@ready.net/co-geoparquet-layers)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

> [!WARNING]
> **Developed with AI.** Most of this project's code, tests and documentation were written by AI coding assistants (Anthropic's Claude, through Claude Code), directed and reviewed by a human maintainer. It has a test suite, but AI-written code can be wrong in ways that look right. Check its output against your own data, review it before you depend on it in production, and report anything that looks off.

A co-geoparquet artifact is two files: a **GeoParquet file** whose rows are sorted along a
Hilbert curve and grouped into LOD levels, and a small gzipped **manifest** (`.gpqm`) that
records, per row group, the Hilbert range its rows cover and the byte range that holds
their geometry. A browser turns a viewport into HTTP range requests and downloads only the
row groups it needs, straight from S3, GCS or any static host: no tile server, no
request-time work, no Parquet footer read. The Parquet file stays ordinary GeoParquet that
DuckDB, GDAL and geopandas open unchanged.

This is one opinionated design among several (GeoParquet bbox `covering`, FlatGeobuf,
PMTiles, vector tiles). The closest is
[Kanahiro/cloud-optimized-geoparquet](https://github.com/Kanahiro/cloud-optimized-geoparquet),
which keeps its index in the Parquet footer instead of a sidecar. See
[how it relates to other approaches](docs/guide/what-is-co-geoparquet.md#how-it-relates-to-other-approaches).

| Package | What it does |
|---|---|
| `co-geoparquet` (Python, `packages/write`) | Builds artifacts from GeoParquet: Hilbert sort, LOD assignment, Parquet + manifest, the `co-geoparquet` CLI |
| `@ready.net/co-geoparquet-layers` (TypeScript, `packages/layers`) | Decodes the manifest, plans a viewport into byte ranges, fetches and decodes row groups, and renders them as `COGeoParquetLayer` for deck.gl |

## Getting started

```sh
pip install co-geoparquet                         # Python 3.12+
co-geoparquet build input.parquet out.parquet     # -> out.parquet + out.gpqm
```

Upload **both** files to a bucket that serves HTTP Range requests with CORS, then render
them:

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";

new COGeoParquetLayer({ id: "mine", source: "https://…/out.parquet" });
```

The layer finds `out.gpqm` beside the Parquet, plans the view, fetches the row groups, and
picks its deck.gl sublayer from the geometry. The reading is done by `COGeoParquetSource`,
a loaders.gl 5 `DataSource` you can also [use without deck.gl](docs/guide/source.md).

A `.parquet` with no manifest beside it is read whole, as
[plain GeoParquet](docs/guide/plain-geoparquet.md), with no viewport planning.

To try it without writing code, see the [viewer guide](docs/viewer.md).

## Documentation

The documentation in [`docs/`](docs/) is published as a VitePress site.

- **Start here:** [What is co-geoparquet?](docs/guide/what-is-co-geoparquet.md) ·
  [Getting started](docs/guide/getting-started.md) ·
  [Installing the packages](docs/guide/installing.md) ·
  [How a read works, on ten points](docs/WALKTHROUGH.md)
- **Building artifacts:** [Concepts](docs/guide/concepts.md) ·
  [Creating artifacts](docs/guide/creating-artifacts.md) ·
  [How builds use memory](docs/guide/streaming.md) ·
  [Vertex importance](docs/BLG_TREE.md) ·
  [Cloud storage and CORS](docs/guide/cloud-storage.md)
- **Rendering:** [deck.gl layer and props](docs/guide/deckgl-layer.md) ·
  [Attribute columns and styling](docs/guide/attributes.md) ·
  [Simplify by zoom](docs/guide/simplify.md) ·
  [Plain GeoParquet without a manifest](docs/guide/plain-geoparquet.md) ·
  [Using the source without deck.gl](docs/guide/source.md) ·
  [Errors](docs/guide/errors.md)
- **Reference:** [Format specification](docs/FORMAT.md) ·
  [Conformance fixtures](docs/reference/conformance.md)

## Development

```sh
# Python writer
python3.12 -m venv .venv
.venv/bin/pip install -e "packages/write[dev]"
.venv/bin/python -m pytest packages/write

# TypeScript layers (dist/ is gitignored; the viewer and the docs import from it)
cd packages/layers && npm install && npm run build && npm test

# Docs site
cd docs && npm install && npm run docs:dev
```

## License

The code is MIT — see [LICENSE](LICENSE).

The sample data keeps the licence of its source:

- **[Overture Maps Foundation](https://overturemaps.org)**. The bundled Texas demo
  (`viewer/data/tx.parquet`), the hosted demo artifacts in the docs, and the test fixture
  `packages/write/tests/data/buildings_la_sample.parquet` are built from Overture data.
  Places are under [CDLA-Permissive-2.0](https://cdla.dev/permissive-2-0/); buildings and
  road segments include OpenStreetMap data and are under
  [ODbL](https://opendatacommons.org/licenses/odbl/). See
  [Overture's attribution guidance](https://docs.overturemaps.org/attribution/).
  © OpenStreetMap contributors, Overture Maps Foundation.
- **Basemap.** The viewer draws OpenStreetMap's vector tiles,
  © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under ODbL.
