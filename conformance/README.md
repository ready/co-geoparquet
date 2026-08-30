# Conformance fixtures

GPQM3 has two independent implementations: `packages/write` (Python) and
`packages/render` (JavaScript). These files are the shared ground truth that
keeps them from drifting.

- `fixtures/*.gpqm` — real manifests
- `expected/*.json` — the decoded header and per-layer arrays each must produce

Generated from the frozen `gpq` reference implementation in the
`geoparquet-tiling` repo, so they encode verified behaviour rather than either
new implementation's opinion of it. Regenerate with
`scripts_conformance/generate.py` there.

Both suites assert against these files. Do not edit by hand.
