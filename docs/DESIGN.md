# Design: `co-geoparquet` — a standalone polyglot repo for cloud-optimized GeoParquet

Date: 2026-08-30
Status: approved, not yet implemented
Location: `~/co-geoparquet` (new repo, outside `~/src/geoparquet-tiling`)
Supersedes: the earlier `gpq.pipeline` additive-layer design, and the `co-geoparquet/`-as-subdirectory
revision of it.

## 1. Problem

`gpq/` is 17 modules / 1,757 lines with 17 test files covering it. It works, and every number
in `docs/RESULTS.md` rests on it. Four things are wrong with it as a *product*:

1. **It does not install.** `gpq/prepare.py:20` imports `geoarrow.pyarrow`, absent from
   `pyproject.toml`. A clean `pip install gpq` fails at import.
2. **No orchestration.** Every module is a free function taking
   `(input, out_parquet, out_manifest, ...knobs)`. Composing them is the caller's problem, so
   all 25 files in `scripts/` re-derive the same paths and re-wire the same call sequence.
3. **Dead weight from settled questions.** Layout B was measured, lost, and is still carried
   through the entire parameter surface (§5).
4. **The format has two implementations and no contract.** `gpq/manifest.py` and
   `viewer/gpq.js` each decode GPQM3 independently. Nothing enforces that they agree (§7).

Flat module names also hide structure: `lod` / `flod` / `vchunk` are three level-assignment
strategies whose names give no hint they are related.

## 2. Strategy: a new standalone repo

`co-geoparquet` is a **new git repository at `~/co-geoparquet`**, not a subdirectory of this one. It is seeded by
porting `gpq/`, and it contains two published packages plus the format contract that binds them.

`~/src/geoparquet-tiling` keeps `gpq/`, `scripts/`, `viewer/`, `data/` and `docs/` exactly as
they are. It becomes the **reference and research repo**; `~/co-geoparquet` becomes the **product**.

This resolves "clean it up" against "do not break the measurements":

- **`gpq/` is the reference oracle.** Its 17 test files keep passing, unmodified.
- **`scripts/` keeps importing `gpq`.** Every number in `docs/RESULTS.md` stays reproducible.
- **`co-geoparquet` is free to restructure**, because nothing depends on it yet.
- **The port is provable.** `gpq`'s tests carry over with imports repointed; if they pass
  otherwise unchanged, behaviour was preserved.

`gpq/` is deleted only if and when `co-geoparquet` fully replaces it. Not in scope here.

## 3. Constraints

| # | Constraint | Consequence |
|---|---|---|
| C1 | `gpq/` is frozen | Reference oracle; keeps `bench.py` + `traces.py` for `scripts/` |
| C2 | `scripts/` is untouched | Frozen research harness; keeps importing `gpq` |
| C3 | Python is **write-side only** | No Python read/query API; reading belongs to `render` (§7) |
| C4 | Two pipelines, named by **row grain** | `Feature*` and `Vertex*`, not "point vs geometry" |
| C5 | One dependency stack: **duckdb + geoarrow** | shapely is never a runtime import |
| C6 | **Layout A only** | Layout removed from the parameter surface and the manifest |
| C7 | **`co-geoparquet` imports nothing from `gpq`** | It must stand alone as its own repo |
| C8 | Cross-repo checks live in `geoparquet-tiling` | So `~/co-geoparquet` never depends on the old repo |

C7 and C8 are what make `~/co-geoparquet` a real repo rather than a directory that pretends to be one.

## 4. Repository layout

```
~/co-geoparquet/                          new git repo
  README.md   LICENSE   .gitignore
  docs/
    FORMAT.md                    the contract: GPQM3 + Parquet layout  (§7)
    DESIGN.md                    this document, copied in at creation
  packages/
    write/                       Python — builds artifacts
      pyproject.toml
      src/co_geoparquet/
        __init__.py
        core/       hilbert  quantize  ranges  simplify     pure math, no I/O
        lod/        density (was lod)  feature (was flod)  vertex (was vchunk)
        manifest/   format.py (GPQM3)  paged.py (GPQM2)
        io/         ingest.py  prepare.py  writer.py
        build/      feature.py (was build)  vertex.py (was gbuild)  stream.py
        pipeline.py                                        module, not a package
        cli.py      Phase 5                                module, not a package
      tests/
    render/                      Node — reads, plans, draws
      package.json
      src/
        manifest.js              was viewer/gpq.js — GPQM3 reader + planView
        layer.js                 was viewer/co-geoparquet-layer.js — deck.gl layer
      test/
  conformance/                   golden fixtures + expected outputs, used by BOTH  (§7)
    fixtures/*.gpqm
    expected/*.json
```

