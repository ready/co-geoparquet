/**
 * `COGeoParquetLayer` -- a real, pluggable deck.gl `CompositeLayer` for streaming a
 * Hilbert-ordered, LOD-manifested GeoParquet artifact.
 *
 * One plan per viewport, not one per tile -- and an actual `Layer` subclass rather than a
 * factory function keyed on an internal geometry-depth number:
 *
 *   deckgl.setProps({ layers: [ new COGeoParquetLayer({ id, manifestUrl, fetchRowGroup,
 *                                                        pointProps: {...} }) ] })
 *
 * A caller composes it like any other deck.gl layer -- passes props, drops it in
 * `layers: [...]`, lets deck.gl own its lifecycle, picking, and update diffing -- rather
 * than re-invoking a factory on every render. It also never surfaces this package's
 * internal 0-3 "geometry nesting depth" concept: `updateState`/`_load` below fetch the
 * current view's row groups via the caller-supplied `fetchRowGroup`, and `renderLayers`
 * picks a sublayer purely from what the fetched data turned out to contain (its
 * `ARROW:extension:name`, via `layer-support.ts`'s `familyForRecordBatch`) -- not from
 * any prop the caller had to know or set.
 *
 * ## Where the bytes come from, and the two ways to say so
 *
 * `fetchRowGroup` stays an injected prop (exactly as `view-plan.ts` requires): a caller
 * with parquet-wasm, DuckDB-WASM or a server-side decoder passes their own, and this
 * package's core has no Parquet dependency.
 *
 * But that is a bad DEFAULT, because it would make the layer unusable out of the box: the
 * byte probe, range coalescing, the byte cache, the concurrency gate, abortable reads, the
 * hyparquet decode and the per-row-group decode cache would all have to be rebuilt by every
 * consumer, and none of it is application-specific. So when `fetchRowGroup` is NOT supplied,
 * this layer resolves the companion Parquet URL from the manifest's own `parquet` header
 * field (`layer-support.ts`'s `resolveParquetUrl`) and builds the default hyparquet-backed
 * fetcher itself -- reported back through `onFetcher` so an app can still frame the
 * artifact and show wire stats.
 *
 * That default path reaches `hyparquet.ts` through a **dynamic** `import()`, not a static
 * one. A static import would put `hyparquet` + `hyparquet-compressors` in this module's
 * dependency graph unconditionally, so every consumer -- including the ones who brought
 * their own reader precisely to avoid it -- would have to install them. Dynamic, the
 * import is evaluated only on the code path that needs it, which is what lets them stay
 * OPTIONAL peer dependencies (see package.json's `peerDependenciesMeta`). In a browser it
 * resolves as a relative URL (`./hyparquet.js` next to this module's compiled output), so
 * the page's import map must be able to resolve THAT module's own bare `hyparquet` /
 * `hyparquet-compressors` specifiers.
 *
 * ## Naming the artifact, and what happens when it isn't one
 *
 * Three props can name what to draw, and exactly one of them must: `manifestUrl`,
 * `manifest`, or -- the one a user who was simply handed a link actually has --
 * `parquetUrl`. Given only a Parquet URL, the layer looks for the companion manifest beside
 * it (`buildings.parquet` -> `buildings.gpqm`, the pair `co-geoparquet build` writes) with a
 * one-byte Range GET. Found, the read proceeds exactly as if that URL had been passed as
 * `manifestUrl`.
 *
 * Not found, `missingManifest` decides between the only two honest answers. `"plain"` (the
 * default) reads the file as ordinary GeoParquet -- whole file, every row group, no LOD
 * ladder and no viewport planning -- which is how a bare `.parquet` gets drawn at all, and
 * which for a large file means downloading all of it. `"error"` raises
 * `MissingManifestError` through `onError` instead, naming what was probed and how to build
 * one, for a caller who would rather hear about it than work around it.
 *
 * That path does NOT go through this package's read stack: a manifest-less file has nothing
 * to plan byte ranges from, so it is read on the route every other GeoArrow tool uses --
 * parquet-wasm straight to Arrow record batches (`plain.ts`, an optional peer dependency
 * reached through its own dynamic import). What the two paths still share is the shape of
 * what arrives: one drawable row group at a time, in arrival order, so the per-row-group
 * sublayers, the `(level, group)` key arithmetic and the synthetic constant plan
 * (`layer-support.ts`'s `plainManifest`/`plainPlan`) are the same code. See the
 * `missingManifest` prop's own docstring for what plain mode structurally does not have.
 *
 * ## Choosing the sublayer
 *
 * `renderLayers` picks from a built-in family -> class table (Scatterplot / Path /
 * Polygon), which covers the common case and nothing more. The `sublayer` prop replaces
 * that table entirely: `(family, props) => Layer | null`, so a consumer can draw
 * `GeoArrowSolidPolygonLayer`, a heatmap, an extruded column layer, or nothing at all,
 * per geometry family, without giving up progressive per-row-group rendering.
 *
 * ## Why this file is not testable under `node --test`, and not in the public barrel
 *
 * Two independent reasons:
 *
 * 1. `@geoarrow/deck.gl-geoarrow`'s published ESM build (0.4.1, still present in 0.4.2) has a real bug: its
 *    `dist/layers/a5-layer.js` (transitively pulled in by importing anything from the
 *    package's barrel `dist/index.js`, since that barrel re-exports every layer
 *    including `GeoArrowA5Layer`, and the package has no other export path -- see its
 *    `package.json`'s `exports` map) does `import { getPickingInfo } from
 *    "../utils/picking"` with no `.js` extension. That is invalid under plain Node ESM
 *    resolution (`ERR_MODULE_NOT_FOUND`), though it presumably works under a bundler's
 *    more lenient resolver (webpack/esbuild/vite), which is likely why it shipped
 *    unnoticed. This file imports that package, so importing THIS file breaks under
 *    plain Node the same way. That is why
 *    `index.ts`'s main barrel does not re-export `COGeoParquetLayer` either: a consumer
 *    imports it directly from `"@ready.net/co-geoparquet-layers/dist/layers.js"` (or the package's `layers`
 *    subpath, once bundled), in a bundler context -- exactly how a real deck.gl app
 *    already consumes deck.gl's own layers, none of which are re-exported through some
 *    unrelated barrel.
 * 2. Constructing a deck.gl `Layer` and driving it through `initializeState` /
 *    `updateState` / `renderLayers` outside a real `LayerManager` (i.e. outside an
 *    actual `Deck`/`DeckGL` instance with a WebGL context) is not something `node --test`
 *    can exercise meaningfully. The pure logic this class leans on --
 *    prop validation, viewport-bounds-to-`Bbox` conversion, and sublayer-family
 *    selection -- is split into `layer-support.ts` and IS unit tested there, directly
 *    (see that module's docstring for why it's safe to import under plain Node).
 */
import { CompositeLayer } from "@deck.gl/core";
import type { CompositeLayerProps, DefaultProps, Layer, LayersList, UpdateParameters } from "@deck.gl/core";
import { GeoArrowPathLayer, GeoArrowPolygonLayer, GeoArrowScatterplotLayer } from "@geoarrow/deck.gl-geoarrow";
import type { GeoArrowPathLayerProps, GeoArrowPolygonLayerProps, GeoArrowScatterplotLayerProps } from "@geoarrow/deck.gl-geoarrow";
import type { RecordBatch } from "apache-arrow";

import type { Manifest } from "./manifest.js";
import { featureCapGuard } from "./manifest.js";
import { readManifest } from "./io.js";
import type { Bbox, ViewPlan } from "./query.js";
import { planView } from "./query.js";
import type { GeometryFamily, VertexListKind } from "./geoarrow.js";
import { qMinForZoom, thinningLicensed, vertexListKindFromTypes } from "./geoarrow.js";
import type { DrawableRowGroup, RowGroupFetcher, SimplifyOptions } from "./view-plan.js";
import { buildRowGroupBatch, streamViewPlan } from "./view-plan.js";
import type { COGeoParquetLoadStats, COGeoParquetSource, MissingManifestMode } from "./layer-support.js";
import { assertRenderableEncoding, familyForRecordBatch, planKeys, planParquetSource, plainManifest, plainModeNotice, plainPlan, resolveManifestSource, resolveParquetUrl, retainKeys, rowGroupKey, viewportBoundsToBbox } from "./layer-support.js";

/** Info handed to `onPlan`, right after `planView` runs for the current viewport and
 *  before any fetch. */
export interface COGeoParquetPlanInfo {
  readonly bbox: Bbox;
  readonly plan: ViewPlan;
  readonly manifest: Manifest;
}

