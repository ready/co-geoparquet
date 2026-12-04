/**
 * @ready.net/co-geoparquet-layers — manifest decoder, viewport query planner and loaders.gl `DataSource` for GPQM3.
 *
 * See docs/FORMAT.md for the normative GPQM3 spec.
 */

export { VERSION } from "./version.js";

export { SCALE, MAX_LAT, ORDER, lonlatToXY, xyToLonLat } from "./mercator.js";
export type { GridXY, LonLat } from "./mercator.js";

export { depthForBox, hilbertRanges } from "./hilbert.js";
export type { HilbertRange, HilbertRangesOptions } from "./hilbert.js";

export { decodeManifest, geometrySpan, requireField, vertexErrSpan } from "./manifest.js";
export { toSafeNumber } from "./manifest.js";
export type {
  GeometrySpan,
  Manifest,
  ManifestHeader,
  ManifestLayer,
  ManifestMagic,
  ManifestFieldArray,
  FieldRepresentation,
  ParquetSchemaElement,
} from "./manifest.js";

export { readManifest } from "./io.js";

// The loaders.gl v5 `DataSource`. `source.ts` imports no Parquet reader statically (the
// manifest path reaches `hyparquet.ts`, the plain path `plain.ts`, both through dynamic
// imports), so this is safe in the barrel.
export {
  COGeoParquetSource,
  COGeoParquetSourceLoader,
  DEFAULT_BUDGET,
  createCOGeoParquetSource,
} from "./source.js";
export type { COGeoParquetExplain, COGeoParquetReadOptions, COGeoParquetSourceOptions, ManifestReader } from "./source.js";

// The range-fetch stack (`buffer.ts`), which imports nothing at all -- no Parquet reader,
// no deck.gl, no Arrow -- so it is safe in this barrel and usable on its own by anything
// that reads a cloud object over HTTP ranges. `ObjectChangedError` in particular belongs
// here: an app that shows "the dataset changed, reload" has to be able to name the error,
// and doing so must not cost it a hyparquet dependency.
export {
  DEFAULT_CONCURRENCY,
  DEFAULT_RUN_BYTES,
  DEFAULT_WHOLE_FILE_BYTES,
  ObjectChangedError,
  coalescedBuffer,
  createFetchStats,
  evictingCache,
  isAbort,
  limiter,
  planSpans,
  planSpansFromRanges,
  probeExists,
  probeObject,
  rangeBuffer,
  spanBuffer,
} from "./buffer.js";
export type {
  AsyncBuffer,
  Awaitable,
  CoalescedBuffer,
  ColumnChunk,
  ColumnChunkMetaData,
  EtagEnforcement,
  FetchLike,
  FetchStats,
  ForeignAbortOptions,
  FooterMetadata,
  IfMatchMode,
  ObjectPin,
  ObjectPresence,
  RangeBufferOptions,
  RowGroupFooter,
  SignalSource,
  Span,
} from "./buffer.js";

// `hyparquet.ts` is deliberately NOT re-exported here (its subpath is deprecated): it is one of the two modules in
// this package with a Parquet-reading dependency, and the whole point of its separate
// `@ready.net/co-geoparquet-layers/hyparquet` export path is that importing anything from "@ready.net/co-geoparquet-layers"
// must not require `hyparquet`/`hyparquet-compressors` to be installed (they are optional
// peer dependencies). See that module's own docstring.
//
// `plain.ts` (`@ready.net/co-geoparquet-layers/plain`, also deprecated) is out for the same reason and the other Parquet
// reader: it statically imports `@loaders.gl/tables`, an optional peer, and it exists
// only for a manifest-LESS file -- so a consumer who only ever opens real artifacts must
// not be made to install it. `layers.ts` reaches it through a dynamic import on the plain
// path alone, exactly as it reaches `hyparquet.ts`. `UnsupportedGeoParquetError`, which is
// the one thing from that path an app has to be able to NAME, lives in `layer-support.ts`
// and IS exported below.

export { coveredFraction, rowGroupsForRanges, planView, DEFAULT_MAX_DILATION } from "./query.js";

// Cancellation surface: a consumer driving `loadViewPlan` itself needs these to tell a
// superseded plan apart from a real failure. `COGeoParquetLayer` handles it internally.
export { ForeignAbortError, PlanAbortedError, isPlanAborted } from "./view-plan.js";
export type { RowGroupFetcher, DrawableRowGroup, LevelBatch, RowGroupBatch, SimplifyOptions } from "./view-plan.js";
export type { Bbox, PlannedLevel, PlanViewOptions, ViewPlan } from "./query.js";

// `geoarrow.ts` and `view-plan.ts` are deliberately NOT re-exported from this barrel.
// They carry this package's Arrow-building and viewport-plan-to-fetch plumbing, but that
// plumbing is an implementation detail of `layers.ts`'s `COGeoParquetLayer` -- a deck.gl
// consumer never needs to think in terms of "geometry nesting depth" or build a
// `RecordBatch` by hand, only to pass a `source` to the
// layer and let it pick the right sublayer from what the data actually contains. Their
// tests import them directly (e.g. "../src/geoarrow.js"), as does `layers.ts`.
// `qMinForZoom`/`simplifyBatch`/`VERTEX_ERR_KEEP` stay behind that line
// too: a `COGeoParquetLayer` consumer says `simplify: 1` and reads the threshold back off
// `onLodLoad`'s `qMin`.

// `COGeoParquetLayer` (layers.ts) is deliberately NOT re-exported from this barrel either,
// for a second, independent reason: importing it pulls in
// `@geoarrow/deck.gl-geoarrow`'s compiled output, whose `dist/layers/a5-layer.js` imports
// "../utils/picking" with no `.js` extension -- invalid under plain Node ESM resolution
// (works fine under a bundler's more lenient resolver, e.g. webpack/esbuild/vite, which is
// presumably why it shipped). Re-exporting it here would make importing ANYTHING from
// "@ready.net/co-geoparquet-layers" fail under plain `node --test`/ts-node, for consumers who never even
// construct a `COGeoParquetLayer`. Import it directly from "./layers.js" instead, in a
// bundler context (exactly how a real deck.gl app already consumes deck.gl's own layers).
export { resolveParquetUrl } from "./layer-support.js";
// Accepting a bare `.parquet` URL: the companion-manifest convention, the probe that
// applies it, and the two failures a consuming app has to be able to NAME rather than just
// print. `MissingManifestError` in particular belongs in this barrel for the same reason
// `ObjectChangedError` does: an app that offers "build a manifest, or read the whole file"
// has to identify the error to offer it, and identifying it must not cost a
// `@geoarrow/deck.gl-geoarrow` dependency (which importing `layers.ts` would).
export {
  MissingManifestError,
  UnsupportedGeoParquetError,
  companionManifestUrl,
  planParquetSource,
  plainManifest,
  plainPlan,
} from "./layer-support.js";
export type {
  COGeoParquetColumn,
  COGeoParquetFetchStats,
  COGeoParquetLoadStats,
  GeometrySource,
  MissingManifestMode,
  ParquetSourcePlan,
} from "./layer-support.js";