Packages are named by **role, not language** (`write` / `render`), so a future third
implementation fits without renaming. Importable Python name stays `co-geoparquet`; the npm package is
`@ready/co-geoparquet-layers`.

Noted asymmetry: `render` also owns *reading and query planning*, not only drawing. That is
precisely why §7 exists.

### Left behind in `~/src/geoparquet-tiling`

`gpq/` (frozen), `scripts/` (frozen), `data/`, `docs/RESULTS.md`, `docs/CONCEPTS.md`, and
`viewer/` — which keeps the HTML demos, `hilbert-overlay.js`, `manifest-inspector.js`,
`deckgl-shim.js` and `crosscheck.mjs`, and becomes a consumer of `@ready/co-geoparquet-layers`.

## 5. Layout A only

`docs/RESULTS.md` §7: *"Build layout A."*

| | A (pyramid-major) | B (cell-major) |
|---|---|---|
| Sort key | `(lod_level, hilbert)` | `(hilbert_cell, lod_level, hilbert)` |
| Parquet | 223.7 MB | 250.4 MB |
| Manifest | **19,949 B** | 124,328 B |
| Row groups | 1,026 | 6,277 |
| statewide trace | **2.22 MB / 51 reqs** | 29.19 MB / 388 reqs |

A wins every trace on both bytes and requests. `gpq/stream.py:54` already refuses anything else
(`raise ValueError("streaming build implements layout A only")`).

Those four rows are a **`geoparquet-tiling`-era measurement** of a 10M-point California
artifact under manifest 0.1, kept because they are the evidence for the layout decision
and layout B no longer exists to re-measure. They are not current artifact numbers: the
equivalent statewide first paint on today's rebuilt `ca-fabric` is 1.16 MB in 13 requests
(51 row groups, 4.51 MB, at the 500,000-row budget this trace used), and its manifest is
10.9 KB. See `docs/MEASUREMENTS.md` §3 and §6.

`co-geoparquet` drops entirely: the `layout` parameter, `_row_group_plan_b`, `_auto_cell_order`, and the
`cell_order` knob. B survives in frozen `gpq/` as the evidence for the verdict.

### Manifest header

Verified: **nothing reads `header["layout"]`.** `viewer/gpq.js:146` parses the header and uses
only `header.fields`; `scripts/dump_manifest.py:34` iterates `header.items()` generically;
`gpq/bench.py` and the tests never touch it. `viewer/gpq.js:107` states the intent: *"The
manifest header declares which per-row-group arrays it carries, so a new field does not need a
new magic number."*

```
removed:  "layout": "A"        "cell_order": 7
added:    "version": "0.1"
```

**`MAGIC` stays `GPQM3`.** Two versions are in play and only one changes:

- *Format version* — the magic (`GPQM1` legacy, `GPQM2` paged, `GPQM3` current). Bumping means
  readers need new parsing code. The binary layout is unchanged here (same varints, same fields
  list; only JSON header keys differ), so it does not bump.
- *Producer version* — the new `"version": "0.1"`, recording which writer produced the artifact
  and with which header key set. It has since moved on: every artifact any current writer
  produces declares `"version": "0.2"`, which is the same GPQM3 binary layout with a
  different field set and header keys — exactly the kind of change this bullet exists to
  absorb without touching the magic. `docs/FORMAT.md` specifies both.

Bumping the magic would break `viewer/gpq.js` for no gain.

## 6. Dependencies

Measured across `gpq/`:

```
runtime:   numpy   pyarrow   duckdb   geoarrow.pyarrow
shapely:   none
```

The only `shapely` mention in `gpq/` is in the `gpq/prepare.py` docstring, recording the
benchmark that rejected it (`docs/RESULTS.md` §24):

```
geoarrow-pyarrow            0.08 s     2.36x
shapely, batched            0.19 s     baseline
duck_geoarrow ST_AsGeoArrow 0.28 s     0.67x
```

C5 is therefore already the codebase's own choice. shapely survives only in
`tests/test_prepare.py`, as an *independent oracle* cross-checking the GeoArrow decode, and in
the frozen `scripts/`.

