# Release smoke tests

Checks that the **published** packages install and work. Everything under `packages/` tests
the source; nothing there can see the parts of a package that only exist once it is packed
and uploaded — `files`, `exports`, the compiled `dist/`, `[project.scripts]`, the dependency
metadata, the version stamp. Those are what a consumer meets first, and they are what breaks
a release that passed CI.

Both runners install into a throwaway project outside this checkout and reach the package
only the way a consumer does. If resolution ever lands back in the working tree, the suites
fail rather than pass — a smoke test that quietly tests local source is worse than none.

| | `smoke/run-npm.sh` | `smoke/run-python.sh` |
|---|---|---|
| installs | `@ready/co-geoparquet-layers` from GitHub Packages | the release's wheel, or the `git+…@TAG` install documented in [installing](../docs/guide/installing.md) |
| into | a scratch npm project, with the peers a consumer would have | a scratch venv, **without** the `[dev]` extra |
| runtime checks | `npm/smoke.test.mjs` | `python/test_published.py` |
| type checks | `npm/consumer.ts`, compiled with `moduleResolution: bundler` | — |

## Running them

```sh
smoke/run-npm.sh                       # whatever the registry calls latest
smoke/run-npm.sh 0.1.1                 # a version, asserted to be the one that installs
smoke/run-npm.sh dist/pkg.tgz          # a local `npm pack`, before publishing

smoke/run-python.sh                    # the newest co-geoparquet-v* release's wheel
smoke/run-python.sh git v0.1.2         # the documented git install at that tag
smoke/run-python.sh dist/x.whl 0.1.2   # a local wheel, before publishing
```

Registry installs need `NODE_AUTH_TOKEN` with `read:packages`; release assets need `gh` to be
logged in. `SMOKE_KEEP=1` leaves the scratch project behind to poke at.

## What they assert

Both: the package resolves from the install and not from this repo; the version that
installed is the version the release cut, and the package's own version constant agrees with
its metadata (release-please stamps them separately, and they drift when a release is cut by
hand).

The npm side imports every runtime export subpath and checks the public API is present, then
decodes every `conformance/fixtures/*.gpqm` with the *published* decoder and compares against
`conformance/expected/`. `./layers` is type-checked rather than imported: its required peer
`@geoarrow/deck.gl-geoarrow` ships extensionless specifiers that Node's ESM resolver rejects,
so consumers reach it through a bundler, and `consumer.ts` + `tsc` is the bundler-shaped
check. That file is also the only thing that exercises the shipped `.d.ts` files.

The Python side builds artifacts through both pipelines (points and polygons) and both
encodings, runs the `co-geoparquet` console script the wheel installed, and reads the
manifests back by parsing the format directly rather than calling the package's own reader —
which keeps the test working across versions where that internal API moves, and checks
something a round-trip cannot: that what shipped is readable without our code.

## When they run

- **Every publish** — `verify-npm` / `verify-python` in `.github/workflows/release-please.yml`,
  gated on the publish jobs. A failure means the release is out and broken; fix forward and
  cut a patch.
- **Weekly and on demand** — `.github/workflows/release-smoke.yml`. Peers install unpinned, so
  this is what catches an upstream release breaking a fresh install while everything here
  stays green.
