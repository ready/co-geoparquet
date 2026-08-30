# Conformance fixtures

GPQM3 has two independent implementations: `packages/write` (Python) and
`packages/render` (JavaScript). These files are the shared ground truth that
keeps them from drifting.

- `fixtures/*.gpqm` — real manifests
- `expected/*.json` — the decoded header and per-layer arrays each must produce

Generated from the frozen `gpq` reference implementation in a separate,
private research repo (`geoparquet-tiling`), so they encode verified
behaviour rather than either new implementation's opinion of it.
Regenerating them requires that research repo and its
`scripts_conformance/generate.py`, which are not part of this public
repository.

The Python suite (`packages/write`) asserts against these files today. The
JavaScript suite will do the same once `packages/render` lands. Do not edit
by hand.