```toml
# ~/co-geoparquet/packages/write/pyproject.toml
dependencies = ["numpy>=2.3", "pyarrow>=23", "duckdb>=1.1", "geoarrow-pyarrow>=0.2"]

[project.optional-dependencies]
dev = ["pytest>=9", "shapely>=2.1"]     # test oracle only, never a runtime import
```

`geoarrow-pyarrow` is the install-breaking omission and the important half.

`~/src/geoparquet-tiling/pyproject.toml` gets the same runtime fix so `gpq` keeps installing,
plus `.gitignore` gaining `*.egg-info/` and `.pytest_cache/`.

### Areas without shapely

`flod.levels_by_area(areas, ...)` takes areas as input; the frozen scripts compute them with
`shapely.area`. In `co-geoparquet` that source is DuckDB, verified against the installed duckdb 1.5.5:

```
ST_Area(ST_GeomFromWKB(...))  ->  4.0     spatial extension loads cleanly
```

The whole write path is then duckdb + geoarrow + numpy + pyarrow.

## 7. The format contract

The most important consequence of going polyglot.

GPQM3 has **two independent implementations**: `gpq/manifest.py` (Python, `read_manifest` /
`decode_varints`) and `viewer/gpq.js` (JavaScript, `readManifest`). Each decodes the same
delta + zigzag + varint arrays. Today the only thing checking they agree is
`viewer/crosscheck.mjs`, which *prints* layer counts and plan results for a human to compare
against the Python output. Nothing fails if they diverge.

Once `write` and `render` ship as separate packages on different release cycles, that is a
silent-corruption risk rather than an inconvenience.

Two mitigations, both in scope:

1. **`docs/FORMAT.md`** — the normative description of GPQM3 and the Parquet layout: magic,
   header keys, the `fields` mechanism, varint encoding, per-layer array order, dtypes, and
   the `hilbert_start` sentinel rule. Prose, not code, so neither implementation is definitive.
2. **`conformance/`** — golden `.gpqm` fixtures plus `expected/*.json` giving decoded layer
   arrays and `planView` outputs for a fixed set of viewports. Both `packages/write/tests/`
   and `packages/layers/test/` assert against the same files. This is `crosscheck.mjs`
   promoted from print-and-eyeball to an actual cross-language test.

Fixtures are generated once from frozen `gpq/` output, so they encode today's verified
behaviour rather than the new code's opinion of it.

## 8. The narrow dedupe

**Accepted.**

The "scan Parquet metadata to manifest `Layer`s" block appears in `build.py:136`,
`gbuild.py:150`, and `stream.py:130`. It splits in two:

- **Genuinely different** — how each enumerates its row groups. `build` walks `per_layer[L]`;
  `gbuild` walks `idxs` into `plan` and also accumulates `mx`; `stream` unpacks a precomputed
  `groups` tuple. **These are not unified.** A shared abstraction would be worse than the
  duplication.
- **Identical** — the column-metadata extraction and the dtype-wrapped `Layer` construction.

Only the second is extracted, into `io/writer.py`, along with `NULL_LEVEL` (defined twice
today: `build.py:24`, `stream.py:29`), `_GEOM_ENCODING` (twice), and the zstd write options
(five inconsistent sites).

The reason is correctness, not style: that dtype table is a **serialization contract** with
`manifest/format.py`'s `_FIELDS` — `byte_length_*` must be `int32`, the rest `int64`. Written
in three places, one wrong dtype yields a corrupt `.gpqm` that fails only at read time.

Honest caveat: the three copies are **consistent today** — all three compute the sentinel
identically. This is preventive, not corrective.

### Shape

```python
# packages/write/src/co_geoparquet/io/writer.py
NULL_LEVEL     = 255
GEOM_ENCODING  = {"x": "DELTA_BINARY_PACKED", "y": "DELTA_BINARY_PACKED"}
WRITE_OPTS     = dict(compression="zstd", use_dictionary=False,
                      data_page_version="2.0", column_encoding=GEOM_ENCODING)

def column_spans(md, rg_index, xi, yi):
    """(offset_x, length_x, offset_y, length_y) for one row group."""

def make_layer(hilbert_starts, row_starts, spans, row_counts, max_extent=None):
    """Assemble a Layer with the dtypes manifest.format._FIELDS requires."""
```

All three callers keep their own enumeration loop and end with one `make_layer(...)` call.
Net effect is roughly -50 lines and a single home for the dtype contract.

## 9. Python API

Sketch. Every parameter already exists on the primitive it feeds.

