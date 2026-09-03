import { requireField } from "./manifest.js";
import { buildRecordBatch, concatFeatureBatches, selectLevel } from "./geoarrow.js";
/** Thrown by {@link loadViewPlan} when its `signal` aborts. Distinguishable from a real
 *  failure so a caller can drop it silently: a superseded plan is expected, not an error. */
export class PlanAbortedError extends Error {
    name = "PlanAbortedError";
    constructor(message = "view plan aborted") {
        super(message);
    }
}
/** True for both {@link PlanAbortedError} and the `AbortError` a cancelled `fetch` rejects
 *  with, so a caller can test one thing instead of two. */
export function isPlanAborted(e) {
    if (e instanceof PlanAbortedError)
        return true;
    return typeof e === "object" && e !== null && "name" in e &&
        e.name === "AbortError";
}
function rowFields(layer) {
    return {
        rowStart: requireField(layer, "row_start", "number"),
        rowCount: requireField(layer, "row_count", "number"),
    };
}
/**
 * The manifest's geometry nesting depth (0 Point .. 3 MultiPolygon; see docs/FORMAT.md
 * "Output encoding") is fixed per dataset, but GPQM3 does not write it anywhere in the
 * manifest itself (confirmed against docs/FORMAT.md: the header's `kind` key only
 * distinguishes feature-grain from vertex-grain, not how deeply the latter nests). The
 * one place it IS observable is the shape of what a fetch actually returns: a
 * {@link FeatureBatch}'s `offsets.length` -- built by whichever Parquet reader the
 * caller supplies -- already tells you (0 offsets arrays means Point, 1 LineString, 2
 * Polygon, 3 MultiPolygon; see `geoarrow.ts`'s module docstring). So this is validated,
 * not merely cast: an out-of-range length is a caller bug worth failing loudly on rather
 * than silently mis-building a geometry column.
 */
function inferDepth(offsetsLength) {
    if (offsetsLength === 0 || offsetsLength === 1 || offsetsLength === 2 || offsetsLength === 3) {
        return offsetsLength;
    }
    throw new Error(`loadViewPlan: a fetched FeatureBatch has ${offsetsLength} offsets levels, which is not a ` +
        "valid GeoArrow nesting depth (expected 0 Point .. 3 MultiPolygon)");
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
export async function loadViewPlan(manifest, plan, depth, fetchRowGroup, signal) {
    // A plan can be hundreds of row-group reads (a statewide line view is ~160 groups x 3
    // column chunks). Panning or zooming supersedes it immediately, and without cancellation
    // every one of those reads still runs to completion, holding connections and buffers --
    // a few seconds of zooming can exhaust the tab. Checking before each fetch is dispatched
    // stops the remaining groups being asked for at all, and forwarding `signal` to the
    // fetcher lets already-issued reads be cancelled too.
    const abortIfCancelled = () => {
        if (signal?.aborted)
            throw new PlanAbortedError();
    };
    abortIfCancelled();
    const out = [];
    for (const { level, groups } of plan.picked) {
        if (groups.length === 0)
            continue;
        // Non-null: level comes from plan.picked, built in query.ts from
        // manifest.layers[level] directly, so it is always a valid index.
        const layer = manifest.layers[level];
        const { rowStart, rowCount } = rowFields(layer);
        // `Promise.all` preserves argument order, so `parts` is in `groups` order however the
        // fetches interleave -- that is what makes the concatenation deterministic.
        let parts;
        try {
            parts = await Promise.all(groups.map(async (i) => {
                // Non-null: callers pass row-group indices that are valid for this layer, i.e.
                // within [0, rowStart.length) === [0, rowCount.length).
                const start = rowStart[i];
                const end = start + rowCount[i];
                abortIfCancelled();
                const rows = await fetchRowGroup(signal ? { level, start, end, signal } : { level, start, end });
                return selectLevel(rows, level);
            }));
        }
        catch (e) {
            // An abort trumps whatever a cancelled read happened to reject with: a fetcher may
            // surface a torn-off range read as some reader-internal failure rather than an
            // `AbortError`, and the caller must still be able to drop a superseded plan silently
            // (see `isPlanAborted`) instead of reporting it as a real error.
            abortIfCancelled();
            throw e;
        }
        abortIfCancelled();
        // `parts` is non-empty: `groups` was checked above, and there is now one part per group.
        const merged = concatFeatureBatches(parts);
        const mergedDepth = depth ?? inferDepth(merged.offsets.length);
        out.push({ level, batch: buildRecordBatch(mergedDepth, merged) });
    }
    return out;
}
//# sourceMappingURL=view-plan.js.map