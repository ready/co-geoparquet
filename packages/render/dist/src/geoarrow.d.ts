import { Float64, List, RecordBatch, Struct } from "apache-arrow";
import type { Data } from "apache-arrow";
/** GeoArrow list-nesting depth of the `geometry` column: 0 = Point, 1 = LineString,
 *  2 = Polygon, 3 = MultiPolygon. Matches docs/FORMAT.md's "Output encoding". */
export type GeometryDepth = 0 | 1 | 2 | 3;
export type GeometryFamily = "Point" | "LineString" | "Polygon" | "MultiPolygon";
/** The GeoArrow extension name written to the `geometry` field's `ARROW:extension:name`
 *  metadata, keyed by nesting depth -- what `@geoarrow/deck.gl-geoarrow`'s layers key
 *  their auto-inference off (see its `utils/utils.ts: findGeometryColumnIndex`). */
export declare const EXTENSION_NAME_BY_DEPTH: Readonly<Record<GeometryDepth, string>>;
export declare const FAMILY_BY_DEPTH: Readonly<Record<GeometryDepth, GeometryFamily>>;
/**
 * Decoded columns for one batch of features, in the shape any Parquet reader hands back
 * for a `geometry: struct<x,y>` column of the given nesting depth, plus the `lod_level`
 * column every feature-grain row carries (docs/FORMAT.md "Output encoding").
 *
 * `offsets` is ordered OUTERMOST first, matching how a reader would name them: for depth
 * 3 (MultiPolygon) that's `[partOffsetsPerFeature, ringOffsetsPerPart,
 * vertexOffsetsPerRing]`; for depth 2 (Polygon) `[ringOffsetsPerFeature,
 * vertexOffsetsPerRing]`; for depth 1 (LineString) `[vertexOffsetsPerFeature]`; for depth
 * 0 (Point) it is empty and `x`/`y` already hold exactly one coordinate per feature.
 * Every offsets array is standard Arrow-style: length (itemCount + 1), zero-based within
 * this batch, monotone non-decreasing.
 */
export interface FeatureBatch {
    readonly lodLevel: Uint8Array;
    readonly x: Float64Array;
    readonly y: Float64Array;
    readonly offsets: readonly Int32Array[];
    /**
     * Passthrough ATTRIBUTE columns a caller asked to carry (`hyparquet.ts`'s
     * `createHyparquetFetcher({ columns })`), one entry per column, each aligned with
     * `lodLevel` -- i.e. one value per FEATURE, not per vertex. Absent (the default) is
     * geometry-only, which is what every read did before attributes existed.
     *
     * Not Arrow vectors, deliberately, even though {@link buildRecordBatch} turns them into
     * some: they have to survive {@link selectLevel}'s row filter and
     * {@link concatFeatureBatches}' merge first, and doing either to an Arrow vector means
     * rebuilding it. So this stays whatever the Parquet reader handed back -- a plain array of
     * decoded values, or a typed array -- and Arrow construction happens exactly once, at the
     * end, where the schema is being built anyway.
     */
    readonly attributes?: ReadonlyMap<string, AttributeColumn> | undefined;
    /**
     * The OPTIONAL `vertex_err` column, one value per VERTEX and aligned index-for-index with
     * `x`/`y` -- present only on an artifact built with `vertex_err=True` / `--vertex-err`
     * whose reader asked for it (`hyparquet.ts`'s `createHyparquetFetcher({ vertexErr })`).
     *
     * Each value is that vertex's Douglas-Peucker deviation, quantised per docs/FORMAT.md's
     * "`vertex_err`" wire contract: `255` = {@link VERTEX_ERR_KEEP}, "never drop" (a ring's
     * first and last vertex, and every vertex of a ring with no interior), otherwise
     * `clamp(round(8*log2(1 + err_grid)), 0, 254)` in order-31 grid units. Because the writer
     * caps each vertex's error at its parent's, thresholding the array is EXACTLY
     * Douglas-Peucker at that tolerance -- which is what {@link simplifyBatch} does and
     * {@link qMinForZoom} picks the threshold for.
     *
     * Absent is the normal case and costs nothing: every consumer of a `FeatureBatch` treats
     * "no column" as "nothing to thin".
     */
    readonly vertexErr?: Uint8Array | undefined;
}
/** The reserved `vertex_err` code meaning "never drop this vertex" -- a ring's first and
 *  last vertex, and every vertex of a ring too short to have an interior. Kept distinct
 *  from 254 (a merely enormous error) precisely so a reader can tell a MANDATORY vertex
 *  from a large one; see docs/FORMAT.md's "`vertex_err`". */
