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
 * (`buffer.ts`'s `planSpans`/`coalescedBuffer` plan one range read per row group from the
 * Parquet footer), so coalescing here bought nothing on the wire and cost the cache its
 * hit rate.
 *
 * Two entry points sit on one fetch engine (`streamParts`): {@link streamViewPlan} yields
 * one Arrow batch PER ROW GROUP as each arrives, which is what lets a renderer draw the
 * first row group instead of waiting for the last, and {@link loadViewPlan} collects that
 * stream into one batch per LEVEL for callers that want the whole view at once.
 *
 * This module (like `geoarrow.ts`) is internal implementation detail, not exported from
 * `index.ts`'s public barrel -- `layers.ts`'s `COGeoParquetLayer` is the intended public
 * seam, and it deliberately does not surface geometry depth in its own props (see
 * {@link loadViewPlan}'s docstring for how depth is inferred instead of passed around).
 */
import type { Manifest } from "./manifest.js";
import type { ViewPlan } from "./query.js";
import type { FeatureBatch, GeometryDepth, VertexListKind } from "./geoarrow.js";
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
/**
 * A read this plan was waiting on was cancelled by SOMETHING ELSE -- its own signal is
 * still live.
 *
 * Not an abort, deliberately, even though it arrived as one: this plan was not cancelled,
 * so dropping it silently (which is what a caller does with an abort, and what
 * {@link isPlanAborted} exists to license) means the view is left partly drawn with nothing
 * in flight and nothing said. That is exactly what was observed against S3, where the memo
 * layers in `buffer.ts` hand a live plan an in-flight read belonging to one that has just
 * been superseded; they re-issue such a read once, and this is what a caller sees if that
 * did not happen or did not help. `cause` carries the original `AbortError`.
 */
export declare class ForeignAbortError extends Error {
    readonly name = "ForeignAbortError";
    constructor(cause: unknown);
}
/** True for both {@link PlanAbortedError} and the `AbortError` a cancelled `fetch` rejects
 *  with, so a caller can test one thing instead of two. Deliberately FALSE for
 *  {@link ForeignAbortError}, which is a failure rather than this plan's cancellation. */
export declare function isPlanAborted(e: unknown): boolean;
/** One LOD level's contribution to a drawable view: the level index and the Arrow
 *  RecordBatch a GeoArrow-consuming deck.gl layer draws for it. */
export interface LevelBatch {
    readonly level: number;
    readonly batch: RecordBatch;
}
/**
 * One ROW GROUP's contribution to a drawable view -- what {@link streamViewPlan} yields as
 * each row group lands, and the unit of progressive rendering: a caller draws one deck.gl
 * sublayer per `RowGroupBatch`, with a stable id derived from `(level, group)`.
 *
 * `group` is the row-group index WITHIN its level's layer (i.e. an index into that layer's
 * `row_start`/`row_count` fields), which is what makes `(level, group)` a stable identity
 * for the thing on screen: unlike a row range's `[start, end)` it does not move with the
 * viewport, so a pan that keeps a row group selected keeps the same key, and a caller that
 * keys its Arrow batches (and therefore its GPU uploads) off it hands deck.gl the same
 * `data` object again and is not charged for a re-upload.
 */
export interface DrawableRowGroup {
    readonly level: number;
    readonly group: number;
    /** Rows this row group contributes AFTER `lod_level` filtering, i.e. `batch.numRows`. */
    readonly rows: number;
    readonly batch: RecordBatch;
    /**
     * The DECODED, UNSIMPLIFIED columns `batch` was built from -- level-filtered, but before
     * any `vertex_err` thinning -- or `null` where there are none to carry.
     *
     * Carried so a caller can rebuild `batch` at a different threshold without refetching or
     * re-decoding: geometry thinning is a pure function of this plus a `qMin`
     * (`geoarrow.ts`'s `simplifyBatch`), and `qMin` moves with the CAMERA while this moves
     * only with the file. `COGeoParquetLayer` keeps it for exactly that, and
     * {@link buildRowGroupBatch} is the function it rebuilds through.
     *
     * `null` on the PLAIN-GeoParquet path (`plain.ts`), and only there: that path's Arrow
     * batch comes straight out of parquet-wasm rather than being built from decoded columns,
     * and there is nothing to rebuild it AT -- a file with no manifest declares no
     * `vertex_err` quantisation, so thinning is off and the threshold is fixed at 0 (see
     * `COGeoParquetLayer`'s `simplify` prop). {@link RowGroupBatch} is the narrower type
     * every manifest-backed path yields, where it is always present.
     */
    readonly part: FeatureBatch | null;
    /** Vertices this row group DECODED, i.e. before thinning. */
    readonly verticesDecoded: number;
    /** Vertices `batch` actually carries -- equal to {@link verticesDecoded} whenever nothing
     *  was thinned (no `vertex_err` column, or a threshold nothing fell below). */
    readonly verticesDrawn: number;
}
/** A {@link DrawableRowGroup} that carries its decoded columns -- what every
 *  manifest-backed read yields, and therefore what {@link streamViewPlan} and
 *  {@link buildRowGroupBatch} produce. Separate from the wider type above so a consumer of
 *  those two never has to null-check `part`, while the layer -- which also holds plain
 *  mode's `part`-less batches in the same map -- has one type that covers both. */
export interface RowGroupBatch extends DrawableRowGroup {
    readonly part: FeatureBatch;
}
/** How much geometry thinning to apply when building a `RecordBatch`. */
export interface SimplifyOptions {
    /**
     * The `vertex_err` threshold below which a vertex may be dropped -- from
     * `geoarrow.ts`'s `qMinForZoom(zoom, pixels)`. Omitted or `0` draws every decoded vertex,
     * which is also what happens on any artifact that carries no `vertex_err` column.
     */
    readonly qMin?: number;
    /**
     * Whether the artifact's innermost vertex lists are closed rings or open lines -- what
     * tells a depth-2 MultiLineString apart from a Polygon, which nesting depth alone cannot.
     * Omitted lets `geoarrow.ts`'s `simplifyBatch` fall back to depth; get it from a manifest
     * header with `vertexListKindFor(header.geometry_types, depth)`.
     */
    readonly lists?: VertexListKind;
}
/**
 * One row group's `RowGroupBatch`: thin `part` to `qMin`, then build the Arrow batch.
 *
 * Exported because it is called from two places that must agree exactly -- once per ARRIVAL
 * inside {@link streamViewPlan}, and again whenever a caller's `qMin` changes and it
 * rebuilds from the parts it already holds. A caller that reimplemented the second would be
 * one `selectLevel`/`simplifyBatch` ordering mistake away from drawing a different picture
 * after a zoom than during one.
 */
export declare function buildRowGroupBatch(level: number, group: number, part: FeatureBatch, depth: GeometryDepth | undefined, { qMin, lists }?: SimplifyOptions): RowGroupBatch;
/**
 * Turn a `ViewPlan` into one drawable Arrow RecordBatch PER ROW GROUP, yielded in arrival
 * order, so a caller can draw each row group the moment it lands instead of waiting for
 * the whole plan -- 8 row groups / 1.70 MB for a statewide California buildings view at the
 * viewer's default 5,000-row budget, and 512 row groups / 103.90 MB at its unlimited one,
 * where waiting for the last one is several seconds of blank map.
 *
 * This is the streaming counterpart of {@link loadViewPlan}, which is now implemented on
 * top of it. An async generator rather than an `onRowGroup` callback because a caller's
 * error handling and its "is this plan still current?" check both want to live in ONE
 * place: `for await (const rg of streamViewPlan(...))` keeps the generation check and the
 * throttled state update in the consumer's own loop body, and abort/failure arrive at the
 * same `try/catch` that already wrapped `await loadViewPlan(...)` -- whereas a callback
 * splits those across a callback body (where a throw has nowhere to go) and a returned
 * promise. It also composes: `loadViewPlan` is a `for await` that collects.
 *
 * `depth` behaves exactly as in {@link loadViewPlan} -- normally left `undefined` and
 * inferred PER ROW GROUP from what the fetcher returned (see {@link inferDepth}), which is
 * what keeps "geometry nesting depth" out of any public API.
 *
 * On abort the generator stops issuing fetches and throws {@link PlanAbortedError} at the
 * consumer's loop; a read that rejects after the abort is dropped rather than reported
 * (same rule `loadViewPlan` has always applied).
 */
export declare function streamViewPlan(manifest: Manifest, plan: ViewPlan, depth: GeometryDepth | undefined, fetchRowGroup: RowGroupFetcher, signal?: AbortSignal, simplify?: SimplifyOptions): AsyncGenerator<RowGroupBatch, void, void>;
/**
 * Turn a `ViewPlan` (from `planView`) into the per-level Arrow RecordBatches a
 * GeoArrow-consuming deck.gl layer draws. For each picked level: fetch every selected row
 * group via `fetchRowGroup` -- one call per row group, all of them in flight at once --
 * filter each to rows actually at that `lod_level` (cogp's own semantics -- see
 * `geoarrow.ts`'s `selectLevel`), concatenate them in `plan.picked` order, and build one
 * RecordBatch.
 *
 * The concurrency is not this module's to bound: whatever the fetcher reads over is
 * already gated by the buffer layer (`buffer.ts`'s `rangeBuffer`, 8 reads in flight by
 * default), while awaiting
 * each group in turn would serialise a statewide plan's row groups behind each other for no
 * gain -- 512 of them, one round trip each, for a buildings view at the unlimited budget. Concatenation follows `plan.picked[..].groups` -- ascending file order --
 * not completion order, so the result is the same whichever fetch resolves first.
 *
 * Implemented on {@link streamViewPlan}'s engine (`streamParts`), which changes one thing
 * about the fetching and nothing about the result: levels are now dispatched TOGETHER
 * rather than one `Promise.all` per level in turn, so L1's reads no longer queue behind
 * all of L0's. The reason to prefer the streaming path in a renderer is that nothing here
 * can be drawn until the LAST row group of the whole plan has arrived -- this function
 * returns one batch per level, which does not exist until every group of that level does.
 * A caller that wants first pixels on the first arrival should consume the stream directly.
 *
 * `depth` is normally left `undefined` so it is inferred from what `fetchRowGroup`
 * actually returns (see {@link inferDepth}) -- this is what lets a caller (notably
 * `layers.ts`'s `COGeoParquetLayer`) pick a geometry family without knowing the depth
 * up front, keeping "depth" out of any public API. Passing it explicitly is still
 * supported for callers that already know it (and is exercised by this module's own
 * tests, which predate the inference and continue to pass an explicit depth).
 */
export declare function loadViewPlan(manifest: Manifest, plan: ViewPlan, depth: GeometryDepth | undefined, fetchRowGroup: RowGroupFetcher, signal?: AbortSignal, { qMin, lists }?: SimplifyOptions): Promise<readonly LevelBatch[]>;
//# sourceMappingURL=view-plan.d.ts.map