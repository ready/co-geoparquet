# The BLG-tree, and how co-geoparquet uses it

`co-geoparquet build --vertex-err` stores, next to every line or polygon, one byte per vertex saying how
much that vertex matters. A reader can then draw any feature at any tolerance with a flat
filter — no re-simplification, no second copy of the geometry. The structure behind that byte is
the **BLG-tree** (Binary Line Generalization tree, van Oosterom 1990): Douglas–Peucker turned
into something you store instead of something you run.

This page explains the structure on a ten-vertex line, then the exact encoding co-geoparquet writes and
the exact rule the reader applies. The numbers in the figures were produced by
`co_geoparquet.core.simplify.vertex_errors` on the coordinates shown, not drawn by hand.

## 1. Douglas–Peucker as a stored structure

Douglas–Peucker simplifies a line by chording its endpoints, keeping the vertex farthest from
the chord, and recursing on both halves until every remaining deviation is below a tolerance.
Run it at a different tolerance and you run it again from scratch.

The BLG-tree records *why* each vertex was picked:

1. Chord v0 to the last vertex. The vertex farthest from the chord (perpendicular distance *d*)
   becomes the root; *d* is its **error** — the deviation introduced by omitting it.
2. Recurse on the two halves; each sub-root becomes a child. Every vertex appears in the tree
   exactly once, with its own error. Endpoints get +∞: they are never dropped.
3. **Cap each vertex's error at its parent's.** This makes the set `{v : err[v] ≥ t}`
   ancestor-closed — if a vertex survives, so does every vertex above it in the tree.

![Ten-vertex line with BLG errors](img/blg-line.svg)

*The example line. Colour is the error tier: orange ≥ 40 survives every tolerance in this
document, teal 30–40 appears at the middle one, grey < 30 only at full detail. Units are the
drawing's pixels.*

![The BLG tree of the example line](img/blg-tree.svg)

*v8 is farthest from the v0–v9 chord, so it is the root. v5 measures 49.4 against the v0–v8
chord and is capped at its parent's 49.4; v3 and v4 tie at 35.0 for the same reason.*

**Querying.** "Simplify at tolerance *t*" is the filter `err ≥ t`, applied in drawing order.
Because the errors are ancestor-monotone, that set is exactly the Douglas–Peucker result at *t*,
with deviation bounded by *t*, and no traversal is needed — the tree is never stored, only the
error per vertex.

![The same line at three tolerances](img/blg-levels.svg)

*Left to right: `err ≥ 40` (4 vertices), `err ≥ 30` (8), everything (10). The dashed line is
the full geometry; a coarser line never strays from it by more than the tolerance.*

**What it does not do.** Each ring or part is simplified alone: two neighbouring polygons that
share an edge can simplify it differently, lines can cross after simplification, a ring can
collapse below three distinct vertices. The topological cousins (tGAP and friends) fix that at a
much higher build cost. For buildings and roads at low zoom the cheap version is what you want,
provided the reader guarantees rings stay closed — see §3.

## 2. Two ways to put it on disk

**A parallel error column.** Vertices stay in drawing order, so the geometry column is untouched
GeoArrow; a `list<uint8>` beside it carries one error per vertex. Arrow stores a list as an
offsets buffer plus a flat values buffer, and because both lists have one entry per vertex of the
same feature, the two offsets buffers are identical and the values line up index for index.
The reader downloads the whole feature and masks vertices below its tolerance while building the
Arrow batch: the saving is triangles and decode work, **not bytes on the wire**.

![vertex_err column](img/blg-err-column.svg)

**Importance-ordered storage.** Write the vertices sorted by error, largest first, each with its
original position. The coarse line is now a *prefix*: the first four slots are the `≥ 40` line,
the first eight the `≥ 30` line. A reader fetches only the prefix it needs and sorts by `pos`.
Bytes now scale with detail — but the vertex list is no longer in drawing order, so the column is
no longer GeoArrow and no other tool can draw it. co-geoparquet does not do this: keeping the
geometry drawable by any GeoParquet reader is worth more than the bytes.

![Importance-ordered storage](img/blg-importance-order.svg)

**Inside GeoArrow itself?** GeoArrow coordinates are `struct<x, y, [z], [m]>`, so the error could
travel as the `m` ("measure") dimension — `geoarrow.linestring().with_dimensions("XYM")` — and
round-trip as `LINESTRING M (…)`. It costs 8 bytes per vertex instead of 1 (coordinates are
float64), needs a finite sentinel for ∞, and `@geoarrow/deck.gl-geoarrow` would hand the third
field to deck.gl as elevation unless the reader strips it. co-geoparquet uses the parallel column.

| at tolerance 40 | err column | importance order |
|---|---|---|
| bytes fetched for the example line | 160 B (all 10 vertices) + 10 B err | 64 B (prefix of 4) + 8 B pos/err |
| geometry stays valid GeoArrow / GeoParquet | yes | no — vertex order is the encoding |
| reader work per feature | mask `err ≥ t` | range-read a prefix, sort by `pos` |
| what the manifest needs | one chunk length | per-feature prefix offsets per level |

## 3. What co-geoparquet writes and reads