export declare const VERTEX_ERR_KEEP = 255;
/** One decoded attribute column: per-feature values in whatever container the Parquet
 *  reader produced. hyparquet yields ordinary JS arrays (of `number`, `string`, `boolean`,
 *  `bigint`, `Date`, or `null`); a different reader might yield a typed array, which
 *  {@link buildRecordBatch} handles too. */
export type AttributeColumn = ArrayLike<unknown>;
/**
 * Select only the features whose `lod_level` equals `level`, generically across nesting
 * depth 0-3. This is cogp's own semantics -- no GeoArrow-consuming layer knows what
 * `lod_level` means -- so it stays hand-written, unlike geometry parsing/drawing.
 *
 * Depth-generic on purpose: an earlier attempt at this project's geometry handling
 * special-cased nesting depths 1-2 and would have failed on every depth-3 MultiPolygon
 * (real LA building footprints). This walks `offsets` however deep it goes.
 *
 * A batch every row of which is ALREADY at `level` is returned unchanged, which is not a
 * micro-optimization but the common case: a cogp row group never straddles LOD levels, so
 * for a well-formed artifact this filter has always been an identity that copied every
 * coordinate to prove it. On the footer-free read path it is identity by construction --
 * `lod_level` is not read at all there, and each row's level IS the layer the row group was
 * found in -- so returning the same object is also what keeps that path from copying a
 * 10,000-row batch's `x`/`y` for nothing. (It also preserves object identity, which a
 * caller keying GPU uploads off the built batch benefits from.)
 */
export declare function selectLevel(batch: FeatureBatch, level: number): FeatureBatch;
/** Merge multiple {@link FeatureBatch} values (e.g. one per fetched row group) into one,
 *  renumbering every offsets level so it indexes into the concatenated arrays, and
 *  concatenating any attribute columns alongside. */
export declare function concatFeatureBatches(parts: readonly FeatureBatch[]): FeatureBatch;
/**
 * The `vertex_err` code below which a vertex may be dropped, for a screen tolerance of
 * `pixels` at Web Mercator `zoom`.
 *
 * docs/FORMAT.md's reader recipe, exactly: a world tile is 256 px at zoom 0 and the
 * quantized grid is order 31 (`mercator.ts`'s {@link ORDER}), so
 *
 *     t_grid = pixels * 2^31 / (256 * 2^zoom)
 *     qMin   = round(8 * log2(1 + t_grid))
 *
 * and keeping every vertex whose code is `>= qMin` is precisely Douglas-Peucker at
 * tolerance `t_grid`. One pixel is ~1,024 grid units at z13 (code 80) and ~32 at z18
 * (code 40), so a zoom step of one moves the threshold by ~8 codes -- which is why a layer
 * recomputes this per view rather than per artifact.
 *
 * Clamped to `[0, 255]` at both ends, and both ends matter. Below 0 (a zoom so deep that a
 * pixel is finer than the grid's own 18.7 mm cell) a negative threshold would compare
 * against nothing sensible; the honest answer is 0, "drop only the exactly collinear". At
 * the top, 255 is the reserved "never drop" code, so a threshold above it would drop even
 * the mandatory vertices and tear every ring open -- 255 IS maximum thinning.
 */
export declare function qMinForZoom(zoom: number, pixels: number): number;
/** Whether an artifact's innermost vertex lists are closed RINGS (a Polygon's or
 *  MultiPolygon's) or open LINES (a LineString's, MultiLineString's or MultiPoint's).
 *
 *  It matters to {@link simplifyBatch} and nowhere else: the two want different minimum
 *  lengths, and nesting depth alone cannot tell them apart -- GeoArrow depth 2 is Polygon OR
 *  MultiLineString (see `hyparquet.ts`'s `DEPTH_BY_GEOMETRY_TYPE`, where both map to 2). */