/** Props unique to `COGeoParquetLayer`, before deck.gl's default-prop merge folds in
 *  `CompositeLayerProps` and applies `defaultProps` below. See the class docstring for
 *  how a consumer is expected to use these. */
type _COGeoParquetLayerProps = {
  /** Manifest URL, fetched once via `io.ts`'s `readManifest` (gzip-decoded) when the
   *  layer initializes. Exactly one of `manifestUrl` / `manifest` / `parquetUrl` must
   *  name the artifact; `manifestUrl` and `manifest` together, or none of the three,
   *  throws (see `layer-support.ts`'s `resolveManifestSource`). Like a manifest URL
   *  passed to any tile-style layer, this is read once at construction -- give the layer
   *  a new `id` to force a re-fetch if it changes. */
  manifestUrl?: string | null;
  /** A manifest the caller has already fetched and decoded -- for tests, SSR, or
   *  sharing one fetch across multiple layers/views. Exactly one of `manifestUrl` /
   *  `manifest` / `parquetUrl` must name the artifact. */
  manifest?: Manifest | null;
  /**
   * Turn one selected ROW GROUP's row range into decoded feature columns.
   *
   * OPTIONAL: left unset, the layer builds the default hyparquet-backed fetcher over the
   * companion Parquet named by the manifest (see the module docstring, and `parquetUrl` /
   * `concurrency` / `cacheBytes` / `onFetcher` below). Supply it to use a different
   * Parquet reader, to share one fetcher across several layers, or to read from somewhere
   * that is not an HTTP range-served object at all.
   *
   * The same function is reused across every view change; if re-fetching identical row
   * ranges on every pan/zoom is undesirable, the caller's own function is the place to
   * memoize -- and `{level, start, end}` is a row group's own identity, unaffected by the
   * viewport that selected it, so it works directly as the cache key. (The default
   * fetcher does exactly that, bounded by bytes.)
   *
   * Read once, when the layer initializes: give the layer a new `id` to change it.
   */
  fetchRowGroup?: RowGroupFetcher | null;
  /**
   * A Parquet URL -- which means one of two things depending on whether a manifest was
   * named as well, and both are supported (see `layer-support.ts`'s
   * `resolveManifestSource`).
   *
   * **Alone**, it is how a caller points this layer at a file they were simply handed: no
   * manifest URL, no manifest. The layer then looks for the companion manifest BESIDE the
   * file -- the same URL with its final `.parquet` (or `.parq`/`.pq`, case-insensitively)
   * replaced by `.gpqm`, which is the pair `co-geoparquet build` writes
   * (`layer-support.ts`'s `companionManifestUrl`) -- with a one-byte Range GET. If it is
   * there, everything proceeds exactly as if `manifestUrl` had named it, and the manifest's
   * own `parquet` header field is ignored in favour of the URL the caller gave (so a
   * mirrored or signed Parquet URL works without rewriting the manifest);
   * `onFetcher`'s `stats().manifestUrl` records which manifest was found. If it is NOT
   * there, see `missingManifest`.
   *
   * **Beside `manifestUrl` or `manifest`**, it is the companion-Parquet override for the
   * default fetcher. Normally unnecessary -- the
   * companion is resolved from the manifest's own `parquet` header field relative to
   * `manifestUrl` -- but required when the manifest is supplied inline with no
   * `manifestUrl`, or when the Parquet lives somewhere the manifest does not name.
   *
   * Ignored when `fetchRowGroup` is supplied, EXCEPT as the artifact-naming prop above (the
   * companion-manifest probe still happens, since that is where the manifest comes from).
   */
  parquetUrl?: string | null;
  /**
   * What to do when `parquetUrl` was given alone and there is no manifest beside the file.
   * Default `"plain"`.
   *
   * `"plain"` (the default): read the file as ORDINARY GeoParquet -- the whole thing, on the standard
   * GeoArrow route (**parquet-wasm** -> Arrow record batches -> these same per-row-group
   * GeoArrow sublayers; see `plain.ts`, whose `parquet-wasm` peer dependency is optional and
   * dynamically imported only here). One read per row group, `{offset, limit}`-selected so
   * the file crosses the wire exactly once, each yielding one Arrow batch drawn as it
   * arrives. `stats().source` is `"plain"`.
   *
   * What that mode gives, and what it structurally does not have -- each because there is no
   * manifest, not because it was skipped:
   *
   *   - **every column comes along**, so an attribute picker works with no footer step at
   *     all (`schema()` answers from metadata already in hand) and `columns` is IGNORED --
   *     there is nothing to select from;
   *   - **no plan**: no LOD ladder and no viewport selection, so `onPlan` is never called,
   *     `budget`/`maxRanges` do nothing, and `onLodLoad` reports level 0 and every row
   *     group;
   *   - **no `vertex_err`, so `simplify` is a no-op** -- the column's quantisation is
   *     declared by a manifest header and nothing else, so a manifest-less file has nothing
   *     that would license thresholding one (see `simplify`). `onLodLoad`'s `qMin` is `0`
   *     and `verticesDrawn === verticesDecoded`;
   *   - **no ETag pin**: parquet-wasm owns its own fetches, so there is no request to attach
   *     `If-Match` to. `stats().etagEnforcement` is `"unpinned"`, and a file replaced on the
   *     server mid-read would be read as a mix of versions, undetected;
   *   - **`fetchRowGroup` is ignored**: a caller-supplied fetcher reads a manifest's plan,
   *     and there is no plan to read.
   *
   * `"error"` (opt-in): fail with a `MissingManifestError` (routed through `onError`,
   * leaving the layer empty), naming the URL that was probed, the status the probe got, and
   * how to build a manifest. No whole-file download is started. This is the mode for a
   * pipeline where every `.parquet` is supposed to have been built into an artifact, and a
   * missing manifest means something upstream went wrong rather than a file to read anyway.
   *
   * The trade-off, stated plainly: the file is downloaded in its entirety on the first
   * load, regardless of where the camera is. This is the DEFAULT for a bare `.parquet`, so
   * that a plain GeoParquet shows up at all rather than failing -- which is what a user who
   * was handed a `.parquet` link needs -- and it is not a substitute for building an
   * artifact. For anything that does not comfortably fit in a browser tab,
   * `co-geoparquet build <input> <output>` is the answer, and the layer says so both in the
   * notice it prints here and in the `"error"` case's message. A caller who would rather
   * hear about a missing manifest than work around it passes `"error"`.
   *
   * A file whose geometry these layers cannot draw fails either way: no GeoParquet `geo`
   * metadata, or WKB geometry, throws `UnsupportedGeoParquetError` (they render
   * GeoArrow-native geometry only) BEFORE any row group is fetched. All six GeoArrow
   * encodings are accepted here, `multipoint` and `multilinestring` included, which a co-geoparquet
   * artifact never carries.
   */
  missingManifest?: MissingManifestMode;
  /** Range reads in flight at once, for the default fetcher; `null` uses `buffer.ts`'s
   *  default of 8, which is tuned for HTTP/1.1's ~6 connections per origin. Behind an
   *  HTTP/2 CDN this gate becomes the only limiter and 16-32 is the range to try. */
  concurrency?: number | null;
  /** Decode-cache budget in bytes for the default fetcher; `null` uses its default of
   *  192 MiB. Bounded by bytes, not entries, because row-group sizes vary by two orders
   *  of magnitude. */
  cacheBytes?: number | null;
  /**
   * Passthrough ATTRIBUTE columns to carry through to every row group's Arrow batch, so a
   * `sublayer` accessor can style by the data -- e.g. `["class", "height"]`. Geometry is
   * implicit, and so is the LOD level (every batch carries it, from the manifest layer the
   * row group was found in -- the `lod_level` COLUMN is opt-in in the artifact and never
   * needed here). `null` (the default) reads geometry alone,
   * which is also the only configuration that can read a manifest layout 0.2 artifact
   * WITHOUT its Parquet footer (attribute chunks are only locatable from the footer).
   *
   * The columns arrive as extra fields on the `RecordBatch` a sublayer receives as `data`,
   * so an accessor reads one as `data.data.getChild("height").get(index)`. Names must be
   * top-level columns of the companion Parquet -- `onFetcher`'s `schema()` lists them --
   * and nested ones (a struct, a list) are refused.
   *
   * Read once, when the layer initializes, because it decides how the fetcher reads: give
   * the layer a new `id` to change it. Ignored when `fetchRowGroup` is supplied, and ignored
   * outright on the plain-GeoParquet path (`missingManifest: "plain"`), where every column
   * is carried regardless -- the table IS the file, so there is nothing to select and no
   * footer to locate anything in. A consumer recolouring by another attribute there needs
   * neither a new `id` nor a refetch.
   */
  columns?: string[] | null;
  /**
   * Screen-space geometry tolerance in PIXELS, or `false` for none. Default `1`.
   *
   * On an artifact built with `--vertex-err` this thins every row group's geometry to the
   * Douglas-Peucker vertex set at the current zoom: a vertex whose stored importance is
   * below `qMinForZoom(zoom, simplify)` deviates from the line by less than `simplify`
   * pixels, so dropping it changes nothing anyone can see. A dense view of detailed
   * geometry draws the same picture from a fraction of the vertices, and the saving is on
   * the GPU and in Arrow construction, not on the wire -- the column is fetched either way,
   * inside the geometry's own widened range.
   *
   * It thins vertices and NEVER removes a feature: the LOD ladder decides which features are
   * drawn, and a tolerance is not entitled to un-choose them, so a ring the threshold would
   * flatten collapses to a minimal 4-vertex quad instead of disappearing (see
   * `geoarrow.ts`'s `simplifyBatch`). Zooming out therefore makes the picture cheaper, never
   * emptier.
   *
   * The one exception is an artifact whose header declares `vertex_err.feature_cap` with
   * `level_codes` (a `--selector stroke` build): there the codes ARE the selection, so a line
   * whose importance is below the threshold is hidden outright, and a level whose every
   * feature is below it is not fetched (`query.ts`'s `planView`). Layer 0 is exempt from both, so the
   * coarsest view still never goes blank.
   *
   * Silently a NO-OP on an artifact without the column, which is most of them: nothing
   * fails, no extra request is made, and every decoded vertex is drawn. That is why the
   * default is on rather than off -- an artifact that paid for the column should use it
   * without the caller having to know it did.
   *
   * A NO-OP on the plain-GeoParquet path too (`missingManifest: "plain"`), and for a reason
   * worth stating rather than shrugging at: what makes `vertex_err` interpretable is the
   * MANIFEST HEADER declaring its quantisation (`{"encoding": "log2x8"}`), so a file with no
   * manifest has nothing that says its values -- if it happens to have a column of that
   * name at all -- are deviations this reader may threshold. Thresholding bytes on an
   * unstated scale would drop real geometry at a tolerance nobody chose, so the column is
   * not read and the derived threshold is pinned at `0`: `onLodLoad` reports `qMin: 0` and
   * `verticesDrawn === verticesDecoded`, whatever this prop says.
   *
   * `false`, `0`, or any non-positive number draws every decoded vertex. It is a pure
   * RENDER-side switch: the column is read
   * whenever the artifact advertises it, whatever this says, so toggling costs an Arrow
   * rebuild from the decode cache and never a refetch or a new layer `id`. Moving the camera
   * far enough to change the derived threshold does the same. While the threshold is
   * unchanged every row group keeps its existing `RecordBatch` object, so deck.gl is not
   * charged for a re-upload (see `state.rowGroups`).
   */
  simplify?: number | false;
  /** Row budget for `planView`: rows expected ON SCREEN (not rows fetched) before the
   *  plan stops climbing to a finer LOD level. */
  budget: number;
  /** Cap on the number of Hilbert ranges `planView` derives from the viewport. */
  maxRanges: number;
  /** Largest `max_extent` a row group may dilate the viewport query by before it is simply
   *  fetched outright; `null` uses `planView`'s default. See `PlanViewOptions.maxDilation`. */
  maxDilation?: number | null;
  /** Debounce between a viewport/prop change and the next fetch, in milliseconds --
   *  avoids re-planning on every intermediate frame of a pan/zoom gesture. */
  debounceMs: number;
  /** Props forwarded to the internal `GeoArrowScatterplotLayer`, used when the
   *  artifact's geometry family turns out to be Point. Ignored otherwise. */
  pointProps: Partial<Omit<GeoArrowScatterplotLayerProps, "id" | "data">>;
  /** Props forwarded to the internal `GeoArrowPathLayer`, used when the artifact's
   *  geometry family turns out to be LineString. Ignored otherwise. */
  lineProps: Partial<Omit<GeoArrowPathLayerProps, "id" | "data">>;
  /** Props forwarded to the internal `GeoArrowPolygonLayer`, used when the artifact's
   *  geometry family turns out to be Polygon or MultiPolygon. Ignored otherwise. */
  polygonProps: Partial<Omit<GeoArrowPolygonLayerProps, "id" | "data">>;
  /**
   * Build the deck.gl layer for ONE row group's Arrow batch, instead of using the built-in
   * family -> class table.
   *
   * `props` is already everything the built-in path would have passed -- a stable
   * sublayer `id`, the `data` batch, and this layer's own `pointProps`/`lineProps`/
   * `polygonProps` for the matching family -- run through `getSubLayerProps`, so
   * `new WhateverLayer(props)` is a complete implementation. Returning `null` draws
   * nothing for that row group, which is also how a caller disables rendering entirely
   * while keeping the fetch/decode path running (useful for isolating a memory leak).
   *
   * `family` comes from the DATA (`layer-support.ts`'s `familyForRecordBatch` reads the
   * batch's `ARROW:extension:name`), never from a prop, so a factory can offer different
   * layer types per family for an artifact whose shape it does not know in advance.
   */
  sublayer?: COGeoParquetSublayerFactory | null;
  /** Called with the current view's plan, right after `planView` runs and before any
   *  fetch. */
  onPlan?: ((info: COGeoParquetPlanInfo) => void) | null;
  /** Called as each row group ARRIVES, which is the only progress signal that moves while
   *  a view loads (`onLodLoad` fires once, at the end). `arrived`/`planned` are counted
   *  over the current plan, so `arrived / planned` is a progress fraction. */
  onRowGroup?: ((info: COGeoParquetRowGroupInfo) => void) | null;
  /** Called after a view's row groups have all loaded, with basic feature/row-group
   *  stats. Row groups are drawn as they arrive (see the class docstring), so this fires
   *  when the LAST one has landed -- long after the first pixels. */
  onLodLoad?: ((stats: COGeoParquetLoadStats) => void) | null;
  /**
   * Called with any real failure the layer cannot handle itself: a manifest that will not
   * fetch or decode, an artifact these layers cannot render (`assertRenderableEncoding`),
   * an unresolvable companion Parquet, or a read failure mid-plan.
   *
   * The case worth handling specially is `ObjectChangedError` (from
   * `@ready.net/co-geoparquet-layers/hyparquet`'s buffer layer): the artifact was overwritten on the server
   * while this session was reading it, so ranges already read are from the previous
   * version and no amount of retrying helps -- an app should tell the user to reload.
   * A superseded plan's cancelled reads are NOT reported here; they are expected.
   *
   * Left unset, a failure during the manifest/fetcher open is re-thrown as an unhandled
   * rejection and one during a load propagates out of the async load, which is loud but
   * hard for an app to present.
   */
  onError?: ((error: unknown) => void) | null;
  /**
   * Called once with the source the layer opened for itself, when `fetchRowGroup` was not
   * supplied -- and with `null` when the layer is finalized and has disposed it.
   *
   * This is how an app gets at the two things only the source knows: `ready` (the
   * artifact's bbox, for framing the camera; its byte length; the ETag reads are pinned
   * to) and `stats()` (bytes and requests actually on the wire, cache occupancy). Not
   * called at all when the caller supplied their own `fetchRowGroup`, since then they
   * already hold whatever handle it came from.
   *
   * Typed as {@link COGeoParquetSource} -- `ready`/`schema()`/`stats()`/`dispose()` -- and
   * not as `COGeoParquetFetcher`, because the two read paths do not share
   * a `fetchRowGroup`: a manifest-backed read hands over the hyparquet fetcher (which has
   * one), a manifest-less read hands over the parquet-wasm source (which has no
   * `FeatureBatch` stage to expose one from). Everything an app reads off this handle is
   * common to both.
   */
  onFetcher?: ((fetcher: COGeoParquetSource | null) => void) | null;
};

