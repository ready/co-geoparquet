import { requireField } from "./manifest.js";
import { buildRecordBatch, concatFeatureBatches, selectLevel } from "./geoarrow.js";
/** Coalesce a layer's selected row-group indices into contiguous row runs, given the
 *  layer's `row_start`/`row_count` fields. Pure and depth-independent; exported so the
 *  coalescing behavior (the main source of "N row groups but should be fewer HTTP
 *  requests" bugs) can be tested on its own. */
export function runsForGroups(rowStart, rowCount, groups) {
    const runs = [];
    for (const i of groups) {
        // Non-null: callers pass row-group indices that are valid for this layer, i.e.
        // within [0, rowStart.length) === [0, rowCount.length).
        const start = rowStart[i];
        const count = rowCount[i];
        const end = start + count;
        const last = runs[runs.length - 1];
        if (last !== undefined && last.end === start) {
            runs[runs.length - 1] = { start: last.start, end, rowGroupIndices: [...last.rowGroupIndices, i] };
        }
        else {
            runs.push({ start, end, rowGroupIndices: [i] });
        }
    }
    return runs;
}
function rowFields(layer) {
    return {
        rowStart: requireField(layer, "row_start", "number"),
        rowCount: requireField(layer, "row_count", "number"),
    };
}
/**
 * Turn a `ViewPlan` (from `planView`) into the per-level Arrow RecordBatches a
 * GeoArrow-consuming deck.gl layer draws. For each picked level: coalesce its selected
 * row groups into runs, fetch each run via `fetchRowGroup`, filter to rows actually at
 * that `lod_level` (cogp's own semantics -- see `geoarrow.ts`'s `selectLevel`), merge the
 * runs, and build one RecordBatch.
 *
 * `depth` is the manifest's geometry nesting depth (0 Point .. 3 MultiPolygon; see
 * docs/FORMAT.md "Output encoding") -- fixed per dataset, so it is a parameter rather
 * than something inferred per row group.
 */
export async function loadViewPlan(manifest, plan, depth, fetchRowGroup) {
    const out = [];
    for (const { level, groups } of plan.picked) {
        if (groups.length === 0)
            continue;
        // Non-null: level comes from plan.picked, built in query.ts from
        // manifest.layers[level] directly, so it is always a valid index.
        const layer = manifest.layers[level];
        const { rowStart, rowCount } = rowFields(layer);
        const runs = runsForGroups(rowStart, rowCount, groups);
        const parts = [];
        for (const run of runs) {
            const rows = await fetchRowGroup({ level, start: run.start, end: run.end });
            parts.push(selectLevel(rows, level));
        }
        if (parts.length === 0)
            continue;
        const merged = concatFeatureBatches(parts);
        out.push({ level, batch: buildRecordBatch(depth, merged) });
    }
    return out;
}
//# sourceMappingURL=view-plan.js.map