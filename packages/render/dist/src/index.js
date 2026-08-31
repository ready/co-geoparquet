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
export { EXTENSION_NAME_BY_DEPTH, FAMILY_BY_DEPTH, buildLineStringGeometry, buildMultiPolygonGeometry, buildPointGeometry, buildPolygonGeometry, buildRecordBatch, concatFeatureBatches, selectLevel, } from "./geoarrow.js";
export { loadViewPlan, runsForGroups } from "./view-plan.js";
// `layerForDepth` (layers.ts) is deliberately NOT re-exported from this barrel: importing
// it pulls in `@geoarrow/deck.gl-geoarrow`'s compiled output, whose `dist/layers/a5-layer.js`
// imports "../utils/picking" with no `.js` extension -- invalid under plain Node ESM
// resolution (works fine under a bundler's more lenient resolver, e.g. webpack/esbuild/vite,
// which is presumably why it shipped). Re-exporting it here would make importing ANYTHING
// from "@cogp/render" fail under plain `node --test`/ts-node, for consumers who never even
// use `layerForDepth`. Import it directly from "./layers.js" instead, in a bundler context.
//# sourceMappingURL=index.js.map