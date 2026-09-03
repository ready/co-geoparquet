/**
 * `COGeoParquetLayer` -- a real, pluggable deck.gl `CompositeLayer` for streaming a
 * Hilbert-ordered, LOD-manifested GeoParquet artifact.
 *
 * Modeled on `viewer/co-geoparquet-layer.js`'s `COGeoParquetViewLayer` (frozen reference,
 * geoparquet-tiling repo): one plan per viewport, not one per tile. Unlike that reference
 * (and unlike this file's own previous shape, `layerForDepth` -- a factory function keyed
 * on an internal geometry-depth number), this is an actual `Layer` subclass:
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
 * Kept Parquet-reader-agnostic on purpose (`fetchRowGroup` is an injected prop, exactly
 * as `view-plan.ts` already required): this package has no Parquet dependency, so a
 * caller wires up hyparquet, parquet-wasm, or anything else that can turn a row range
 * into decoded columns.
 *
 * ## Why this file is not testable under `node --test`, and not in the public barrel
 *
 * Two independent reasons, same as documented on the previous `layerForDepth`:
 *
 * 1. `@geoarrow/deck.gl-geoarrow@0.4.1`'s published ESM build has a real bug: its
 *    `dist/layers/a5-layer.js` (transitively pulled in by importing anything from the
 *    package's barrel `dist/index.js`, since that barrel re-exports every layer
 *    including `GeoArrowA5Layer`, and the package has no other export path -- see its
 *    `package.json`'s `exports` map) does `import { getPickingInfo } from
 *    "../utils/picking"` with no `.js` extension. That is invalid under plain Node ESM
 *    resolution (`ERR_MODULE_NOT_FOUND`), though it presumably works under a bundler's
 *    more lenient resolver (webpack/esbuild/vite), which is likely why it shipped
 *    unnoticed. This file imports that package, so importing THIS file breaks under
 *    plain Node the same way importing the old `layerForDepth` did. That is why
 *    `index.ts`'s main barrel does not re-export `COGeoParquetLayer` either: a consumer
 *    imports it directly from `"@cogp/render/dist/layers.js"` (or the package's `layers`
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
import type { GeoArrowPathLayerProps, GeoArrowPolygonLayerProps, GeoArrowScatterplotLayerProps } from "@geoarrow/deck.gl-geoarrow";
import type { Manifest } from "./manifest.js";
import type { Bbox, ViewPlan } from "./query.js";
import type { RowGroupFetcher } from "./view-plan.js";
import type { COGeoParquetLoadStats } from "./layer-support.js";
/** Info handed to `onPlan`, right after `planView` runs for the current viewport and
 *  before any fetch -- mirrors `viewer/co-geoparquet-layer.js`'s `onPlan`. */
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
     *  layer initializes. Exactly one of `manifestUrl` / `manifest` must be supplied;
     *  supplying both, or neither, throws (see `layer-support.ts`'s
     *  `resolveManifestSource`). Like a manifest URL passed to any tile-style layer, this
     *  is read once at construction -- give the layer a new `id` to force a re-fetch if
     *  it changes. */
    manifestUrl?: string | null;
    /** A manifest the caller has already fetched and decoded -- for tests, SSR, or
     *  sharing one fetch across multiple layers/views. Exactly one of `manifestUrl` /
     *  `manifest` must be supplied. */
    manifest?: Manifest | null;
    /**
     * Turn one selected ROW GROUP's row range into decoded feature columns. Required: this
     * package has no Parquet-reading dependency of its own (see `view-plan.ts`'s module
     * docstring) -- the caller supplies how bytes become rows, typically backed by
     * hyparquet or parquet-wasm reading the artifact's companion Parquet file. The same
     * function is reused across every view change; if re-fetching identical row ranges on
     * every pan/zoom is undesirable, the caller's own function is the place to memoize --
     * and `{level, start, end}` is a row group's own identity, unaffected by the viewport
     * that selected it, so it works directly as the cache key.
     */
    fetchRowGroup: RowGroupFetcher;
    /** Row budget for `planView`: rows expected ON SCREEN (not rows fetched) before the
     *  plan stops climbing to a finer LOD level. */
    budget: number;
    /** Cap on the number of Hilbert ranges `planView` derives from the viewport. */
    maxRanges: number;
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
    /** Called with the current view's plan, right after `planView` runs and before any
     *  fetch. */
    onPlan?: ((info: COGeoParquetPlanInfo) => void) | null;
    /** Called after a view's row groups have all loaded, with basic feature/row-group
     *  stats. */
    onLodLoad?: ((stats: COGeoParquetLoadStats) => void) | null;
};
/** All props supported by `COGeoParquetLayer`. */
export type COGeoParquetLayerProps = CompositeLayerProps & _COGeoParquetLayerProps;
/**
 * A pluggable deck.gl `CompositeLayer` that streams a cloud-optimized GeoParquet
 * artifact: reads the manifest once, turns the current viewport into byte ranges via
 * `planView`, fetches them through the caller-supplied `fetchRowGroup`, builds Arrow
 * batches filtered to each LOD level, and renders whichever GeoArrow sublayer matches
 * what the data actually contains. See this module's docstring for the full rationale
 * and the two reasons it isn't imported from `index.ts` or exercised by `node --test`.
 */
export declare class COGeoParquetLayer<ExtraPropsT extends object = object> extends CompositeLayer<ExtraPropsT & Required<_COGeoParquetLayerProps>> {
    static defaultProps: DefaultProps<COGeoParquetLayerProps>;
    static layerName: string;
    state: {
        manifest: Manifest | null;
        batches: readonly {
            level: number;
            batch: import("apache-arrow").RecordBatch;
        }[] | null;
    };
    private _timer;
    private _generation;
    /** Cancels the in-flight plan's row-group reads when a newer plan supersedes it. */
    private _abort;
    initializeState(): void;
    finalizeState(): void;
    shouldUpdateState({ changeFlags }: UpdateParameters<this>): boolean;
    updateState({ changeFlags }: UpdateParameters<this>): void;
    /** Fetch (or accept) the manifest once, at layer initialization -- mirrors
     *  `viewer/co-geoparquet-layer.js`'s `_open()`, called once from `initializeState`.
     *  A caller whose manifest URL genuinely changes should give the layer a new `id`
     *  (standard deck.gl practice for props that require re-initialization) rather than
     *  expect this layer to notice a changed `manifestUrl` prop on an existing instance. */
    private _openManifest;
    private _scheduleLoad;
    private _load;
    renderLayers(): Layer | null | LayersList;
}
export {};
//# sourceMappingURL=layers.d.ts.map