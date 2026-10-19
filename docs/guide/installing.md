# Installing

co-geoparquet ships two packages from one repository:

| Package | Where it is published today | Planned |
|---|---|---|
| `@ready.net/co-geoparquet-layers` (deck.gl layers, manifest decoder, query planner) | npmjs.com | — |
| `co-geoparquet` (Python writer and CLI) | Wheel and sdist attached to each GitHub Release | PyPI |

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

Peer dependencies are `@deck.gl/core`, `@geoarrow/deck.gl-geoarrow`,
`@loaders.gl/geoarrow` and `apache-arrow`, all required; `hyparquet` +
`hyparquet-compressors` and `parquet-wasm` are optional, each reached through a dynamic
`import()` so you install only the read paths you use. See
[deck.gl layer](./deckgl-layer.md) for what each one is for, and
`peerDependenciesMeta` in `packages/layers/package.json` for the current set.

## Python: `co-geoparquet`

`pip` cannot authenticate to a release asset URL on a private repository, so depend on the
git tag instead. Both forms build the package from `packages/write` inside the repo; once
the repository is public, the wheel URL further down works directly.

`pyproject.toml` with pip or any PEP 621 tool:

```toml
[project]
dependencies = [
  "co-geoparquet @ git+https://github.com/ready/co-geoparquet@co-geoparquet-v0.1.3#subdirectory=packages/write",
]
```

`pyproject.toml` with [uv](https://docs.astral.sh/uv/):

```toml
[project]
dependencies = ["co-geoparquet"]

[tool.uv.sources]
co-geoparquet = { git = "https://github.com/ready/co-geoparquet", subdirectory = "packages/write", tag = "co-geoparquet-v0.1.3" }
```

Authentication goes through git, not the URL:

- **Locally:** whatever already lets you `git clone` the repo (SSH agent, `gh auth
  setup-git`, or the macOS keychain helper).
- **CI:** before installing, point git at a token with read access to the repo:

  ```bash
  git config --global url."https://x-access-token:${GH_TOKEN}@github.com/".insteadOf "https://github.com/"
  ```

  In GitHub Actions the workflow's own `GITHUB_TOKEN` works only for the same
  repository; from a different repo use a fine-grained PAT or a GitHub App token scoped to
  `ready/co-geoparquet` with *Contents: read*.

Import name and CLI:

```python
import co_geoparquet
co_geoparquet.__version__
```

```bash
co-geoparquet --help
```

### Once the repository is public

The wheel attached to each release becomes directly installable, no git or token needed:

```toml
dependencies = [
  "co-geoparquet @ https://github.com/ready/co-geoparquet/releases/download/co-geoparquet-v0.1.3/co_geoparquet-0.1.3-py3-none-any.whl",
]
```

## How the npm package is published

The `publish-npm` job in `.github/workflows/release-please.yml` publishes to npmjs.com
through npm [trusted publishing](https://docs.npmjs.com/trusted-publishers): the package's
settings on npmjs.com trust that workflow file in `ready/co-geoparquet`, and the job
exchanges its GitHub OIDC token for a one-time publish credential. No npm token is stored
in the repository. npm attaches a provenance attestation automatically once the
repository is public.

## Publishing to PyPI later

Nothing about names, tags, or release-please changes. A job gets added to
`.github/workflows/release-please.yml`: `pypa/gh-action-pypi-publish` with PyPI trusted
publishing configured for this repo and workflow; no long-lived secret. Register the
`co-geoparquet` project name on PyPI first.