/** The props `COGeoParquetLayer` would have handed the built-in sublayer class for one row
 *  group -- a stable `id`, the row group's Arrow `RecordBatch` as `data`, and the matching
 *  `pointProps`/`lineProps`/`polygonProps` -- after `getSubLayerProps`. Passed to
 *  {@link COGeoParquetSublayerFactory} so `new SomeGeoArrowLayer(props)` is enough. */
export type COGeoParquetSublayerProps = {
  readonly id: string;
  readonly data: RecordBatch;
} & Record<string, unknown>;

/** See `COGeoParquetLayer`'s `sublayer` prop. */
export type COGeoParquetSublayerFactory = (
  family: GeometryFamily,
  props: COGeoParquetSublayerProps,
) => Layer | null;

/** One row group's arrival, for `onRowGroup`. */
export interface COGeoParquetRowGroupInfo {
  readonly level: number;
  /** Row-group index within its level's layer -- with `level`, the stable identity of the
   *  thing on screen (see `layer-support.ts`'s `rowGroupKey`). */
  readonly group: number;
  /** Rows this row group contributes after `lod_level` filtering. */
  readonly rows: number;
  /** Row groups of the current plan now held (including any inherited from the previous
   *  view without being re-fetched). */
  readonly arrived: number;
  /** Row groups the current plan selected in total. */
  readonly planned: number;
  /** Vertices decoded so far across the row groups now held -- the running counterpart of
   *  `onLodLoad`'s whole-view figure, so a UI can show thinning while a view loads. */
  readonly verticesDecoded: number;
  /** Vertices actually drawn so far across the row groups now held. */
  readonly verticesDrawn: number;
}

