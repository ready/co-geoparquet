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
 * That fetcher is called ONCE PER ROW GROUP, concurrently, never per coalesced run of
 * adjacent row groups. It used to be per run, to cut HTTP requests -- but a run's
 * `[start, end)` bounds move whenever the viewport does, so they make a hopeless
 * memoisation key: a pan that shifts one boundary invalidates the decode of every row
 * group in the run and re-runs it (nested-object assembly over ~1.6M vertices for a
 * statewide view) even though the bytes were already cached. Per-row-group bounds are
 * stable, so the caller's decode cache hits for every group the new view has in common
 * with the old one. Cutting HTTP requests is now the buffer layer's job, below this one
 * (`viewer/coalesce.js` plans one range read per row group from the Parquet footer), so
 * coalescing here bought nothing on the wire and cost the cache its hit rate.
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
/** Fetch and decode ONE row group's rows (`[start, end)` in file row order) at a given
 *  LOD level. The caller (backed by whichever Parquet reader it chooses) is responsible
 *  for turning Parquet bytes into this shape -- see {@link FeatureBatch}'s docstring for
 *  exactly what that shape is.
 *
 *  `{level, start, end}` identifies a row group and nothing else -- it does not depend on
 *  the viewport that asked for it -- so it is the natural memoisation key, and memoising
 *  on it is what keeps a pan from re-decoding the row groups it still shares with the
 *  previous view (see the module docstring).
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
 * GeoArrow-consuming deck.gl layer draws. For each picked level: fetch every selected row
 * group via `fetchRowGroup` -- one call per row group, all of them in flight at once --
 * filter each to rows actually at that `lod_level` (cogp's own semantics -- see
 * `geoarrow.ts`'s `selectLevel`), concatenate them in `plan.picked` order, and build one
 * RecordBatch.
 *
 * The concurrency is not this module's to bound: whatever the fetcher reads over is
 * already gated by the caller's buffer layer (the viewer's `limiter(8)`), while awaiting
 * each group in turn would serialise a statewide plan's ~100 row groups behind each other
 * for no gain. Concatenation follows `plan.picked[..].groups` -- ascending file order --
 * not completion order, so the result is the same whichever fetch resolves first.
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