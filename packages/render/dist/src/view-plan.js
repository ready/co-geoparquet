import { requireField } from "./manifest.js";
import { isAbort } from "./buffer.js";
import { buildRecordBatch, concatFeatureBatches, selectLevel, simplifyBatch } from "./geoarrow.js";
/** Thrown by {@link loadViewPlan} when its `signal` aborts. Distinguishable from a real
 *  failure so a caller can drop it silently: a superseded plan is expected, not an error. */
export class PlanAbortedError extends Error {
    name = "PlanAbortedError";
    constructor(message = "view plan aborted") {
        super(message);
    }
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
export class ForeignAbortError extends Error {
    name = "ForeignAbortError";
    constructor(cause) {
        super("a row group read was cancelled by something other than this view plan, whose own " +
            "signal is still live, so this view cannot be completed. The range-fetch stack " +
            "re-issues such a read once (see buffer.ts's `ForeignAbortOptions`); this one was " +
            "not re-issued, or was cancelled again -- reload the page to try again.", { cause });
    }
}
/** True for both {@link PlanAbortedError} and the `AbortError` a cancelled `fetch` rejects
 *  with, so a caller can test one thing instead of two. Deliberately FALSE for
 *  {@link ForeignAbortError}, which is a failure rather than this plan's cancellation. */
export function isPlanAborted(e) {
    if (e instanceof PlanAbortedError)
        return true;
    return typeof e === "object" && e !== null && "name" in e &&
        e.name === "AbortError";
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
export function buildRowGroupBatch(level, group, part, depth, { qMin = 0, lists } = {}) {
    const thinned = lists === undefined ? simplifyBatch(part, qMin) : simplifyBatch(part, qMin, lists);
    // Depth is inferred from the UNSIMPLIFIED part: thinning never changes the nesting depth
    // (it rebuilds every level and drops none), but reading it off the input keeps the answer
    // independent of whether anything was thinned at all.
    const partDepth = depth ?? inferDepth(part.offsets.length);
    return {
        level,
        group,
        rows: thinned.lodLevel.length,
        batch: buildRecordBatch(partDepth, thinned),
        part,
        verticesDecoded: part.x.length,
        verticesDrawn: thinned.x.length,
    };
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
    throw new Error(`view-plan: a fetched FeatureBatch has ${offsetsLength} offsets levels, which is not a ` +
        "valid GeoArrow nesting depth (expected 0 Point .. 3 MultiPolygon)");
}
/**
 * The shared fetch engine behind both entry points: dispatch every selected row group of
 * every picked level at once, and yield each one's filtered rows as it ARRIVES.
 *
 * Two deliberate choices, both of which the callers depend on:
 *
 * 1. Every fetch is dispatched before the first item is yielded, so the generator's
 *    consumption rate never gates the network. An async generator is otherwise pull-driven
 *    -- a consumer that spends a frame drawing between items would, if fetches were issued
 *    per pull, serialise a statewide plan behind its own render loop: 8 row groups for a
 *    California buildings view at the viewer's default budget, up to 512 at its unlimited
 *    one.
 *    Bounding concurrency stays the buffer layer's job (`buffer.ts`'s
 *    `limiter`/`rangeBuffer`, default 8), exactly as {@link loadViewPlan}'s docstring
 *    already argued.
 * 2. Levels are dispatched TOGETHER, not level by level. `loadViewPlan` used to await each
 *    level's `Promise.all` in turn, which meant L1's reads queued behind all of L0's; for
 *    progressive rendering that is the difference between "the finest detail appears last"
 *    and "the finest detail appears after everything coarser has finished downloading".
 *
 * Arrivals land in `queue` from the dispatch closures and are handed out FIFO, so the
 * yield order IS the arrival order. `wake` is how a waiting consumer learns of one; it is
 * also fired by `signal`'s own abort event, so a superseded plan ends promptly even if the
 * reads it is waiting on never settle (a torn-off range read may simply never resolve).
 */
async function* streamParts(manifest, plan, fetchRowGroup, signal) {
    if (signal?.aborted)
        throw new PlanAbortedError();
    const queue = [];
    let outstanding = 0;
    /** The first NON-abort rejection seen, boxed so `undefined` stays "no failure yet". */
    let failure;
    let wake;
    const notify = () => {
        const resume = wake;
        wake = undefined;
        resume?.();
    };
    const onAbort = () => { notify(); };
    signal?.addEventListener("abort", onAbort);
    // Set when the dispatch loop stopped early because the plan was superseded, so the
    // consumer below ends as an abort rather than as a complete (but truncated) stream.
    let abandoned = false;
    try {
        dispatch: for (const { level, groups } of plan.picked) {
            if (groups.length === 0)
                continue;
            // Non-null: level comes from plan.picked, built in query.ts from
            // manifest.layers[level] directly, so it is always a valid index.
            const layer = manifest.layers[level];
            const { rowStart, rowCount } = rowFields(layer);
            for (const group of groups) {
                // Checked before each dispatch, not once up front: a plan is hundreds of reads and
                // a view change lands while most of them are still unissued -- not issuing them is
                // worth far more than cancelling them afterwards (see `loadViewPlan`'s docstring).
                if (signal?.aborted) {
                    abandoned = true;
                    break dispatch;
                }
                // Non-null: callers pass row-group indices that are valid for this layer, i.e.
                // within [0, rowStart.length) === [0, rowCount.length).
                const start = rowStart[group];
                const end = start + rowCount[group];
                outstanding += 1;
                void (async () => {
                    try {
                        const rows = await fetchRowGroup(signal ? { level, start, end, signal } : { level, start, end });
                        queue.push({ level, group, part: selectLevel(rows, level) });
                    }
                    catch (e) {
                        // An abort trumps whatever a cancelled read happened to reject with: a fetcher
                        // may surface a torn-off range read as some reader-internal failure rather than
                        // an `AbortError`, and the caller must still be able to drop a superseded plan
                        // silently (see `isPlanAborted`) instead of reporting it as a real error.
                        //
                        // The converse also holds, and is the more dangerous half: a read that rejects
                        // AS an abort while this plan's signal is live was cancelled by something other
                        // than this plan (see {@link ForeignAbortError}), and passing it on as an abort
                        // is what let a superseded plan's cancellation kill the plan that replaced it,
                        // silently. It is a failure, and it is named as one.
                        if (!signal?.aborted && failure === undefined) {
                            failure = { error: isAbort(e) ? new ForeignAbortError(e) : e };
                        }
                    }
                    finally {
                        outstanding -= 1;
                        notify();
                    }
                })();
            }
        }
        for (;;) {
            if (signal?.aborted)
                throw new PlanAbortedError();
            // Failure before drain: a real error is worth surfacing while the view is still
            // loading rather than after an arbitrary number of arrivals have been drawn.
            if (failure !== undefined)
                throw failure.error;
            const next = queue.shift();
            if (next !== undefined) {
                yield next;
                continue;
            }
            if (outstanding === 0) {
                if (abandoned)
                    throw new PlanAbortedError();
                return;
            }
            await new Promise((resolve) => { wake = resolve; });
        }
    }
    finally {
        // Also runs when the consumer abandons the stream early (`break` out of a `for await`,
        // or a layer that was removed): the in-flight reads are `signal`'s to cancel, but this
        // listener must not outlive the generator.
        signal?.removeEventListener("abort", onAbort);
    }
}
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
export async function* streamViewPlan(manifest, plan, depth, fetchRowGroup, signal, simplify = {}) {
    for await (const { level, group, part } of streamParts(manifest, plan, fetchRowGroup, signal)) {
        yield buildRowGroupBatch(level, group, part, depth, simplify);
    }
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
export async function loadViewPlan(manifest, plan, depth, fetchRowGroup, signal, { qMin = 0, lists } = {}) {
    // Collect the arrival-ordered stream, then re-impose plan order. Two orderings matter and
    // they are not the same one: `streamParts` hands parts over as the network delivers them,
    // while a level's concatenation must follow `plan.picked[..].groups` -- ascending file
    // order -- so the result is identical whichever fetch resolves first. Keying by group and
    // reading the groups back in plan order is what re-imposes it. (Cancellation, and the
    // rule that a read rejecting after an abort is not an error, both live in `streamParts`;
    // an abort surfaces here as a `PlanAbortedError` thrown by the `for await`.)
    const parts = new Map();
    for await (const { level, group, part } of streamParts(manifest, plan, fetchRowGroup, signal)) {
        parts.set(`${level}:${group}`, part);
    }
    const out = [];
    for (const { level, groups } of plan.picked) {
        if (groups.length === 0)
            continue;
        const levelParts = groups.map((group) => {
            const part = parts.get(`${level}:${group}`);
            if (part === undefined) {
                // Unreachable: the stream yields every selected group exactly once or ends by
                // throwing. Checked rather than asserted because silently dropping a row group
                // would show up as missing geometry, not as an error.
                throw new Error(`loadViewPlan: no batch arrived for level ${level} row group ${group}`);
            }
            return part;
        });
        // `levelParts` is non-empty: `groups` was checked above, and there is one part per group.
        const merged = concatFeatureBatches(levelParts);
        const mergedDepth = depth ?? inferDepth(merged.offsets.length);
        // Thinning AFTER the concat, not per part: the two give the same vertex set (the
        // threshold is per-vertex and the concat only renumbers offsets), and doing it once
        // over the merged batch means one pass instead of one per row group.
        const thinned = lists === undefined
            ? simplifyBatch(merged, qMin) : simplifyBatch(merged, qMin, lists);
        out.push({ level, batch: buildRecordBatch(mergedDepth, thinned) });
    }
    return out;
}
//# sourceMappingURL=view-plan.js.map