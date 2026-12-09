# Installing

co-geoparquet ships two packages from one repository:

| Package | Where it is published |
|---|---|
| `@ready.net/co-geoparquet-layers` (deck.gl layers, manifest decoder, query planner) | npmjs.com |
| `co-geoparquet` (Python writer and CLI) | pypi.org, plus the wheel and sdist attached to each GitHub Release |

Each package has its own version and `CHANGELOG.md`, released by
[release-please](https://github.com/googleapis/release-please) with tags
`co-geoparquet-layers-vX.Y.Z` and `co-geoparquet-vX.Y.Z`: deck.gl 10 and Python from
`master`, deck.gl 9 from `deckgl-9`.

## Node: `@ready.net/co-geoparquet-layers`

Published on [npmjs.com](https://www.npmjs.com/package/@ready.net/co-geoparquet-layers);
no registry configuration or token needed. Two release lines share the package name:

| deck.gl | Versions | Branch | Install |
|---|---|---|---|
| 9 | `1.x` | `deckgl-9` | `npm install @ready.net/co-geoparquet-layers` |
| 10 (beta) | `2.x` betas | `master` | `npm install @ready.net/co-geoparquet-layers@next` |

The rest of this page describes the deck.gl 10 line (`@next`).

```bash
npm install @ready.net/co-geoparquet-layers@next
```

Peer dependencies (see `peerDependencies` in `packages/layers/package.json`):

- Required: `@loaders.gl/core` (`^5.0.5`), `@loaders.gl/tables` (`^5.0.5`) and
  `apache-arrow` (`>=21`). loaders.gl's `ParquetSource` reads both artifacts and
  [plain GeoParquet](./plain-geoparquet.md); it is loaded by dynamic `import()`, so
  importing the main entry does not load it.
- Optional: `@deck.gl/core` and `@deck.gl/layers` (`^10.0.0-alpha.3`) and
  `@math.gl/geometry` (`^5.0.5`, earcut for polygon fills). Only the `./layers` entry
  point (`COGeoParquetLayer`) imports them.

A source-only install, with no deck.gl:

```bash
npm install @ready.net/co-geoparquet-layers @loaders.gl/core@5.0.5 @loaders.gl/tables@5.0.5 apache-arrow
```

No npm `overrides` entry is needed. If your app has one for `@geoarrow/deck.gl-geoarrow`,
remove it.

## Python: `co-geoparquet`

Published on [PyPI](https://pypi.org/project/co-geoparquet/); no index configuration or
token needed. Requires Python 3.12 or later.

```bash
pip install co-geoparquet
```

or, in `pyproject.toml`:

```toml
[project]
dependencies = ["co-geoparquet>=0.1"]
```

Import name and CLI:

```python
import co_geoparquet
co_geoparquet.__version__
```

```bash
co-geoparquet --help
```

Builds run in DuckDB and install two DuckDB extensions the first time they are needed:
`spatial` (every build) and `onager`, a community extension for road strokes (line builds
with the default `stroke` selector). DuckDB downloads each once into
`~/.duckdb/extensions`. For an offline machine, run
`INSTALL spatial; INSTALL onager FROM community;` on a connected one with the same DuckDB
version and copy that directory across.

## How the packages are published

Both are published by `.github/workflows/release-please.yml` through trusted publishing,
so no registry token is stored in the repository:

- **npm** (`publish-npm` job): npmjs.com trusts that workflow and exchanges its GitHub
  OIDC token for a one-time publish credential; npm attaches a provenance
  attestation when the repository is public.
- **PyPI** (`publish-python` job): runs the tests, builds the wheel and sdist, attaches
  them to the GitHub Release, and uploads them with `pypa/gh-action-pypi-publish` from the
  `pypi` GitHub environment.