```python
@dataclass(frozen=True)
class BuildConfig:
    out_parquet: Path
    out_manifest: Path
    row_group_size: int = 10_000
    threads: int = 10
    memory_limit: str = "24GB"

@dataclass(frozen=True)
class FeatureConfig(BuildConfig):
    """One row per feature. LOD selects which features appear."""
    targets: tuple[int, ...] | None = None   # None -> lod.density.derive_targets(n)
    alpha: float = 0.6
    streaming: bool = False                  # False -> build.feature, True -> build.stream
    batch_rows: int = 200_000
    spill_dir: Path | None = None

@dataclass(frozen=True)
class VertexConfig(BuildConfig):
    """One row per (feature, part, vertex level). LOD also decimates vertices."""
    tolerances: tuple[float, ...] = (64.0, 16.0, 4.0, 1.0)
    n_feature_levels: int = 4
    target_bytes: int = 262_144
    min_vertices: int = 100
    oversize_span: int = 2**31 // 64
    selector: str = "area"                   # "area" | "class"
    class_order: tuple[str, ...] = ROAD_ORDER
```

No `layout` and no `cell_order` anywhere (C6).

```python
class FeaturePipeline:
    def __init__(self, config: FeatureConfig) -> None
    def ingest(self, src, *, types=None, dedup=True) -> Path
    def build(self, ingested: Path) -> BuildResult
    def run(self, src) -> BuildResult

class VertexPipeline:
    def __init__(self, config: VertexConfig) -> None
    def levels(self, src: Path) -> np.ndarray      # ST_Area or class column
    def build(self, src: Path) -> BuildResult
    def run(self, src) -> BuildResult

@dataclass(frozen=True)
class BuildResult:
    parquet: Path
    manifest: Path
    rows: int
    features: int | None
    levels: int
    parquet_bytes: int
    manifest_bytes: int
    seconds: float
    stages: dict[str, float]
```

`streaming` and `selector` are flags, not subclasses: each selects between two primitives with
near-identical signatures, so a class split would give four classes differing by one call.

### Dedup asymmetry to smooth

`ingest()` hardcodes `SELECT DISTINCT *` with no way to disable it; `ingest_parquet()` exposes
`dedup=False` and defaults it off, because the fabric CSV genuinely contains duplicate rows
while Overture Parquet usually does not. `FeaturePipeline.ingest` exposes `dedup` uniformly for
both source kinds, defaulting to `True` to preserve today's CSV behaviour. Both paths keep
reporting `raw_rows` and `distinct_rows` in `BuildResult.stages`.

`ROAD_ORDER` (16 entries) and the tolerance ladder are currently copy-pasted verbatim between
`scripts/build_ca_geometry.py` and `scripts/build_geometry_real.py`. In `co-geoparquet` they are defined
once as `VertexConfig` defaults. The frozen scripts keep their copies (C2).

### Layers

| Layer | What it is |
|---|---|
| `manifest/` | The **sidecar file format**. A binary directory: "layer L, row group *i* covers hilbert `[a,b)`, at byte offset X length Y." Encodes, decodes, answers lookups. Reads no Parquet, builds nothing. |
| `build/` | The **algorithms that write an artifact**. Assign levels, sort, plan row groups, write Parquet, construct manifest objects. Many knobs, no path conventions, returns a dict. |
| `pipeline.py` | The **class layer**. Config dataclasses plus two classes sequencing ingest to build to a typed result. Zero algorithms. What the CLI binds to. |

`pipeline.py` exists because `build()` takes eight knobs, assumes `ingest()` already ran,
assumes a file-naming convention, and returns an untyped dict. A CLI written against that would
have to invent this layer anyway.

### Renames

| `gpq/` | `co-geoparquet/` | Why |
|---|---|---|
| `lod.py` | `lod/density.py` | Quadtree density quota |
| `flod.py` | `lod/feature.py` | Feature selection by area / class |
| `vchunk.py` | `lod/vertex.py` | Vertex chunking across levels |
| `build.py` | `build/feature.py` | One row per feature |
| `gbuild.py` | `build/vertex.py` | One row per (feature, part, vertex level) |
| `manifest.py` | `manifest/format.py` | |

## 10. Phasing

