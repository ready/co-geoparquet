# co-geoparquet — cloud-optimized GeoParquet

[![PyPI](https://img.shields.io/pypi/v/co-geoparquet?label=PyPI&style=flat-square)](https://pypi.org/project/co-geoparquet/)
[![Python](https://img.shields.io/pypi/pyversions/co-geoparquet?style=flat-square)](https://pypi.org/project/co-geoparquet/)
[![npm](https://img.shields.io/npm/v/@ready.net/co-geoparquet-layers?label=npm&style=flat-square)](https://www.npmjs.com/package/@ready.net/co-geoparquet-layers)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

> [!WARNING]
> **Developed with AI.** Most of this project's code, tests and documentation were written by AI coding assistants (Anthropic's Claude, through Claude Code), directed and reviewed by a human maintainer. It has a test suite and its performance numbers are measured, not estimated, but AI-written code can be wrong in ways that look right. Check its output against your own data, review it before you depend on it in production, and report anything that looks off.

A co-geoparquet artifact is two files: a **GeoParquet file** whose rows are sorted along a
Hilbert curve and grouped into LOD levels, and a small gzipped **manifest** (`.gpqm`) that
records, per row group, the Hilbert range its rows cover and the byte range that holds
their geometry. Because the manifest carries the byte offsets, a browser can turn a
viewport into HTTP range requests and download only the row groups it needs — straight
from S3, GCS or any static host, with no tile server, no request-time work, and no Parquet
footer read. The Parquet file stays an ordinary GeoParquet file that DuckDB, GDAL and
geopandas open unchanged; the manifest is the only thing that is new.

**This is an opinionated format, and not the only attempt at the problem.** Sorting rows
along a Hilbert curve, baking an LOD ladder into row groups, and putting the byte offsets
in a sidecar rather than reading them from the Parquet footer are choices, not the only way
to do this. Serving large vector data from static storage and fetching only what a viewport
needs is being worked on from several directions in parallel — GeoParquet 1.1's own bbox
`covering` metadata, which lets a reader prune row groups with no sidecar at all;
[FlatGeobuf](https://flatgeobuf.org/), which packs a Hilbert R-tree into the file itself;
[PMTiles](https://protomaps.com/docs/pmtiles), which reaches the same static-hosting story
through tiles; and ordinary vector tiles, still the default answer.

Closest of all is
[Kanahiro/cloud-optimized-geoparquet](https://github.com/Kanahiro/cloud-optimized-geoparquet),
which arrives at the same place from the other side: a COGP file is a valid GeoParquet 1.1
file whose row groups are *physically ordered* coarse-to-fine, with the level boundaries
written into the Parquet footer as `geo.lod` metadata. Each feature appears once and its
geometry is untouched, exactly as here, and a COGP-aware reader range-fetches the leading
row groups its target resolution needs while a plain reader just reads the file in order.
Within a level it packs by Sort-Tile-Recursive rather than along a Hilbert curve, and it
ships reference readers in Rust and TypeScript.

The difference worth knowing is where the index lives and what the reader asks. COGP keeps
it in the footer, so there is one file and nothing to keep in sync — at the price of reading
that footer, which grows with row-group count. co-geoparquet puts it in a sidecar, which is
a second file to publish, and in exchange opens with no footer read at all and answers a
*viewport* rather than a resolution: a deep zoom into one city selects that city's row
groups instead of every row group down to that level.

If a single self-describing file matters more to you than a footer-free open, read theirs
first.

Two packages ship from this repository:

| Package | What it does |
|---|---|
| `co-geoparquet` (Python, `packages/write`) | Builds artifacts from GeoParquet: Hilbert sort, LOD assignment, Parquet + manifest, the `co-geoparquet` CLI |
| `@ready.net/co-geoparquet-layers` (TypeScript, `packages/layers`) | Decodes the manifest, plans a viewport into byte ranges, fetches and decodes row groups, and renders them as `COGeoParquetLayer` for deck.gl |

## Getting started

Build an artifact from any GeoParquet file:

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

The layer looks for `out.gpqm` beside the Parquet, plans the view, fetches the
row groups, and picks its own deck.gl sublayer from the geometry it finds. The reading is
done by `COGeoParquetSource`, a loaders.gl 5 `DataSource` you can also
[use without deck.gl](docs/guide/source.md).

A `.parquet` with no manifest beside it works too — the layer reads it as ordinary GeoParquet:

```js
new COGeoParquetLayer({ id: "theirs", source: "https://…/buildings.parquet" });
```

That second path reads the file whole, with no viewport planning, so it is a way to open
someone else's `.parquet` rather than a substitute for building an artifact. See
[Plain GeoParquet](docs/guide/plain-geoparquet.md).

To see it work before writing any code, open the demo viewer with a preset: the
[viewer guide](docs/viewer.md) explains how.

## Documentation

The full documentation lives in [`docs/`](docs/) and is published as a VitePress site by
the `docs` workflow.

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
  [Measurements](docs/MEASUREMENTS.md) ·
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

The sample data is not covered by that licence. It keeps the licence of its source:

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
