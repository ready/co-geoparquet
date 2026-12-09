# Installing

co-geoparquet ships two packages from one repository:

| Package | Where it is published |
|---|---|
| `@ready.net/co-geoparquet-layers` (deck.gl layers, manifest decoder, query planner) | npmjs.com |
| `co-geoparquet` (Python writer and CLI) | pypi.org, plus the wheel and sdist attached to each GitHub Release |

Releases are cut by [release-please](https://github.com/googleapis/release-please) from
conventional commits on `master` (deck.gl 10, Python) and on `deckgl-9` (deck.gl 9). Tags are `co-geoparquet-layers-vX.Y.Z` and
`co-geoparquet-vX.Y.Z`, and each package has its own `CHANGELOG.md` and its own version;
one release pull request carries whichever of them have pending changes.

## Node: `@ready.net/co-geoparquet-layers`

Published publicly on [npmjs.com](https://www.npmjs.com/package/@ready.net/co-geoparquet-layers);
no registry configuration or token needed.

Two release lines share the package name:

| deck.gl | Versions | Branch | Install |
|---|---|---|---|
| 9 | `1.x` | `deckgl-9` | `npm install @ready.net/co-geoparquet-layers` |
| 10 (beta) | `2.x` betas | `master` | `npm install @ready.net/co-geoparquet-layers@next` |

The rest of this page describes the deck.gl 10 line (`@next`).

```bash
npm install @ready.net/co-geoparquet-layers@next
```

Peer dependencies are `@loaders.gl/core` (`^5.0.5`), `@loaders.gl/tables` (`^5.0.5`) and
`apache-arrow` (`>=21`), all required. The rest are optional, so install only what you use:

- `@deck.gl/core` (`^10.0.0-alpha.3`) and `@geoarrow/deck.gl-geoarrow` (`^0.4.2`): only the
  `./layers` entry point (`COGeoParquetLayer`) imports them. An app that uses only the
  [source](./source.md) can leave both out.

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

### Apps on deck.gl 10: one `override`

`@geoarrow/deck.gl-geoarrow` 0.4.2 declares peers on deck.gl `^9`, so npm refuses (or
duplicates) it next to deck.gl 10. Until it publishes a release for deck.gl 10, your app's
`package.json` needs the same `overrides` entry this package uses for its own checkout:

```json
{
  "overrides": {
    "@geoarrow/deck.gl-geoarrow": {
      "@deck.gl/core": "$@deck.gl/core",
      "@deck.gl/layers": "$@deck.gl/layers",
      "@deck.gl/geo-layers": "$@deck.gl/geo-layers",
      "@deck.gl/aggregation-layers": "$@deck.gl/aggregation-layers"
    }
  }
}
```

The `$name` form points each of those at the version your app itself depends on, so they
must be direct dependencies of the app. Without it npm stops with an `ERESOLVE` error.

deck.gl 10.0.0-alpha.2 pinned `@loaders.gl/core` to exactly `5.0.0-rc.2` and needed a second
override; alpha.3 depends on `^5.0.3`, so upgrade deck.gl rather than adding it.

A source-only app, with no deck.gl in its tree, needs no override.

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
