/**
 * The seam between the manifest/query half of this package (`query.ts`'s `planView`,
 * already ported and tested) and its rendering half (`geoarrow.ts`'s Arrow adapter):
 * turn a `ViewPlan` into the per-level Arrow `RecordBatch`es a GeoArrow-consuming
 * deck.gl layer draws.
 *
 * Fetching the actual row bytes is deliberately NOT this package's job: this package has
 * no Parquet-reading dependency (see the module docstring in `geoarrow.ts`). The caller
 * supplies {@link RowGroupFetcher}, typically backed by a Parquet reader such as
 * hyparquet, and reports back already-decoded columns as a {@link FeatureBatch}.
 *
 * This module (like `geoarrow.ts`) is internal implementation detail, not exported from
 * `index.ts`'s public barrel -- `layers.ts`'s `COGeoParquetLayer` is the intended public
 * seam, and it deliberately does not surface geometry depth in its own props (see
 * {@link loadViewPlan}'s docstring for how depth is inferred instead of passed around).
 */
import type { Manifest } from "./manifest.js";
import type { ViewPlan } from "./query.js";
import type { FeatureBatch, GeometryDepth } from "./geoarrow.js";
import type { RecordBatch } from "apache-arrow";
/** A contiguous run of file rows to fetch in one request: `[start, end)` in file row
 *  order, plus which row-group indices (within the layer) it covers. Mirrors
 *  `viewer/co-geoparquet-layer.js`'s row-group run-coalescing (`runsOf`/the inline loop
 *  in `getTileData`/`_load`): adjacent selected row groups are merged into one range so
 *  the caller issues one range read instead of one per row group. */
export interface RowRun {
    readonly start: number;
    readonly end: number;
    readonly rowGroupIndices: readonly number[];
}
/** Coalesce a layer's selected row-group indices into contiguous row runs, given the
 *  layer's `row_start`/`row_count` fields. Pure and depth-independent; exported so the
 *  coalescing behavior (the main source of "N row groups but should be fewer HTTP
 *  requests" bugs) can be tested on its own. */
export declare function runsForGroups(rowStart: Float64Array, rowCount: Float64Array, groups: readonly number[]): RowRun[];
/** Fetch and decode one contiguous row run at a given LOD level. The caller (backed by
 *  whichever Parquet reader it chooses) is responsible for turning Parquet bytes into
 *  this shape -- see {@link FeatureBatch}'s docstring for exactly what that shape is.
 *
 *  `signal` is whatever was passed to {@link loadViewPlan}, forwarded unchanged. A fetcher
 *  that reads over the network should pass it to `fetch` so a superseded plan's reads are
 *  actually cancelled rather than merely ignored. */
export type RowGroupFetcher = (run: {
    level: number;
    start: number;
    end: number;
    signal?: AbortSignal;
}) => Promise<FeatureBatch>;
/** Thrown by {@link loadViewPlan} when its `signal` aborts. Distinguishable from a real
 *  failure so a caller can drop it silently: a superseded plan is expected, not an error. */
export declare class PlanAbortedError extends Error {
    readonly name = "PlanAbortedError";
    constructor(message?: string);
}
/** True for both {@link PlanAbortedError} and the `AbortError` a cancelled `fetch` rejects
 *  with, so a caller can test one thing instead of two. */
export declare function isPlanAborted(e: unknown): boolean;
/** One LOD level's contribution to a drawable view: the level index and the Arrow
 *  RecordBatch a GeoArrow-consuming deck.gl layer draws for it. */
export interface LevelBatch {
    readonly level: number;
    readonly batch: RecordBatch;
}
/**
 * Turn a `ViewPlan` (from `planView`) into the per-level Arrow RecordBatches a
 * GeoArrow-consuming deck.gl layer draws. For each picked level: coalesce its selected
 * row groups into runs, fetch each run via `fetchRowGroup`, filter to rows actually at
 * that `lod_level` (cogp's own semantics -- see `geoarrow.ts`'s `selectLevel`), merge the
 * runs, and build one RecordBatch.
 *
 * `depth` is normally left `undefined` so it is inferred from what `fetchRowGroup`
 * actually returns (see {@link inferDepth}) -- this is what lets a caller (notably
 * `layers.ts`'s `COGeoParquetLayer`) pick a geometry family without knowing the depth
 * up front, keeping "depth" out of any public API. Passing it explicitly is still
 * supported for callers that already know it (and is exercised by this module's own
 * tests, which predate the inference and continue to pass an explicit depth).
 */
export declare function loadViewPlan(manifest: Manifest, plan: ViewPlan, depth: GeometryDepth | undefined, fetchRowGroup: RowGroupFetcher, signal?: AbortSignal): Promise<readonly LevelBatch[]>;
//# sourceMappingURL=view-plan.d.ts.map