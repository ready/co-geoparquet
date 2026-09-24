# co-geoparquet — cloud-optimized GeoParquet

Store each vertex once, fetch only the bytes a viewport needs.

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
through tiles; and ordinary vector tiles, still the default answer. co-geoparquet trades a
second file for a footer-free open and a level-of-detail ladder the reader can stop at; if
neither of those is what you are short of, one of the others may suit you better.

Two packages ship from this repository:

| Package | What it does |
|---|---|
| `co-geoparquet` (Python, `packages/write`) | Builds artifacts from GeoParquet: Hilbert sort, LOD assignment, Parquet + manifest, the `co-geoparquet` CLI |
| `@ready/co-geoparquet-layers` (TypeScript, `packages/layers`) | Decodes the manifest, plans a viewport into byte ranges, fetches and decodes row groups, and renders them as `COGeoParquetLayer` for deck.gl |

## Getting started

Build an artifact from any GeoParquet file:

```sh
python3.12 -m venv .venv
.venv/bin/pip install -e "packages/write[dev]"
.venv/bin/co-geoparquet build input.parquet out.parquet    # -> out.parquet + out.gpqm
```

Upload **both** files to a bucket that serves HTTP Range requests with CORS, then render
them:

```js
import { COGeoParquetLayer } from "@ready/co-geoparquet-layers/layers";

new COGeoParquetLayer({ id: "mine", manifestUrl: "https://…/out.gpqm" });
```

The layer resolves the companion Parquet from the manifest, plans the view, fetches the
row groups, and picks its own deck.gl sublayer from the geometry it finds.

A bare Parquet URL works too — handed one, the layer looks for the manifest beside it and
uses it if it is there, and otherwise reads the file as ordinary GeoParquet:

```js
new COGeoParquetLayer({ id: "theirs", parquetUrl: "https://…/buildings.parquet" });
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
  [Bring your own reader](docs/guide/byo-reader.md) ·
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

```sh
# Published packages, installed from the registry into a throwaway project
smoke/run-npm.sh
smoke/run-python.sh
```

Every pull request runs both suites and builds the docs site (`.github/workflows/ci.yml`).
Releases are cut by release-please from conventional commits on `master`; see
[Installing](docs/guide/installing.md) for how other projects consume them. Each publish is
then installed from the registry and checked by [`smoke/`](smoke/), which also runs weekly —
peers are installed unpinned there, so an upstream release that breaks a fresh install shows
up even when nothing here changed.

## License

MIT — see [LICENSE](LICENSE).
