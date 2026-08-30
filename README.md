# cogp — cloud-optimized GeoParquet

Store each vertex once, fetch only the bytes a viewport needs.

| Package | Language | Role |
|---|---|---|
| `packages/write` | Python | Builds artifacts: ingest, LOD assignment, Parquet + GPQM3 manifest |
| `packages/render` | JavaScript | **Planned.** Will read artifacts: manifest decode, query planning, deck.gl layer |

Only `packages/write` is usable today; `packages/render` is currently just a
`package.json` with no source or tests.

The manifest format is the contract between them. It is specified in
`docs/FORMAT.md` and enforced by the fixtures in `conformance/`, which the
Python suite asserts against today and the JavaScript suite will once
`packages/render` lands.

## Install (write)

    python3.12 -m venv .venv
    .venv/bin/pip install -e "packages/write[dev]"
    .venv/bin/python -m pytest packages/write

Design and provenance: `docs/DESIGN.md`.