/** All props supported by `COGeoParquetLayer`. */
export type COGeoParquetLayerProps = CompositeLayerProps & _COGeoParquetLayerProps;

const defaultProps: DefaultProps<COGeoParquetLayerProps> = {
  manifestUrl: { type: "object", value: null, optional: true },
  manifest: { type: "object", value: null, optional: true },
  fetchRowGroup: { type: "function", value: null, optional: true },
  // `type: "object"` for these three nullable numbers/strings, matching `manifestUrl`
  // above: deck.gl's `"number"` prop type wants an actual number for its default, and the
  // default here has to be "unset" so the underlying module's own default applies rather
  // than being duplicated in this file.
  parquetUrl: { type: "object", value: null, optional: true },
  missingManifest: "plain",
  concurrency: { type: "object", value: null, optional: true },
  cacheBytes: { type: "object", value: null, optional: true },
  columns: { type: "object", value: null, optional: true, compare: true },
  // `type: "object"` because the value is a number OR `false`, which deck.gl's `"number"`
  // prop type does not admit -- same reason the nullable numbers above are objects.
  simplify: { type: "object", value: 1 },
  budget: { type: "number", value: 60_000 },
  maxRanges: { type: "number", value: 32 },
  maxDilation: { type: "object", value: null, optional: true },
  debounceMs: { type: "number", value: 200 },
  pointProps: { type: "object", value: {}, compare: true },
  lineProps: { type: "object", value: {}, compare: true },
  polygonProps: { type: "object", value: {}, compare: true },
  // `compare: true` matters: deck.gl IGNORES `"function"` props in its prop comparison by
  // default (`prop-types.js`'s `function.equal`:
  // `shouldIgnore = !compare && ignore !== false`), precisely so an inline arrow-function
  // accessor does not mark a layer for update on every render. That default is right for
  // the callbacks below -- an app re-creating `onRowGroup` each frame must not re-plan --
  // and wrong for THIS one, whose whole documented contract is that handing over a new
  // factory re-runs `renderLayers` over the row groups already held (a layer-type switch,
  // or an app recolouring by a different attribute column, both with no refetch). Without
  // it a new factory would never be called until something else -- a pan, a load --
  // happened to force an update, which on a completed PLAIN read is nothing at all.
  sublayer: { type: "function", value: null, optional: true, compare: true },
  onPlan: { type: "function", value: null, optional: true },
  onRowGroup: { type: "function", value: null, optional: true },
  onLodLoad: { type: "function", value: null, optional: true },
  onError: { type: "function", value: null, optional: true },
  onFetcher: { type: "function", value: null, optional: true },
};

/**
 * A pluggable deck.gl `CompositeLayer` that streams a cloud-optimized GeoParquet
 * artifact: reads the manifest once, turns the current viewport into byte ranges via
 * `planView`, fetches them through the caller-supplied `fetchRowGroup`, builds Arrow
 * batches filtered to each LOD level, and renders whichever GeoArrow sublayer matches
 * what the data actually contains. See this module's docstring for the full rationale
 * and the two reasons it isn't imported from `index.ts` or exercised by `node --test`.
 *
 * ## Progressive: one sublayer per ROW GROUP, drawn as it arrives
 *
 * `_load` consumes `view-plan.ts`'s `streamViewPlan` rather than awaiting a whole plan, so
 * the first row group is on screen while the rest are still downloading -- a wide view at a
 * generous budget can select hundreds of row groups and tens of megabytes, and waiting for
 * the last one before drawing anything turns a sub-second first paint into a multi-second
 * blank map. Each row group becomes its own sublayer under the stable id `L{level}:{group}`,
 * which is what makes a
 * view change cheap in the ordinary case: deck.gl matches sublayers by id, so the row
 * groups a pan still selects keep their sublayers AND their `data` prop object (see
 * `state.rowGroups` and `layer-support.ts`'s `retainKeys`) and are not re-uploaded to the
 * GPU, while the ones it dropped are finalized and the ones it gained are added.
 */
export class COGeoParquetLayer<ExtraPropsT extends object = object> extends CompositeLayer<
  ExtraPropsT & Required<_COGeoParquetLayerProps>
