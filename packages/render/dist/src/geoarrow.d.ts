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
}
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