export type VertexListKind = "rings" | "lines";
/**
 * Line/ring-ness from a manifest header's `geometry_types` ALONE, or `undefined` where that
 * key cannot answer: absent, empty, naming only types this reader does not recognise, or
 * naming both kinds at once.
 *
 * `undefined` is the useful half of this function, not a failure: it is what a caller passes
 * straight through to {@link simplifyBatch}, which then falls back to the batch's own
 * nesting depth -- the answer that was right before `geometry_types` was consulted, and one
 * a header cannot be wrong about. A layer therefore reads this ONCE per artifact and does
 * not have to know any batch's depth to do it.
 */
export declare function vertexListKindFromTypes(types: readonly string[] | undefined): VertexListKind | undefined;
/** {@link vertexListKindFromTypes} with nesting `depth` as the fallback: depth 0-1 cannot be
 *  a closed ring (a Polygon is depth 2), and depth 2-3 is a Polygon in every artifact cogp
 *  has written. This is exactly what {@link simplifyBatch} applies internally, exported so a
 *  caller can see the answer it will get. */
export declare function vertexListKindFor(types: readonly string[] | undefined, depth: number): VertexListKind;
/**
 * Thin a batch's geometry to the Douglas-Peucker vertex set at threshold `qMin`, rebuilding
 * the vertex offsets level -- WITHOUT ever removing a feature.
 *
 * PURE: the input batch is untouched, which is what lets a layer keep the full decoded
 * batch cached and re-derive a coarser one whenever the camera moves enough to change
 * `qMin`, with no refetch and no re-decode.
 *
 * Returns the SAME OBJECT when there is nothing to do -- no `vertex_err` column, a
 * non-positive threshold, a Point batch (a point is its own geometry; there is no chord it
 * could deviate from), or a threshold that drops no vertex at all. Identity rather than an
 * equal copy because a caller keying GPU uploads off the built batch would otherwise be
 * charged a re-upload for a no-op.
 *
 * ## The division of labour, which is what the floor rule protects
 *
 * **The LOD ladder decides WHICH features are drawn; `vertex_err` decides HOW MANY vertices
 * each of them keeps.** Thinning must not overrule the ladder, and left to itself it would:
 * at a zoom where a 30 m building footprint is a twentieth of a pixel, Douglas-Peucker at a
 * one-pixel tolerance says every one of its vertices is redundant, thresholding leaves the
 * ring at first+last, and a "drop the degenerate ring" rule then empties the whole view --
 * measured, before this rule existed, as 0 of 131,119 vertices and 0 of 14,639 features at
 * the whole-artifact view of an LA buildings artifact. The ladder had chosen those features;
 * the tolerance is not entitled to un-choose them.
 *
 * So no ring, no part and no feature is ever removed. Where thresholding leaves an innermost
 * list below a valid minimum, the list collapses to its most important vertices instead:
 *
 *   - a RING (`lists === "rings"`, i.e. Polygon/MultiPolygon) keeps its 3 highest-coded
 *     non-closing vertices, ordered by `(code desc, original index asc)` and then restored
 *     to original order, plus its closing vertex -- a minimal valid closed ring of 4. Its
 *     first vertex codes 255, so it is always among the 3, and the result is always closed;
 *   - a LINE (`lists === "lines"`: LineString, MultiLineString, MultiPoint) has a floor of 2,
 *     which thresholding already guarantees, since both of a line's ends code 255;
 *   - a HOLE follows the ring rule like any other ring, so it becomes a tiny quad rather
 *     than vanishing. That is both simpler and monotone; a hole that disappeared while its
 *     outer ring shrank would change which way the fill went.
 *
 * The floor can only ever put back vertices the list already had, so a list at or below its
 * minimum is a fixed point of it -- a 4-vertex quad, or a 3-vertex ring in the source data,
 * comes back untouched however coarse the threshold, with nothing padded and nothing lost.
 *
 * Because nothing is removed, every offsets level ABOVE the vertex level is unchanged and is
 * passed through by reference, as are `lodLevel` and `attributes`: the only array that moves
 * is the innermost one. That is what makes a re-thin cheap as well as safe.
 *
 * ## Monotone, which is the property a layer relies on
 *
 * Thresholds are nested (docs/FORMAT.md: a coarser tolerance's kept set is a subset of a
 * finer one's) and the floor rule preserves that, so thinning at `q` and then at `q' >= q`
 * gives exactly what thinning at `q'` directly would -- pinned by a property test in
 * `test/simplify.test.ts`. The floor is what makes this need an argument rather than being
 * obvious, and the argument is: if thresholding at `q` keeps 4 or more of a ring's vertices
 * then it has kept all 3 of the ring's top-ranked ones (any of them missing would mean 3+
 * other vertices outrank it, contradicting its rank), so the ring's top-3 is unchanged in
 * the intermediate result; and if the floor fired at `q` then fewer than 3 vertices had
 * `code >= q`, so at `q' >= q` it fires again on both paths and selects the same three.
 *
 * Hand-written rather than expressed through {@link gatherRanges}: that walks whole
 * sub-RANGES of each level, and this picks individual vertices out of one -- so the two
 * share the shape of the problem but not the loop.
 *
 * @param lists whether the innermost lists are rings or lines; defaults to nesting depth's
 *              own answer (`>= 2` is rings). Get it from a manifest header with
 *              {@link vertexListKindFor}, which is what tells a depth-2 MultiLineString
 *              apart from a Polygon.
 */
