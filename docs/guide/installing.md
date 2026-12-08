# Installing

co-geoparquet ships two packages from one repository:

| Package | Where it is published |
|---|---|
| `@ready.net/co-geoparquet-layers` (deck.gl layers, manifest decoder, query planner) | npmjs.com |
| `co-geoparquet` (Python writer and CLI) | pypi.org, plus the wheel and sdist attached to each GitHub Release |

Releases are cut by [release-please](https://github.com/googleapis/release-please) from
conventional commits on `master`. Tags are `co-geoparquet-layers-vX.Y.Z` and
`co-geoparquet-vX.Y.Z`, and each package has its own `CHANGELOG.md` and its own version;
one release pull request carries whichever of them have pending changes.

## Node: `@ready.net/co-geoparquet-layers`

Published publicly on [npmjs.com](https://www.npmjs.com/package/@ready.net/co-geoparquet-layers);
no registry configuration or token needed:

```bash
npm install @ready.net/co-geoparquet-layers
```

Peer dependencies are `@loaders.gl/core` (`^5.0.5`), `@loaders.gl/tables` (`^5.0.5`) and
`apache-arrow` (`>=21`), all required. The rest are optional, so install only what you use:

- `@deck.gl/core` and `@deck.gl/layers` (`^10.0.0-alpha.3`), and `@math.gl/geometry`
  (`^5.0.5`, earcut for polygon fills): only the `./layers` entry point (`COGeoParquetLayer`)
  imports them. An app that uses only the [source](./source.md) can leave them out.

`@loaders.gl/tables`' `ParquetSource` reads both the manifest path and the
[plain GeoParquet](./plain-geoparquet.md) path. It is reached through a dynamic `import()`,
so importing the package's main entry does not load it. A source-only install, with no
deck.gl at all:

```bash
npm install @ready.net/co-geoparquet-layers @loaders.gl/core@5.0.5 @loaders.gl/tables@5.0.5 apache-arrow
```

Opening an artifact from the footer its manifest carries (no footer read) uses
`ParquetSource`'s supplied-footer option, which needs loaders.gl 5.0.5 or later.

See [deck.gl layer](./deckgl-layer.md) for what each one is for, and
`peerDependenciesMeta` in `packages/layers/package.json` for the current set.

### Apps on deck.gl 10

No `overrides` entry is needed: the layer draws with deck.gl's own layers and has no
dependency pinned to an older deck.gl. Earlier releases needed one for
`@geoarrow/deck.gl-geoarrow`; an app upgrading can remove it.

deck.gl 10.0.0-alpha.2 pinned `@loaders.gl/core` to exactly `5.0.0-rc.2` and needed a second
override; alpha.3 depends on `^5.0.3`, so upgrade deck.gl rather than adding it.

## Python: `co-geoparquet`

Published publicly on [PyPI](https://pypi.org/project/co-geoparquet/); no index
configuration or token needed. Requires Python 3.12 or later.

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

The writer runs its scans and its level assignment in DuckDB, and installs two DuckDB
extensions the first time a build needs them: `spatial` (every build) and `onager`, a
community extension that builds road strokes (line builds with the default `stroke`
selector). DuckDB downloads each one once into `~/.duckdb/extensions`. On a machine with
no network access, install them ahead of time from a connected one with the same DuckDB
version — `INSTALL spatial; INSTALL onager FROM community;` — and copy that directory
across.

## How the npm package is published

The `publish-npm` job in `.github/workflows/release-please.yml` publishes to npmjs.com
through npm [trusted publishing](https://docs.npmjs.com/trusted-publishers): the package's
settings on npmjs.com trust that workflow file in `ready/co-geoparquet`, and the job
exchanges its GitHub OIDC token for a one-time publish credential. No npm token is stored
in the repository. npm attaches a provenance attestation automatically once the
repository is public.

## How the Python package is published

The `publish-python` job in `.github/workflows/release-please.yml` runs the tests, builds
the wheel and sdist, attaches them to the GitHub Release, and uploads them to pypi.org
through PyPI [trusted publishing](https://docs.pypi.org/trusted-publishers/): the
`co-geoparquet` project on pypi.org trusts that workflow file in `ready/co-geoparquet`,
running in the `pypi` GitHub environment, and `pypa/gh-action-pypi-publish` exchanges the
job's OIDC token for a short-lived upload token. No PyPI token is stored in the repository.