> {
  static override defaultProps: DefaultProps<COGeoParquetLayerProps> = defaultProps;
  static override layerName = "COGeoParquetLayer";

  /**
   * ALL of this layer's lifetime state lives here, and none of it in private instance
   * fields -- which is not a style choice but the deck.gl contract, and getting it wrong
   * fails in a way no unit test can catch.
   *
   * deck.gl layers are immutable prop descriptors: an app re-renders by constructing a
   * NEW layer object with the same `id` on every `setProps({layers})`, and deck.gl matches
   * it to the live one and moves the old instance's `state`/`internalState` across
   * (`Layer._transferState`). It does NOT re-run `initializeState` on the new object, and
   * it does not copy private fields. So anything held in a `private _foo` is silently
   * reset to its initializer on the FIRST re-render -- a `fetchRowGroup` held that way would
   * let the layer load once and then never re-plan again, because `_scheduleLoad`'s guard
   * would see no fetcher. It only shows up under a real repainting app, never in a test
   * that constructs one layer object and drives it directly.
   */
  declare state: {
    manifest: Manifest | null;
    /**
     * What is currently drawable, one entry PER ROW GROUP, keyed by `layer-support.ts`'s
     * `rowGroupKey` (`L{level}:{group}`). Mutated in place across plans rather than
     * replaced: a row group the new view still selects must keep its existing entry, and
     * therefore its `RecordBatch` object identity, so the sublayer built from it gets the
     * same `data` prop and deck.gl skips re-uploading geometry already on the GPU (see
     * `retainKeys`).
     */
    rowGroups: Map<string, DrawableRowGroup>;
    /** Whatever turns row ranges into rows: the `fetchRowGroup` prop, or the default
     *  fetcher's, resolved once by {@link _open}. `null` until then, which is also what
     *  gates {@link _scheduleLoad}. */
    fetchRowGroup: RowGroupFetcher | null;
    /** Set only when THIS layer opened the artifact and therefore owns disposing it -- the
     *  default hyparquet fetcher, or the plain-GeoParquet source. A caller-supplied
     *  `fetchRowGroup` may be shared with other layers, so it is never disposed here. */
    ownedFetcher: COGeoParquetSource | null;
    /** Row groups the current plan selected, for `onRowGroup`'s `planned`. */
    plannedGroups: number;
    /** LOD level of the most recent completed plan, so a re-thin -- which happens without a
     *  plan of its own -- can report the same `level` the load did. `-1` before any. */
    lastLevel: number;
    /**
     * The whole-file plan a PLAIN GeoParquet read uses, or `null` on every other path.
     *
     * Set once by {@link _openPlain}, from the file's own row-group row counts, and used by
     * {@link _load} in place of `planView`: with no manifest there is no LOD ladder and no
     * viewport selection, so the plan is a constant -- level 0, every row group -- and
     * re-deriving it per view change would only produce the same value again. Its presence
     * is also what tells `_load` not to call `onPlan`, since there is no plan to report.
     */
    plainPlan: ViewPlan | null;
    /**
     * The open plain-GeoParquet file a manifest-less read streams from
     * (`plain.ts`'s `openPlainParquet`), or `null` on every other path.
     *
     * Typed loosely rather than importing `plain.ts` for its type: that module statically
     * imports parquet-wasm, an OPTIONAL peer dependency, and a type import here would put
     * it in this module's declaration graph for every consumer -- exactly what the dynamic
     * `import("./plain.js")` in {@link _openPlain} exists to avoid.
     */
    plainStream: ((signal?: AbortSignal) => AsyncIterable<DrawableRowGroup>) | null;
    /** True once a plain read has completed, which is what stops the viewport from
     *  re-triggering it: the file is already entirely on screen, and re-streaming it would
     *  rebuild every Arrow batch (decode-cache hits, but real work) for `_load` to discard
     *  each one, since an entry already under a key is never replaced. */
    plainLoaded: boolean;
    /** Bumped per plan; a load whose generation is stale discards its results. */
    generation: number;
    /** Cancels the in-flight plan's row-group reads when a newer plan supersedes it. */
    abort: AbortController | null;
    /**
     * The `vertex_err` threshold every held `RecordBatch` was built at -- derived from the
     * CAMERA (`geoarrow.ts`'s `qMinForZoom`) rather than from the data, and `0` when nothing
     * is being thinned. Held in state, not recomputed per render, because it is what decides
     * whether the batches on screen are still the right ones: while it is unchanged every
     * row group keeps its `RecordBatch` object and its GPU buffers, and when it changes
     * {@link _applyQMin} rebuilds them all from `part` with no refetch.
     */
    qMin: number;
    /**
     * Whether this artifact's innermost vertex lists are rings or lines, from its manifest
     * header's `geometry_types` -- what tells a depth-2 MultiLineString apart from a Polygon,
     * which the two want different thinning floors for. `null` until a manifest is open (and
     * for a plain read, which has no header to ask), where `simplifyBatch` falls back to
     * nesting depth.
     */
    lists: VertexListKind | null;
    /** The debounce between a viewport/prop change and the next plan. */
    timer: ReturnType<typeof setTimeout> | undefined;
    /** The debounce between a viewport/`simplify` change and the next re-thin. Separate
     *  from `timer` because a re-thin has to happen even where a re-plan must not -- a
     *  completed PLAIN read, whose plan is the whole file and can select nothing new. */
    rethinTimer: ReturnType<typeof setTimeout> | undefined;
    /** Cancels a scheduled render-state flush; see {@link _scheduleFlush}. */
    cancelFlush: (() => void) | undefined;
  };

  override initializeState(): void {
    // Runs ONCE per live layer, not once per constructed object -- see `state`'s docstring.
    this.state = {
      manifest: null, rowGroups: new Map(), fetchRowGroup: null, ownedFetcher: null,
      plannedGroups: 0, lastLevel: -1, plainPlan: null, plainStream: null,
      plainLoaded: false, qMin: 0,
      lists: null,
      generation: 0, abort: null, timer: undefined, rethinTimer: undefined,
      cancelFlush: undefined,
    };
    void this._open();
  }

  override finalizeState(): void {
    if (this.state.timer !== undefined) clearTimeout(this.state.timer);
    if (this.state.rethinTimer !== undefined) clearTimeout(this.state.rethinTimer);
    this.state.cancelFlush?.();
    // Removing the layer must not leave its reads running: a plan can be hundreds of range
    // requests, and a layer that is gone will never consume any of them.
    this.state.abort?.abort();
    // ...and, if this layer built the fetcher, must not leave its decode cache alive
    // either: 192 MiB of decoded row groups retained by a layer nobody can see.
    const owned = this.state.ownedFetcher;
    if (owned !== null) {
      owned.dispose();
      this.state.ownedFetcher = null;
      this.props.onFetcher?.(null);   // `this` IS the live layer here: finalize is not async
    }
  }

  /**
   * The live layer object for this id, for reading props from an ASYNC continuation.
   *
   * Same root cause as `state`'s docstring: deck.gl reconstructs the layer object on every
   * re-render and moves `state`/`internalState` onto the new one, so `_open`'s manifest
   * fetch and the debounced `_load` can both still be running on an instance that has
   * already been replaced. Because `state` and `internalState` are SHARED, such an
   * instance's `setState`/`setNeedsUpdate` still reach the live layer, and `context` is a
   * single object owned by the LayerManager -- but `props` is per-object and frozen at the
   * render that built it. Reading props through here is what stops a load scheduled one
   * repaint ago from planning with a stale `budget` or calling a stale callback.
   */
  private get _live(): this {
    return (this.getCurrentLayer() as this | undefined) ?? this;
  }

  /** Route a real failure to `onError`, or re-throw if the app did not ask for one. Never
   *  called for THIS layer's own cancelled load (`state.abort`), which is expected rather
   *  than a failure -- but called for an abort that came from anywhere else, since a read
   *  cancelled by something other than the current plan is data silently missing. */
  private _fail(error: unknown): void {
    const onError = this._live.props.onError;
    if (onError) onError(error);
    else throw error;
  }

  override shouldUpdateState({ changeFlags }: UpdateParameters<this>): boolean {
    return changeFlags.propsOrDataChanged || changeFlags.viewportChanged;
  }

  /**
   * Re-plan on a viewport change, or on a prop change that actually affects the PLAN --
   * and deliberately not on one that only affects how the row groups already held are
   * drawn.
   *
   * `shouldUpdateState` above still returns true for any prop change, so `renderLayers`
   * re-runs and a new `sublayer` factory (or a new per-family prop bag) takes effect
   * immediately. What that must NOT do is re-plan: the row groups on screen are still the
   * right ones, and re-streaming them would rebuild every held Arrow batch -- decode-cache
   * hits, so no network, but real work -- only for `_load` to discard every one of them,
   * since an entry already under a key is never replaced. Switching sublayer type is
   * exactly this case.
   */
  override updateState({ props, oldProps, changeFlags }: UpdateParameters<this>): void {
    // A zoom changes BOTH: which row groups the plan wants, and how finely the ones already
    // held should be drawn. They are scheduled separately because only the first is a
    // re-plan -- see {@link _scheduleRethin}.
    if (changeFlags.viewportChanged || props.simplify !== oldProps.simplify) {
      this._scheduleRethin();
    }
    if (
      changeFlags.viewportChanged ||
      props.budget !== oldProps.budget ||
      props.maxDilation !== oldProps.maxDilation ||
      props.maxRanges !== oldProps.maxRanges
    ) {
      this._scheduleLoad();
    }
  }

  /**
   * The `vertex_err` threshold the CURRENT camera and `simplify` prop imply, or `0` for "do
   * not thin".
   *
   * `0` covers both ways of asking for no thinning -- `simplify: false`, and a
   * non-positive/unusable tolerance -- so every consumer downstream has one case to handle
   * rather than three. A viewport this layer is rendered without (a headless test) also
   * lands on `0`, which draws everything: the honest answer when nobody has said where the
   * camera is.
   */
  private _qMinNow(): number {
    // A manifest-less read has no `vertex_err` to threshold and no declared quantisation
    // that would license thresholding one, so `simplify` is a documented NO-OP there (see
    // the prop's docstring and `plain.ts`'s). Answering `0` here is what makes it one:
    // every held batch is drawn whole, `_applyQMin` never rebuilds, and `onLodLoad`
    // reports `qMin: 0` with `verticesDrawn === verticesDecoded`.
    if (this.state.plainStream !== null) return 0;
    // Same rule, one step further out: an artifact whose manifest header carries no
    // `vertex_err` key has no per-vertex error to threshold, and docs/FORMAT.md's reader
    // recipe makes the header the ONLY thing that licenses reading the column. Thinning
    // there is already a documented no-op -- but answering a non-zero threshold made it an
    // EXPENSIVE no-op: `qMinForZoom` moves about 8 codes per zoom level, so every zoom
    // gesture changed it, and `_applyQMin` then rebuilt every held row group's Arrow batch
    // and re-uploaded its GPU buffers to drop exactly nothing. Measured on the 125M-point
    // Overture artifact at a 500,000-row budget: 190 ms of blocking main-thread work per
    // zoom settle, across 51 held batches, for an identical picture.
    if (this.state.manifest !== null && !thinningLicensed(this.state.manifest.header)) {
      return 0;
    }
    const simplify = this._live.props.simplify;
    if (simplify === false || simplify === null || !(simplify > 0)) return 0;
    const zoom = this.context.viewport?.zoom;
    if (typeof zoom !== "number" || !Number.isFinite(zoom)) return 0;
    return qMinForZoom(zoom, simplify);
  }

  /** The thinning options both build paths take -- the current threshold plus, where a
   *  manifest header said so, whether the innermost lists are rings or lines. One accessor
   *  so an arrival and a re-thin cannot disagree about either. */
  private _simplifyOptions(qMin: number): SimplifyOptions {
    const lists = this.state.lists;
    const manifest = this.state.manifest;
    // A plain read has no manifest and so no `feature_cap`; never hides there.
    const hideGuard = manifest === null ? undefined : featureCapGuard(manifest);
    return {
      qMin,
      ...(lists === null ? {} : { lists }),
      ...(hideGuard === undefined ? {} : { hideGuard }),
    };
  }

  /**
   * Rebuild every held row group's Arrow batch at the current threshold, if it moved.
   *
   * The whole point of `FeatureBatch` surviving on `RowGroupBatch.part`: thinning is a pure
   * function of the decoded columns plus a threshold, so a camera move that changes the
   * threshold costs an Arrow rebuild and nothing else -- no plan, no request, no Parquet
   * decode. (Which is why `simplify` is not a "give the layer a new id" prop like `columns`
   * is: `columns` changes what is READ, this changes only what is drawn from it.)
   *
   * Idempotent: called from both the re-thin debounce and the top of {@link _load}, and the
   * second of the two is a no-op. That is deliberate -- an arrival must be built at the same
   * threshold as everything already on screen, and the only way to guarantee that without
   * ordering the two timers is for the threshold to be settled before either does its work.
   *
   * @returns whether anything changed
   */
  private _applyQMin(): boolean {
    const qMin = this._qMinNow();
    if (qMin === this.state.qMin) return false;
    this.state.qMin = qMin;
    const rowGroups = this.state.rowGroups;
    const options = this._simplifyOptions(qMin);
    for (const [key, held] of rowGroups) {
      // A plain-GeoParquet batch has no `part` to rebuild from -- its Arrow came straight
      // out of parquet-wasm -- and nothing to rebuild it AT, since `_qMinNow` pins the
      // threshold at 0 on that path. Unreachable in practice (the threshold never moves,
      // so this loop never runs for a plain read); checked because silently thinning
      // nothing is better than a null dereference if it ever does.
      if (held.part === null) continue;
      rowGroups.set(key, buildRowGroupBatch(held.level, held.group, held.part, undefined, options));
    }
    return true;
  }

  /** Debounce a re-thin of what is already on screen. Deliberately NOT folded into
   *  {@link _scheduleLoad}: that one refuses to run once a plain read has completed (its
   *  plan is the whole file, so no view change can select anything new), and a zoom must
   *  still re-thin what such a read drew. Debounced at the same `debounceMs` as the load,
   *  because a smooth zoom crosses a threshold boundary every ~1/8 of a zoom level and
   *  rebuilding a large plan's batches per frame of a gesture is the one thing this
   *  must not do. */
  private _scheduleRethin(): void {
    if (this.state.rowGroups.size === 0) {
      // Nothing drawn yet, so there is nothing to rebuild -- but the threshold still has to
      // be current before the first arrivals are built against it.
      this.state.qMin = this._qMinNow();
      return;
    }
    if (this.state.rethinTimer !== undefined) clearTimeout(this.state.rethinTimer);
    this.state.rethinTimer = setTimeout(() => {
      this.state.rethinTimer = undefined;
      if (!this._applyQMin()) return;
      this._flush();
      // Reported through `onLodLoad`, because what just happened is exactly what that
      // callback describes: this view is fully drawn, and here is what it drew. A re-thin
      // has no plan of its own -- no row group moved, no request was made -- so `level` and
      // `rowGroups` come from the last plan that did (`state.lastLevel`), and only the
      // vertex counts and `qMin` are new. Without this a UI that shows the thinning ratio
      // would go stale the moment thinning actually changed, which is the one moment it
      // must not.
      if (this.state.lastLevel >= 0) this._reportLoaded(this.state.lastLevel);
    }, this._live.props.debounceMs);
  }

  /**
   * Fetch (or accept) the manifest once, and settle on how row groups will be read --
   * called once from `initializeState`. A caller whose manifest URL genuinely changes should
   * give the layer a new `id` (standard deck.gl practice for props that require re-initialization)
   * rather than expect this layer to notice a changed `manifestUrl` prop on an existing
   * instance; the same goes for `fetchRowGroup`/`parquetUrl`.
   *
   * Both halves must happen before the first plan can fetch anything, and both can fail
   * in ways an app wants to show rather than crash on (an unreachable manifest, an
   * artifact these layers cannot render, a manifest with no companion Parquet named), so
   * the whole thing is wrapped once and routed through `onError`.
   */
  private async _open(): Promise<void> {
    try {
      const source = resolveManifestSource(this.props);
      // A `parquetUrl` alone names no manifest, so one has to be FOUND (or its absence
      // acted on) before there is anything to open -- see {@link _openParquet}.
      if (source.kind === "parquet") {
        await this._openParquet(source.parquetUrl);
        return;
      }
      const manifestUrl = source.kind === "url" ? source.url : null;
      const manifest = source.kind === "inline" ? source.manifest : await readManifest(source.url);
      await this._openManifest(manifest, manifestUrl);
    } catch (e) {
      this._fail(e);
    }
  }

  /**
   * Accept a manifest -- however it was obtained -- and settle how row groups will be read.
   *
   * Shared by all three sources (`manifestUrl`, inline `manifest`, and the companion
   * manifest found beside a `parquetUrl`), which is the point: the checks below are
   * properties of the ARTIFACT, not of how the caller named it, and an artifact these
   * layers cannot render must fail the same way whichever prop pointed at it.
   *
   * `manifestUrl` is passed through purely so the fetcher can report it as
   * `stats().manifestUrl`; on the `parquetUrl` path it is the URL the probe found, which
   * nothing else would be able to name.
   */
  private async _openManifest(manifest: Manifest, manifestUrl: string | null): Promise<void> {
    // Fail loudly on an artifact these layers cannot render at all (WKB, or the legacy
    // pre-`encoding` quantized layout) rather than silently rendering nothing -- see
    // `layer-support.ts`'s `assertRenderableEncoding` docstring.
    assertRenderableEncoding(manifest.header);
    this.state.fetchRowGroup =
      this._live.props.fetchRowGroup ?? await this._openDefaultFetcher(manifest, manifestUrl);
    // Read once, from the header, because it is a property of the ARTIFACT: `geometry_types`
    // is the only thing that distinguishes a depth-2 MultiLineString from a Polygon, and the
    // two want different thinning floors (`geoarrow.ts`'s `vertexListKindFor`). The depth
    // handed in is the manifest's own, cross-checked against its `parquet_schema`.
    this.state.lists = vertexListKindFromTypes(manifest.header.geometry_types) ?? null;
    this.setState({ manifest });
    this._scheduleLoad();
  }

  /**
   * The `parquetUrl`-alone path: look for the manifest beside the file, and either open it
   * or act on its absence (`missingManifest`).
   *
   * The decision itself lives in `layer-support.ts`'s `planParquetSource` -- probed URL,
   * which statuses count as absent, `MissingManifestError` vs the plain path -- because
   * this module cannot be imported under plain Node and therefore cannot be tested (see
   * the module docstring). What is left here is the wiring.
   *
   * Note which URL wins: `resolveParquetUrl` prefers the caller's `parquetUrl` over the
   * manifest's own `parquet` header field, deliberately and silently. The manifest was
   * found BY that URL, so the caller's is the one that is known to exist, and a mirrored or
   * signed URL should not have to match a name baked into the manifest.
   */
  private async _openParquet(parquetUrl: string): Promise<void> {
    const props = this._live.props;
    const planned = await planParquetSource(parquetUrl, { missingManifest: props.missingManifest });
    if (planned.kind === "manifest") {
      await this._openManifest(await readManifest(planned.manifestUrl), planned.manifestUrl);
      return;
    }
    await this._openPlain(parquetUrl);
  }

  /**
   * Read a manifest-less Parquet as ordinary GeoParquet: whole file, every row group, one
   * sublayer each -- on the standard GeoArrow route rather than through this package's own
   * read stack.
   *
   * `plain.ts` (parquet-wasm -> Arrow record batches) replaces everything the manifest path
   * does below the plan: no span planning, no hyparquet decode, no `FeatureBatch`, no
   * decode cache, and no ETag pin (parquet-wasm owns its fetches -- see that module's
   * docstring for the full list of what this path structurally does not have, and why each
   * absence is the honest answer rather than a gap). What it DOES share is the shape of what
   * it yields: one drawable row group at a time, in arrival order, exactly as
   * `streamViewPlan` does -- so {@link _load}'s consumer loop, the per-row-group sublayers
   * and the `(level, group)` key arithmetic are all unchanged code.
   *
   * The synthetic manifest and plan (`layer-support.ts`'s `plainManifest`/`plainPlan`, built
   * from the file's own row-group row counts) survive for the same reason: `_load` prunes
   * and counts against a `ViewPlan`, and level 0 / every row group IS this read's plan. What
   * is missing is a plan in any real sense, which is why `onPlan` is not called -- there is
   * nothing a viewport could have decided.
   *
   * `fetchRowGroup` and `columns` are both ignored here, deliberately. A caller-supplied
   * fetcher reads through the manifest-planned path this one replaces, and there is nothing
   * for it to plan; `columns` has nothing to select, because in this mode the table IS the
   * file and every column comes along.
   *
   * The notice (`layer-support.ts`'s {@link plainModeNotice}) names the file and the route
   * and carries no figures -- not the file's size, not its row group count. Reading a
   * manifest-less file this way is the DEFAULT for a bare `.parquet` now, so an ordinary
   * successful load must not announce itself like an incident. An app that wants to show
   * the size has it on the source handle (`ready.byteLength`), reported through `onFetcher`
   * above before `ready` is even awaited.
   */
  private async _openPlain(parquetUrl: string): Promise<void> {
    const props = this._live.props;
    // DYNAMIC, and this is the only place it happens: `plain.ts` statically imports
    // parquet-wasm (5.5 MB of wasm), so a static import here would make that an unavoidable
    // dependency of every consumer of this layer -- including everyone who only ever opens
    // real artifacts. Being dynamic is what lets it be an OPTIONAL peer dependency, exactly
    // as `hyparquet.ts` is (see {@link _openDefaultFetcher}).
    const { openPlainParquet } = await import("./plain.js");
    const source = openPlainParquet({
      parquetUrl,
      ...(props.concurrency === null ? {} : { concurrency: props.concurrency }),
    });
    this.state.ownedFetcher = source;
    // Reported before `ready` resolves, so an app can await `ready` itself (to frame the
    // camera on the file's bbox) rather than racing the layer's first load.
    this._live.props.onFetcher?.(source);
    const ready = await source.ready;
    console.warn(plainModeNotice(parquetUrl));
    const manifest = plainManifest(ready.rowGroupRows);
    this.state.plainPlan = plainPlan(manifest);
    this.state.plainStream = (signal) => source.stream(signal);
    this.setState({ manifest });
    this._scheduleLoad();
  }

  /**
   * Build the default hyparquet-backed fetcher over the manifest's companion Parquet.
   *
   * The `import("./hyparquet.js")` is DYNAMIC on purpose, and this is the only place it
   * happens: a static import would drag `hyparquet` + `hyparquet-compressors` into this
   * module's dependency graph for every consumer, including the ones who supplied their
   * own `fetchRowGroup` specifically so they would not need them (see the module
   * docstring). Being dynamic is what lets them be OPTIONAL peer dependencies.
   */
  private async _openDefaultFetcher(manifest: Manifest, manifestUrl: string | null): Promise<RowGroupFetcher> {
    const props = this._live.props;
    const parquetUrl = resolveParquetUrl(manifest, props);
    const { createHyparquetFetcher } = await import("./hyparquet.js");
    const fetcher = createHyparquetFetcher({
      parquetUrl,
      ...(manifestUrl === null ? {} : { manifestUrl }),
      // The manifest is handed over, not just its `parquet` field: with manifest layout
      // 0.2 it carries every byte range the read needs, so the fetcher never fetches the
      // Parquet footer at all (see `hyparquet.ts`'s "Footer-free geometry reads").
      manifest,
      ...(props.concurrency === null ? {} : { concurrency: props.concurrency }),
      ...(props.cacheBytes === null ? {} : { cacheBytes: props.cacheBytes }),
      ...(props.columns === null || props.columns.length === 0 ? {} : { columns: props.columns }),
      // Always asked for, INDEPENDENT of `simplify` -- and a no-op on any artifact that does
      // not advertise the column, so it costs nothing to ask (see
      // `HyparquetFetcherOptions.vertexErr`). Independent because what the fetcher reads is
      // settled once, when the layer initializes, while `simplify` is a prop an app may
      // toggle: tying the two would make "off" a one-way door for the life of the layer.
      // The column rides inside the geometry's own widened range -- about a byte per vertex,
      // a small fraction of the geometry bytes, and no extra request -- which is well worth
      // never having to re-open a fetcher and throw away every decoded row group.
      vertexErr: true,
    });
    this.state.ownedFetcher = fetcher;
    // Reported before `ready` resolves, so an app can await `ready` itself (to frame the
    // camera on the artifact's bbox) rather than racing the layer's first plan.
    this._live.props.onFetcher?.(fetcher);
    return fetcher.fetchRowGroup;
  }

  private _scheduleLoad(): void {
    // `_open` sets a manifest and a way to read together, and re-schedules once it has;
    // until then there is nothing to plan against and nothing to read with. The two ways to
    // read are exclusive: a manifest-backed `fetchRowGroup`, or a plain file's own stream.
    if (!this.state.manifest) return;
    if (this.state.fetchRowGroup === null && this.state.plainStream === null) return;
    // A completed plain read is final: the plan is the whole file, so no view change can
    // select anything it has not already got (see `state.plainLoaded`).
    if (this.state.plainLoaded) return;
    if (this.state.timer !== undefined) clearTimeout(this.state.timer);
    this.state.timer = setTimeout(() => {
      void this._load();
    }, this._live.props.debounceMs);
  }

  /**
   * Republish `state.rowGroups` to deck.gl, so `renderLayers` re-runs over the entries it
   * now holds.
   *
   * `setState` alone is not enough for THIS layer: it raises `stateChanged`, which
   * `setChangeFlags` deliberately does not fold into `propsOrDataChanged`, and
   * `shouldUpdateState` above gates on `propsOrDataChanged || viewportChanged` -- so a
   * state-only change marks the layer for redraw without ever re-running a composite
   * layer's `renderLayers`. `setNeedsUpdate` is what actually forces the sublayer list to
   * be rebuilt. (The map is mutated in place, so the value passed here is the same object;
   * the call is for the change flags, not the assignment.)
   */
  private _flush(): void {
    this.state.cancelFlush?.();
    this.state.cancelFlush = undefined;
    this.setState({ rowGroups: this.state.rowGroups });
    this.setNeedsUpdate();
  }

  /**
   * Coalesce a burst of arrivals into ONE state update per animation frame.
   *
   * A wide view's plan can select hundreds of row groups, most of which land within a
   * few frames of each other once the reads ahead of them drain; calling
   * `setState` + `setNeedsUpdate` per arrival would rebuild the whole sublayer list that
   * many times per frame for one visible result. A frame is the natural quantum because
   * that is the resolution at which anything can be SEEN -- coalescing beyond it would
   * delay first pixels, and below it buys nothing. Where there is no frame loop at all
   * (SSR, a headless test) a ~16ms timer stands in.
   *
   * `generation` is captured so a frame scheduled by a plan that has since been superseded
   * repaints nothing: the newer plan has already flushed its own pruned state.
   */
  private _scheduleFlush(generation: number): void {
    if (this.state.cancelFlush !== undefined) return;
    if (typeof requestAnimationFrame === "function") {
      const handle = requestAnimationFrame(() => {
        this.state.cancelFlush = undefined;
        if (generation === this.state.generation) this._flush();
      });
      this.state.cancelFlush = () => { cancelAnimationFrame(handle); };
      return;
    }
    const timer = setTimeout(() => {
      this.state.cancelFlush = undefined;
      if (generation === this.state.generation) this._flush();
    }, 16);
    this.state.cancelFlush = () => { clearTimeout(timer); };
  }

  private async _load(): Promise<void> {
    const manifest = this.state.manifest;
    const fetchRowGroup = this.state.fetchRowGroup;
    const plainStream = this.state.plainStream;
    if (!manifest) return;
    if (fetchRowGroup === null && plainStream === null) return;
    const generation = (this.state.generation += 1);

    // Cancel the superseded plan's reads. The `generation` check below already discards
    // their RESULTS, but without this the requests themselves run to completion: a plan can
    // be hundreds of range reads, and panning or zooming for a few seconds stacks thousands
    // of live fetches. Discarding a result is not the same as not doing the work.
    this.state.abort?.abort();
    const controller = new AbortController();
    this.state.abort = controller;

    // `props` is read off the LIVE layer, not `this`: a debounced load can outlive the
    // object that scheduled it (see {@link _live}).
    const props = this._live.props;
    // On the plain path the plan is a constant -- level 0, every row group -- and there is
    // no `onPlan`: nothing about the viewport went into it, so reporting it as a plan would
    // be reporting a decision nobody made (and would hand a viewer a synthetic manifest to
    // draw a Hilbert overlay from, which would be a fiction).
    const plain = this.state.plainPlan;
    let plan: ViewPlan;
    if (plain !== null) {
      plan = plain;
    } else {
      const bbox = viewportBoundsToBbox(this.context.viewport.getBounds());
      plan = planView(manifest, bbox, props.budget, {
        maxRanges: props.maxRanges,
        // The threshold this plan's arrivals will be thinned at (settled just below by
        // `_applyQMin`, from the same camera): on a `level_codes` artifact it also decides
        // how far down the ladder is worth fetching. `0` is "no code plan".
        qMin: this._qMinNow(),
        ...(props.maxDilation == null ? {} : { maxDilation: props.maxDilation }),
      });
      props.onPlan?.({ bbox, plan, manifest });
    }

    // Before the prune and before any arrival: whatever is already held and whatever is
    // about to land must be drawn at ONE threshold, and this is the point at which the
    // camera that produced `plan` is also the camera the threshold comes from.
    this._applyQMin();
    const qMin = this.state.qMin;

    const rowGroups = this.state.rowGroups;
    if (plan.level < 0) {
      rowGroups.clear();
      this.state.plannedGroups = 0;
      this._flush();
      return;
    }

    // Prune BEFORE fetching, not after the new plan's first read returns: the row groups
    // this view no longer selects are known the moment the plan is, and leaving them drawn
    // in the meantime means the previous view's geometry hangs around underneath the new
    // one for as long as a read takes. What the two views share keeps its entry untouched.
    const keys = planKeys(plan);
    this.state.plannedGroups = keys.size;
    retainKeys(rowGroups, keys);
    this._flush();

    // Two sources, ONE consumer loop -- which is the point of `plain.ts` yielding the same
    // per-row-group shape `streamViewPlan` does: the generation check, the insert-never-
    // replace rule, the progress callback and the frame-coalesced flush below are all the
    // same code whether the bytes came through a manifest plan or straight out of
    // parquet-wasm.
    //
    // On the manifest path `depth` is left undefined: it is inferred per row group from
    // what `fetchRowGroup` actually returns (see `view-plan.ts`'s `streamViewPlan`
    // docstring) -- this layer never needs to know it, let alone expose it as a prop.
    const arrivals: AsyncIterable<DrawableRowGroup> = plainStream !== null
      ? plainStream(controller.signal)
      // Non-null: `fetchRowGroup` and `plainStream` are exclusive and one of them is set
      // (checked at the top of this method).
      : streamViewPlan(
        manifest, plan, undefined, fetchRowGroup!, controller.signal,
        this._simplifyOptions(qMin));
    try {
      for await (const item of arrivals) {
        if (generation !== this.state.generation) return; // superseded by a newer view change
        const key = rowGroupKey(item.level, item.group);
        // Insert, never REPLACE. A row group's contents are immutable -- `(level, group)`
        // names bytes in the file -- so an entry already under this key holds the same
        // geometry, and keeping it keeps the `RecordBatch` object deck.gl has already
        // uploaded. Overwriting it with the freshly built (equal) batch would be invisible
        // and cost a re-upload of everything the two views have in common.
        if (!rowGroups.has(key)) rowGroups.set(key, item);
        // Per ARRIVAL, not per flush: this is the only progress signal that moves while a
        // view loads, and coalescing it to the frame (as the repaint is) would make it a
        // worse progress bar for no saving -- it is a callback, not a re-render.
        const { verticesDecoded, verticesDrawn } = this._heldTotals();
        props.onRowGroup?.({
          level: item.level, group: item.group, rows: item.rows,
          arrived: rowGroups.size, planned: this.state.plannedGroups,
          verticesDecoded, verticesDrawn,
        });
        this._scheduleFlush(generation);
      }
    } catch (e) {
      // ONLY this layer's own cancellation is expected -- `_load` aborts `controller` itself
      // when a newer view supersedes this load (and `finalizeState` does when the layer goes
      // away), so `controller.signal.aborted` is the whole test for "we did this".
      //
      // An `AbortError` arriving while our own signal is still live is emphatically NOT
      // that: it is a read that was shared with a plan that has since been superseded and
      // that the buffer layer could not re-issue (see `buffer.ts`'s `ForeignAbortOptions`).
      // Treating it as cancellation would leave a plan half-drawn with nothing in flight
      // and no error shown -- so it goes to `onError` like any other failure, alongside
      // `ObjectChangedError`, which an app should turn into "the dataset changed, reload".
      if (controller.signal.aborted) return;
      this._fail(e);
      return;
    }
    if (generation !== this.state.generation) return; // superseded by a newer view change
    // Draw the final frame's arrivals now rather than one frame later, so `onLodLoad` never
    // reports a view as loaded while part of it is still waiting on a scheduled flush.
    this._flush();
    // Set only on COMPLETION, so a plain read cancelled or failed part-way is still retried
    // by the next view change rather than left permanently half-drawn.
    if (plain !== null) this.state.plainLoaded = true;

    this.state.lastLevel = plan.level;
    this._reportLoaded(plan.level);
  }

  /**
   * Hand `onLodLoad` what the row groups currently held add up to.
   *
   * Summed over ENTRIES rather than over what this plan fetched, which is the same set after
   * `_load`'s prune but is also the right answer for a re-thin that fetched nothing:
   * whatever is on screen, counted. That is what makes one function serve both callers, and
   * what stops the two from disagreeing about the ratio a UI shows.
   */
  private _reportLoaded(level: number): void {
    const { features, verticesDecoded, verticesDrawn } = this._heldTotals();
    this._live.props.onLodLoad?.({
      level,
      features,
      rowGroups: this.state.rowGroups.size,
      verticesDecoded,
      verticesDrawn,
      qMin: this.state.qMin,
    });
  }

  /** What the row groups currently held add up to -- the figures both progress callbacks
   *  report, summed here once so the two cannot disagree. */
  private _heldTotals(): { features: number; verticesDecoded: number; verticesDrawn: number } {
    let features = 0;
    let verticesDecoded = 0;
    let verticesDrawn = 0;
    for (const held of this.state.rowGroups.values()) {
      features += held.rows;
      verticesDecoded += held.verticesDecoded;
      verticesDrawn += held.verticesDrawn;
    }
    return { features, verticesDecoded, verticesDrawn };
  }

  /** This layer's per-family prop bag, the one the built-in table would have used and the
   *  one a `sublayer` factory is handed for the same family. */
  private _familyProps(family: GeometryFamily): Record<string, unknown> {
    switch (family) {
      case "Point": return this.props.pointProps as Record<string, unknown>;
      case "LineString": return this.props.lineProps as Record<string, unknown>;
      case "Polygon":
      case "MultiPolygon": return this.props.polygonProps as Record<string, unknown>;
    }
  }

  renderLayers(): Layer | null | LayersList {
    const rowGroups = this.state.rowGroups;
    if (rowGroups.size === 0) return null;
    const sublayer = this.props.sublayer;
    // One sublayer per ROW GROUP, id'd by its stable `L{level}:{group}` key: that is what
    // lets deck.gl diff the list across plans (unchanged ids keep their sublayer and its
    // GPU buffers, ids that went away are finalized, new ones are added) instead of
    // rebuilding one big per-level layer every time a read lands.
    const layers: Layer[] = [];
    for (const [id, { batch }] of rowGroups.entries()) {
      // From the DATA, not from a prop: `familyForRecordBatch` reads the batch's
      // `ARROW:extension:name`, which `geoarrow.ts` wrote from the depth inferred from
      // what the fetcher returned -- so neither this layer nor its caller is ever told a
      // geometry depth.
      const family = familyForRecordBatch(batch);
      const props = this.getSubLayerProps({ id, ...this._familyProps(family), data: batch }) as COGeoParquetSublayerProps;
      if (sublayer) {
        // A factory that returns null draws nothing for this row group -- the fetch and
        // decode still happened, which is exactly what a "is the leak in rendering?" bisect
        // needs.
        const built = sublayer(family, props);
        if (built) layers.push(built);
        continue;
      }
      switch (family) {
        case "Point":
          layers.push(new GeoArrowScatterplotLayer(props as GeoArrowScatterplotLayerProps));
          break;
        case "LineString":
          layers.push(new GeoArrowPathLayer(props as GeoArrowPathLayerProps));
          break;
        case "Polygon":
        case "MultiPolygon":
          layers.push(new GeoArrowPolygonLayer(props as GeoArrowPolygonLayerProps));
          break;
      }
    }
    return layers;
  }
}