**Writer** (`co-geoparquet build --vertex-err`, `GeometryConfig.vertex_err=True`; lines and polygons; off by
default, and strictly additive: turning it on appends a column and leaves every geometry
byte unchanged):

- `co_geoparquet.core.simplify.vertex_errors(xs, ys)` per ring or part, on **quantised grid
  coordinates** (`core.quantize.lonlat_to_xy`, the order-31 grid, ≈18.7 mm per unit), so one
  tolerance means the same thing everywhere on Earth. `vertex_errors_ranges` runs it over every
  ring of every feature; measured at ≈950,000 vertices/s, bit-identical to the reference.
- Quantised to one byte by `quantize_errors`:

      q(err) = 255                                    if err = +∞  (never drop)
             = clamp(round(8 · log2(1 + err_grid)), 0, 254)   otherwise

  Eight steps per octave (≈9 % tolerance resolution), 0 = collinear, 254 ≈ the whole world.
- Written as `vertex_err: list<uint8>`, one value per leaf vertex in the geometry's own order
  (parts → rings → vertices), **immediately before** the `geometry` column so the two chunks are
  one contiguous byte range. Cost measured on LA buildings: 1.17 B/vertex compressed; dense
  polygon builds take ≈3–4× longer with the flag on.
- Manifest: the layer arrays gain `byte_length_verr` (the chunk's length; its offset is
  `byte_offset_geom − byte_length_verr`), and the header gains
  `vertex_err: {"encoding": "log2x8", "units": "grid"}`. `num_values` already equals the vertex
  count. Full wire contract in [FORMAT.md](https://github.com/ready/co-geoparquet/blob/master/docs/FORMAT.md).

**Reader** (`@ready.net/co-geoparquet-layers`, `COGeoParquetLayer` prop `simplify: number | false`, default `1`):

- Whether the column exists is decided by the manifest header alone. When present it is fetched
  inside the row group's widened range `[byte_offset_geom − byte_length_verr,
  byte_offset_geom + byte_length_geom)` — still footer-free, same number of requests,
  ≈+1.2 B/vertex on the wire.
- Tolerance from zoom: `t_grid = px · 2³¹ / (256 · 2^zoom)`, `qMin = round(8 · log2(1 + t_grid))`
  (`qMinForZoom`). `simplifyBatch(batch, qMin, lists)` keeps vertices with `q ≥ qMin` and
  rebuilds every offsets level.
- **Thin vertices, never features.** The LOD ladder decides *which* features a zoom shows;
  `vertex_err` decides *how many vertices* each keeps. A ring whose surviving set would fall
  below four vertices keeps its three most important vertices plus closure instead (a line keeps
  its endpoints, which are 255 on an ordinary build), so rings stay closed and nothing disappears. The floor
  preserves monotonicity: thinning at `q` and then at `q′ ≥ q` equals thinning at `q′` directly.
  The one exception is a line artifact built with `--selector stroke` (the default for lines),
  whose header sets `vertex_err.feature_cap` and `level_codes`: each line's codes are capped at
  its stroke's importance, and a line whose every code falls below both `qMin` and layer 0's
  lowest code is hidden (FORMAT.md, "Feature-capped codes").
- Batches are rebuilt from the decode cache whenever the zoom changes `qMin` (about every ⅛ of a
  zoom level); no refetch. Without a manifest (plain GeoParquet mode) neither `vertex_err` nor
  `simplify` applies.

Measured on the 2.96 M-feature LA buildings artifact rebuilt with `--vertex-err`:

| view | qMin | vertices decoded → drawn | features |
|---|---|---|---|
| county-wide, z8 (whole L0) | 120 | 131,119 → 17,296 (−86.8 %) | all 3,254 kept |
| downtown, z15.3, 0.5 / 1 / 2 px | 44 / 61 / 77 | −43.1 % / −53.0 % / −65.6 % | all kept, every ring closed |

## 4. What it does not solve, and what would

Thinning cuts what the GPU draws, not what the network carries: the coarse level still downloads
every vertex of the features it shows. The byte-capped LOD ladder (`level_bytes`) keeps that
first paint at ≈1.6–1.9 MB for every artifact today. If a statewide view should also stop
downloading 25 vertices per warehouse, the fix that keeps the main file plain GeoParquet is an
**overview companion**: the coarse levels re-emitted at a BLG tolerance chosen for their zoom
range, as an ordinary second Parquet referenced from the manifest — the same `vertex_errors()`
would cut it. Importance-ordered storage (§2) achieves the byte saving inside one file but
forfeits GeoArrow compatibility, which is why co-geoparquet does not do it.

## References

- P. van Oosterom, "Reactive Data Structures for Geographic Information Systems", PhD thesis,
  Leiden, 1990 — introduces the BLG-tree (ch. 4) alongside the Reactive-tree.
- D. Douglas & T. Peucker, "Algorithms for the reduction of the number of points required to
  represent a digitized line or its caricature", *Cartographica* 10(2), 1973.
- P. van Oosterom, "Variable-scale topological data structures suitable for progressive data
  transfer: the GAP-face tree and GAP-edge forest", *Cartography and GIS* 32(4), 2005 — the
  topologically consistent successor.
