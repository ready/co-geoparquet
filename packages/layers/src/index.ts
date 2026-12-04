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
// manifest path reaches `loaders-reader.ts`, the plain path `plain.ts`, both through dynamic
// imports), so this is safe in the barrel.
export {
  COGeoParquetSource,
  COGeoParquetSourceLoader,
  DEFAULT_BUDGET,
  createCOGeoParquetSource,
} from "./source.js";
export type { COGeoParquetExplain, COGeoParquetReadOptions, COGeoParquetSourceOptions } from "./source.js";

// The wire helpers (`net.ts`), which import nothing at all -- no Parquet reader, no
// deck.gl, no Arrow -- so they are safe in this barrel. `ObjectChangedError` in particular
// belongs here: an app that shows "the dataset changed, reload" has to be able to name the
// error, and doing so must not cost it a Parquet reader.
export {
  DEFAULT_CONCURRENCY,
  ObjectChangedError,
  createFetchStats,
  isAbort,
  limiter,
  probeExists,
} from "./net.js";
export type {
  EtagEnforcement,
  FetchLike,
  FetchStats,
  ObjectPresence,
} from "./net.js";

// `loaders-reader.ts` and `plain.ts` (`@ready.net/co-geoparquet-layers/plain`, deprecated) are
// deliberately NOT re-exported here: they statically import `@loaders.gl/tables`, and
// `source.ts` reaches them through dynamic imports so that importing this barrel loads no
// Parquet reader. `UnsupportedGeoParquetError`, the one thing from the plain path an app has
// to be able to NAME, lives in `layer-support.ts` and IS exported below.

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
