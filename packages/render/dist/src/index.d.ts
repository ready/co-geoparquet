/**
 * @cogp/render — manifest decoder and viewport query planner for GPQM3.
 *
 * TypeScript port of `viewer/gpq.js` (frozen reference, geoparquet-tiling repo). See
 * docs/FORMAT.md for the normative GPQM3 spec.
 */
export declare const VERSION: "0.1.0";
export { SCALE, MAX_LAT, ORDER, lonlatToXY, xyToLonLat } from "./mercator.js";
export type { GridXY, LonLat } from "./mercator.js";
export { depthForBox, hilbertRanges } from "./hilbert.js";
export type { HilbertRange, HilbertRangesOptions } from "./hilbert.js";
export { decodeManifest, geometrySpan, requireField, vertexErrSpan } from "./manifest.js";
export { toSafeNumber } from "./manifest.js";
export type { GeometrySpan, Manifest, ManifestHeader, ManifestLayer, ManifestMagic, ManifestFieldArray, FieldRepresentation, ParquetSchemaElement, } from "./manifest.js";
export { readManifest } from "./io.js";
export { DEFAULT_CONCURRENCY, DEFAULT_RUN_BYTES, DEFAULT_WHOLE_FILE_BYTES, ObjectChangedError, coalescedBuffer, createFetchStats, evictingCache, isAbort, limiter, planSpans, planSpansFromRanges, probeExists, probeObject, rangeBuffer, spanBuffer, } from "./buffer.js";
export type { AsyncBuffer, Awaitable, CoalescedBuffer, ColumnChunk, ColumnChunkMetaData, EtagEnforcement, FetchLike, FetchStats, ForeignAbortOptions, FooterMetadata, IfMatchMode, ObjectPin, ObjectPresence, RangeBufferOptions, RowGroupFooter, SignalSource, Span, } from "./buffer.js";
export { coveredFraction, rowGroupsForRanges, planView } from "./query.js";
export { ForeignAbortError, PlanAbortedError, isPlanAborted } from "./view-plan.js";
export type { RowGroupFetcher, DrawableRowGroup, LevelBatch, RowGroupBatch, SimplifyOptions } from "./view-plan.js";
export type { Bbox, PlannedLevel, ViewPlan } from "./query.js";
export { resolveParquetUrl } from "./layer-support.js";
export { MissingManifestError, UnsupportedGeoParquetError, companionManifestUrl, planParquetSource, plainManifest, plainPlan, } from "./layer-support.js";
export type { COGeoParquetColumn, COGeoParquetFetchStats, COGeoParquetFetcher, COGeoParquetSource, COGeoParquetLoadStats, GeometrySource, ManifestSource, MissingManifestMode, ParquetSourcePlan, } from "./layer-support.js";
//# sourceMappingURL=index.d.ts.map