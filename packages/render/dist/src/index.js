/**
 * @cogp/render — manifest decoder and viewport query planner for GPQM3.
 *
 * TypeScript port of `viewer/gpq.js` (frozen reference, geoparquet-tiling repo). See
 * docs/FORMAT.md for the normative GPQM3 spec.
 */
export const VERSION = "0.1.0";
export { SCALE, MAX_LAT, ORDER, lonlatToXY, xyToLonLat } from "./mercator.js";
export { depthForBox, hilbertRanges } from "./hilbert.js";
export { decodeManifest, requireField } from "./manifest.js";
export { toSafeNumber } from "./manifest.js";
export { readManifest } from "./io.js";
export { coveredFraction, rowGroupsForRanges, planView } from "./query.js";
// Cancellation surface: a consumer driving `loadViewPlan` itself needs these to tell a
// superseded plan apart from a real failure. `COGeoParquetLayer` handles it internally.
export { PlanAbortedError, isPlanAborted } from "./view-plan.js";
//# sourceMappingURL=index.js.map