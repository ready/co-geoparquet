# Conformance fixtures

GPQM3 has two independent implementations: `packages/write` (Python) and
`packages/render` (JavaScript). These files are the shared ground truth that
keeps them from drifting.

- `fixtures/*.gpqm` — real manifests
- `expected/*.json` — the decoded header and per-layer arrays each must produce

Both suites enumerate the directory rather than naming fixtures, and compare
the arrays each fixture's own `header.fields` declares — adding a fixture here
extends both suites with no test change
(`packages/write/tests/test_conformance.py`,
`packages/render/test/conformance.test.ts`).

## Generated fixtures

`generate.py` builds one fixture per artifact kind `cogp` can write, with
`cogp` itself:

| Fixture | What it pins down |
|---|---|
| `points_geoarrow` | `FeaturePipeline`, in-memory, default encoding: the x/y byte-range field set |
| `points_streaming` | the same input through `build/stream.py`: identical arrays, `streaming: true` in the header |
| `points_wkb` | `encoding="wkb"`: `byte_offset_geom`/`byte_length_geom` in place of the x/y pair |
| `polygon_geoarrow` | `VertexPipeline`: `kind: "geometry"` and the dilated field set, including `max_extent` |

Regenerate them with the repo venv:

    .venv/bin/python conformance/generate.py            # all
    .venv/bin/python conformance/generate.py points_wkb # one

Inputs are numpy with fixed seeds and each build runs in a temp directory, so
the companion Parquet never lands in the repo and the decoded values are
reproducible. The compressed `.gpqm` bytes are not: `write_manifest` gzips
through `gzip.open`, which stamps the current mtime into the gzip header, so a
regenerated fixture always shows as modified in git even when nothing about its
contents changed. Review `expected/*.json` diffs, not the fixture bytes.

## The legacy fixture

`small_points.gpqm` is kept as it is and `generate.py` never touches it. It was
generated from the frozen `gpq` reference implementation in a separate, private
research repo (`geoparquet-tiling`), so it encodes verified behaviour rather
than either new implementation's opinion of it. Regenerating it requires that
research repo and its `scripts_conformance/generate.py`, which are not part of
this public repository. Its header carries pre-`cogp` keys (`layout`,
`cell_order`, and no `version`/`encoding`/`kind`) and it is still valid GPQM3 —
which is exactly what makes it worth keeping: it is the only fixture proving
both readers still accept an artifact no current producer writes.

Do not edit any of these files by hand.
