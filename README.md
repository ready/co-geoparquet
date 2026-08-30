# cogp — cloud-optimized GeoParquet

Store each vertex once, fetch only the bytes a viewport needs.

| Package | Language | Role |
|---|---|---|
| `packages/write` | Python | Builds artifacts: ingest, LOD assignment, Parquet + GPQM3 manifest |
| `packages/render` | JavaScript | Reads artifacts: manifest decode, query planning, deck.gl layer |

The manifest format is the contract between them. It is specified in
`docs/FORMAT.md` and enforced by the fixtures in `conformance/`, which both
test suites assert against.

## Install (write)

    python3.12 -m venv .venv
    .venv/bin/pip install -e "packages/write[dev]"
    .venv/bin/python -m pytest packages/write

Design and provenance: `docs/DESIGN.md`.