| Phase | Where | Work | Verification |
|---|---|---|---|
| **0** | geoparquet-tiling | `pyproject.toml` deps; `.gitignore` gains `*.egg-info/`, `.pytest_cache/` | Clean-venv `pip install -e .`, then import every `gpq` module |
| **1** | `~/co-geoparquet` | `git init`; repo skeleton, `pyproject.toml` + `package.json`, `docs/FORMAT.md` | `pip install -e packages/write` and `npm install` both succeed on an empty tree |
| **2** | `~/co-geoparquet` | Port `gpq/` to `packages/write`; drop layout B; add `version: 0.1`; the §8 dedupe | The 17 test files, imports repointed and layout parametrisation removed, pass |
| **3** | `~/co-geoparquet` | `conformance/` fixtures generated from frozen `gpq/`; both suites assert on them | Python and JS produce identical decoded arrays and `planView` results |
| **4** | `~/co-geoparquet` | `pipeline.py` + tests | New tests pass |
| **5** | geoparquet-tiling | Differential check against frozen `gpq/` and `scripts/` | `FeaturePipeline` output byte-matches `scripts/run_pipeline.py`'s layout-A artifact; `VertexPipeline` matches `scripts/build_geometry_real.py`'s |
| **6** | `~/co-geoparquet` | `packages/layers` — port `gpq.js` and `co-geoparquet-layer.js` | `viewer/` runs against `@ready/co-geoparquet-layers` with no behaviour change |
| **7** | `~/co-geoparquet` | `cli.py` | CLI produces artifacts identical to the Python API |

Phase 5 is load-bearing, and per C8 it runs **in `geoparquet-tiling`**, not in `~/co-geoparquet`: that
repo installs `co-geoparquet` via `pip install -e ~/co-geoparquet/packages/write` alongside its own frozen `gpq`,
and a comparison script imports both. `~/co-geoparquet` therefore never references the old repo, while
the old repo keeps the ability to prove the port. `scripts/rebuild_artifacts.py` already
performs exactly this byte-comparison discipline and is the model.

### Two expected, intentional differences

Both are manifest-header-only; neither changes Parquet bytes:

1. The header loses `layout` and `cell_order`, gains `version`. Compare Parquet payloads
   byte-for-byte and manifest *layer arrays* value-for-value, not manifest file bytes.
2. `tests/test_build.py` is parametrised over layout A/B and `tests/test_stream.py:132` asserts
   `layout="B"` raises. Both lose meaning under C6, so the port drops the parametrisation and
   that one test. The originals stay in `geoparquet-tiling`, untouched, against frozen `gpq/`.

## 11. Non-goals

- No Python read/query API. `bench.py` and `traces.py` stay in `gpq/` and are not ported (C3);
  reading and planning are `render`'s job.
- No bundled HTTP server; `scripts/serve.py` remains how the viewer is served.
- No fetch/Overture layer. The three `scripts/fetch_*.py` are near-identical and would collapse
  to roughly one function, but they are Overture-specific. Promote to `io/overture.py` only if
  the CLI later wants it.
- No deletion of `gpq/` (§2).
- No reduction of numpy usage. The density is deliberate and measured: `prepare.py`'s docstring
  records a per-feature loop costing 16.5 us/feature; `quantize.py` is 25 `np.` calls in 25
  lines because it is pure array math. De-vectorising would make it slower.
- `viewer/`'s HTML demos, `hilbert-overlay.js`, `manifest-inspector.js` and `deckgl-shim.js`
  stay in `geoparquet-tiling` as a demo app consuming `@ready/co-geoparquet-layers`.
- No npm or PyPI publication in this scope; both packages stay local installs.

## 12. Risks

| Risk | Mitigation |
|---|---|
| `ST_Area` disagrees with `shapely.area`, shifting level assignment | Phase 5's comparison catches it; fallback is to accept precomputed areas |
| DuckDB `spatial` extension unavailable in a target environment | Load lazily in `io/`, fail with a message naming the extension |
| Port silently changes behaviour | Phase 2 test port, Phase 3 conformance, Phase 5 byte comparison — three independent checks |
| `write` and `render` drift once on separate release cycles | §7: `FORMAT.md` as the normative contract, `conformance/` asserted by both suites |
| Splitting the repo loses `gpq`'s history for ported files | `gpq/` is never deleted; `~/co-geoparquet` starts fresh by intent, and this spec records the provenance |
| Two repos to keep in step during the port | Only Phase 5 spans both, and it depends on `co-geoparquet` solely through a normal editable install |
| The class layer accretes algorithms | Any diff adding an algorithm to `pipeline.py` is rejected; algorithms live in `build/` and `lod/` |

## 13. Open questions

None. Every decision is recorded above.
