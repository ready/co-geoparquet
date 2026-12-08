# The BLG-tree, and how co-geoparquet uses it

`co-geoparquet build --vertex-err` stores, next to every line or polygon, one byte per vertex
saying how much that vertex matters. A reader can then draw any feature at any tolerance
with a flat filter: no re-simplification, no second copy of the geometry. The structure
behind that byte is the **BLG-tree** (Binary Line Generalization tree, van Oosterom 1990):
Douglas–Peucker stored instead of run.

The figures use a ten-vertex line; their numbers come from
`co_geoparquet.core.simplify.vertex_errors` on the coordinates shown.

## 1. Douglas–Peucker as a stored structure

Douglas–Peucker chords a line's endpoints, keeps the vertex farthest from the chord, and
recurses on both halves until every remaining deviation is below a tolerance. A different
tolerance means running it again.

The BLG-tree records *why* each vertex was picked:

1. Chord v0 to the last vertex. The vertex farthest from the chord (perpendicular distance
   *d*) becomes the root; *d* is its **error**, the deviation introduced by omitting it.
2. Recurse on the two halves; each sub-root becomes a child. Every vertex appears once, with
   its own error. Endpoints get +∞: they are never dropped.
3. **Cap each vertex's error at its parent's.** This makes `{v : err[v] ≥ t}`
   ancestor-closed: if a vertex survives, so does every vertex above it in the tree.

![Ten-vertex line with BLG errors](img/blg-line.svg)

*The example line. Colour is the error tier: orange ≥ 40 survives every tolerance shown,
teal 30–40 appears at the middle one, grey < 30 only at full detail. Units are the
drawing's pixels.*

![The BLG tree of the example line](img/blg-tree.svg)

*v8 is farthest from the v0–v9 chord, so it is the root. v5 measures 49.4 against the v0–v8
chord and is capped at its parent's 49.4; v3 and v4 tie at 35.0 for the same reason.*

**Querying.** "Simplify at tolerance *t*" is the filter `err ≥ t`, applied in drawing order.
Because errors are ancestor-monotone, the result is exactly the Douglas–Peucker result at
*t*, and no traversal is needed: only the error per vertex is stored, never the tree.

![The same line at three tolerances](img/blg-levels.svg)

*Left to right: `err ≥ 40` (4 vertices), `err ≥ 30` (8), everything (10). The dashed line is
the full geometry; a coarser line never strays from it by more than the tolerance.*

**Limits.** Each ring or part is simplified alone, so neighbouring polygons can simplify a
shared edge differently, lines can cross after simplification, and a ring can collapse below
three distinct vertices. Topological structures (tGAP and related) avoid this at a much
higher build cost. The reader keeps rings closed (§3).

## 2. How it is stored

The errors are a **parallel column**. Vertices stay in drawing order, so the geometry column
is untouched GeoArrow; a `list<uint8>` beside it carries one error per vertex. Both lists
have one entry per vertex of the same feature, so their Arrow offsets are identical and the
values line up index for index. The reader downloads the whole feature and masks vertices
below its tolerance: the saving is triangles and decode work, **not bytes on the wire**.

![vertex_err column](img/blg-err-column.svg)

Storing vertices sorted by importance would let a reader fetch only a prefix, but the
geometry would no longer be GeoArrow that other tools can draw. Carrying the error as the
GeoArrow `m` dimension would cost 8 bytes per vertex instead of 1 and be read as elevation
by GeoArrow-aware renderers.

## 3. What co-geoparquet writes and reads

**Writer** (`co-geoparquet build --vertex-err`, `vertex_err=True`; lines and polygons; off by
default). Turning it on adds a column and leaves every geometry byte unchanged.

- `co_geoparquet.core.simplify.vertex_errors(xs, ys)` runs per ring or part, on **quantised
  grid coordinates** (the order-31 grid, ≈18.7 mm per unit), so a tolerance means the same
  thing everywhere on Earth.
- Each error is quantised to one byte by `quantize_errors`:

      q(err) = 255                                              if err = +∞  (never drop)
             = clamp(round(8 · log2(1 + err_grid)), 0, 254)   otherwise

  Eight steps per octave (≈9 % tolerance resolution); 0 = collinear, 254 ≈ the whole world.
- Written as `vertex_err: list<uint8>`, one value per leaf vertex in the geometry's own order
  (parts → rings → vertices), **immediately before** the `geometry` column so the two chunks
  are one contiguous byte range. It costs about 1.2 B per vertex compressed; dense polygon
  builds take ≈3–4× longer with the flag on.
- Manifest: the layer arrays gain `byte_length_verr` (the chunk's length; its offset is
  `byte_offset_geom − byte_length_verr`), and the header gains
  `vertex_err: {"encoding": "log2x8", "units": "grid"}`. `num_values` already equals the
  vertex count. Full contract in [FORMAT](/FORMAT#vertex-err-per-vertex-douglas–peucker-importance).

**Reader** (`@ready.net/co-geoparquet-layers`, `COGeoParquetLayer` prop
`simplify: number | false`, default `1` pixel):

- The manifest header alone says whether the column exists. When it does, it is fetched in
  the row group's widened range `[byte_offset_geom − byte_length_verr,
  byte_offset_geom + byte_length_geom)`: no footer read, no extra request.
- Tolerance from zoom: `t_grid = px · 2³¹ / (256 · 2^zoom)`,
  `qMin = round(8 · log2(1 + t_grid))` (`qMinForZoom`). `simplifyBatch(batch, qMin, lists)`
  keeps vertices with `q ≥ qMin` and rebuilds every offsets level.
- **Thin vertices, never features.** The LOD ladder decides *which* features a zoom shows;
  `vertex_err` decides *how many vertices* each keeps. A ring whose surviving set would fall
  below four vertices keeps its three most important vertices plus closure (a line keeps its
  endpoints, which are 255), so rings stay closed and nothing disappears. Thinning at `q`
  then at `q′ ≥ q` equals thinning at `q′` directly.
- The exception is a line artifact built with `--selector stroke` (the default for lines),
  whose header sets `vertex_err.feature_cap` and `level_codes`: each line's codes are capped
  at its stroke's importance, and a line whose every code falls below both `qMin` and layer
  0's lowest code is hidden
  ([FORMAT](/FORMAT#feature-capped-codes-and-level-codes)).
- When a zoom change moves `qMin` (about every ⅛ zoom level), batches are rebuilt from the
  decode cache without refetching. Without a manifest (plain GeoParquet mode) neither
  `vertex_err` nor `simplify` applies.

Thinning reduces what the GPU draws, not what the network carries: a coarse level still
downloads every vertex of the features it shows. The byte-budgeted LOD ladder
(`--level-bytes`) is what bounds that download.

## References

- P. van Oosterom, "Reactive Data Structures for Geographic Information Systems", PhD thesis,
  Leiden, 1990. Introduces the BLG-tree (ch. 4) alongside the Reactive-tree.
- D. Douglas & T. Peucker, "Algorithms for the reduction of the number of points required to
  represent a digitized line or its caricature", *Cartographica* 10(2), 1973.
- P. van Oosterom, "Variable-scale topological data structures suitable for progressive data
  transfer: the GAP-face tree and GAP-edge forest", *Cartography and GIS* 32(4), 2005. The
  topologically consistent successor.