export declare function simplifyBatch(batch: FeatureBatch, qMin: number, lists?: VertexListKind): FeatureBatch;
type VertexStruct = Struct<{
    x: Float64;
    y: Float64;
}>;
/** Point (depth 0): a bare `struct<x,y>`, one per feature. Structurally a valid GeoArrow
 *  Point per `@geoarrow/geoarrow-js`'s runtime `isPoint` check (see module docstring for
 *  why the return type is the precise `Struct` type rather than `ga.data.PointData`). */
export declare function buildPointGeometry(x: Float64Array, y: Float64Array): Data<VertexStruct>;
/** LineString (depth 1): `list<vertices: struct<x,y>>`, one list per feature.
 *  `offsets[0]` is vertex offsets per feature. */
export declare function buildLineStringGeometry(x: Float64Array, y: Float64Array, offsets: readonly [Int32Array]): Data<List<VertexStruct>>;
/** Polygon (depth 2): `list<rings: list<vertices: struct<x,y>>>`.
 *  `offsets[0]` is ring offsets per feature (outer), `offsets[1]` is vertex offsets per
 *  ring (inner) -- outermost-first, matching {@link FeatureBatch}. */
export declare function buildPolygonGeometry(x: Float64Array, y: Float64Array, offsets: readonly [Int32Array, Int32Array]): Data<List<List<VertexStruct>>>;
/** MultiPolygon (depth 3): `list<parts: list<rings: list<vertices: struct<x,y>>>>`.
 *  `offsets[0]` is part offsets per feature (outer), `offsets[1]` ring offsets per part,
 *  `offsets[2]` vertex offsets per ring (inner) -- outermost-first. Depth 3 is the case
 *  that matters most: real LA building footprints are MultiPolygon. */
export declare function buildMultiPolygonGeometry(x: Float64Array, y: Float64Array, offsets: readonly [Int32Array, Int32Array, Int32Array]): Data<List<List<List<VertexStruct>>>>;
/**
 * Build an `apache-arrow` `RecordBatch` (`lod_level`, `geometry`, then any attribute
 * columns the batch carries) from a {@link FeatureBatch}, ready to hand to a
 * `@geoarrow/deck.gl-geoarrow` layer's `data` prop. The `geometry` field carries
 * `ARROW:extension:name` metadata so a layer that does not receive an explicit
 * `getPosition`/`getPath`/`getPolygon` accessor can find it by auto-inference (see module
 * docstring).
 *
 * Attribute fields are `nullable: true` regardless of what the Parquet said: a column
 * carried through this pipeline has been row-filtered and concatenated, and the honest
 * claim about the result is that a value may be missing. They come AFTER geometry so the
 * first two field indices are unchanged for any caller that reads them positionally.
 */
export declare function buildRecordBatch(depth: GeometryDepth, batch: FeatureBatch): RecordBatch;
export {};
//# sourceMappingURL=geoarrow.d.ts.map