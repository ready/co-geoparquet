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
import { GeoArrowPathLayer, GeoArrowPolygonLayer, GeoArrowScatterplotLayer } from "@geoarrow/deck.gl-geoarrow";
import type { GeoArrowPathLayerProps, GeoArrowPolygonLayerProps, GeoArrowScatterplotLayerProps } from "@geoarrow/deck.gl-geoarrow";

import type { Manifest } from "./manifest.js";
import { readManifest } from "./io.js";
import type { Bbox, ViewPlan } from "./query.js";
import { planView } from "./query.js";
import type { RowGroupFetcher } from "./view-plan.js";
import { loadViewPlan, isPlanAborted } from "./view-plan.js";
import type { COGeoParquetLoadStats } from "./layer-support.js";
import { assertRenderableEncoding, familyForRecordBatch, resolveManifestSource, viewportBoundsToBbox } from "./layer-support.js";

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

async function missingFetchRowGroup(): Promise<never> {
  throw new Error(
    "COGeoParquetLayer: no `fetchRowGroup` prop was supplied. This package has no " +
      "Parquet-reading dependency of its own -- pass a function that turns a picked row " +
      "group's row range into decoded feature columns (see `RowGroupFetcher` in view-plan.ts).",
  );
}

const defaultProps: DefaultProps<COGeoParquetLayerProps> = {
  manifestUrl: { type: "object", value: null, optional: true },
  manifest: { type: "object", value: null, optional: true },
  fetchRowGroup: { type: "function", value: missingFetchRowGroup },
  budget: { type: "number", value: 60_000 },
  maxRanges: { type: "number", value: 32 },
  debounceMs: { type: "number", value: 200 },
  pointProps: { type: "object", value: {}, compare: true },
  lineProps: { type: "object", value: {}, compare: true },
  polygonProps: { type: "object", value: {}, compare: true },
  onPlan: { type: "function", value: null, optional: true },
  onLodLoad: { type: "function", value: null, optional: true },
};

/**
 * A pluggable deck.gl `CompositeLayer` that streams a cloud-optimized GeoParquet
 * artifact: reads the manifest once, turns the current viewport into byte ranges via
 * `planView`, fetches them through the caller-supplied `fetchRowGroup`, builds Arrow
 * batches filtered to each LOD level, and renders whichever GeoArrow sublayer matches
 * what the data actually contains. See this module's docstring for the full rationale
 * and the two reasons it isn't imported from `index.ts` or exercised by `node --test`.
 */
export class COGeoParquetLayer<ExtraPropsT extends object = object> extends CompositeLayer<
  ExtraPropsT & Required<_COGeoParquetLayerProps>
> {
  static override defaultProps: DefaultProps<COGeoParquetLayerProps> = defaultProps;
  static override layerName = "COGeoParquetLayer";

  declare state: {
    manifest: Manifest | null;
    batches: readonly { level: number; batch: import("apache-arrow").RecordBatch }[] | null;
  };

  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _generation = 0;
  /** Cancels the in-flight plan's row-group reads when a newer plan supersedes it. */
  private _abort: AbortController | undefined;

  override initializeState(): void {
    this.state = { manifest: null, batches: null };
    void this._openManifest();
  }

  override finalizeState(): void {
    if (this._timer !== undefined) clearTimeout(this._timer);
    // Removing the layer must not leave its reads running: a plan can be hundreds of range
    // requests, and a layer that is gone will never consume any of them.
    this._abort?.abort();
  }

  override shouldUpdateState({ changeFlags }: UpdateParameters<this>): boolean {
    return changeFlags.propsOrDataChanged || changeFlags.viewportChanged;
  }

  override updateState({ changeFlags }: UpdateParameters<this>): void {
    if (changeFlags.viewportChanged || changeFlags.propsChanged) {
      this._scheduleLoad();
    }
  }

  /** Fetch (or accept) the manifest once, at layer initialization -- mirrors
   *  `viewer/co-geoparquet-layer.js`'s `_open()`, called once from `initializeState`.
   *  A caller whose manifest URL genuinely changes should give the layer a new `id`
   *  (standard deck.gl practice for props that require re-initialization) rather than
   *  expect this layer to notice a changed `manifestUrl` prop on an existing instance. */
  private async _openManifest(): Promise<void> {
    const source = resolveManifestSource(this.props);
    const manifest = source.kind === "inline" ? source.manifest : await readManifest(source.url);
    // Fail loudly on an artifact these layers cannot render at all (WKB, or the legacy
    // pre-`encoding` quantized layout) rather than silently rendering nothing -- see
    // `layer-support.ts`'s `assertRenderableEncoding` docstring. Checked here so it covers
    // both `manifestUrl`- and inline-`manifest`-supplied sources.
    assertRenderableEncoding(manifest.header);
    this.setState({ manifest });
    this._scheduleLoad();
  }

  private _scheduleLoad(): void {
    if (!this.state.manifest) return; // manifest fetch still pending; _openManifest re-schedules once it resolves
    if (this._timer !== undefined) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      void this._load();
    }, this.props.debounceMs);
  }

  private async _load(): Promise<void> {
    const manifest = this.state.manifest;
    if (!manifest) return;
    const generation = (this._generation += 1);

    // Cancel the superseded plan's reads. The `generation` check below already discards
    // their RESULTS, but without this the requests themselves run to completion: a plan can
    // be hundreds of range reads, and panning or zooming for a few seconds stacks thousands
    // of live fetches. Discarding a result is not the same as not doing the work.
    this._abort?.abort();
    const controller = new AbortController();
    this._abort = controller;

    const bbox = viewportBoundsToBbox(this.context.viewport.getBounds());
    const plan = planView(manifest, bbox, this.props.budget, { maxRanges: this.props.maxRanges });
    this.props.onPlan?.({ bbox, plan, manifest });
    if (plan.level < 0) {
      if (generation === this._generation) this.setState({ batches: [] });
      return;
    }

    // `depth` is left undefined: it is inferred per level from what `fetchRowGroup`
    // actually returns (see `view-plan.ts`'s `loadViewPlan` docstring) -- this layer
    // never needs to know it, let alone expose it as a prop.
    let batches;
    try {
      batches = await loadViewPlan(
        manifest, plan, undefined, this.props.fetchRowGroup, controller.signal);
    } catch (e) {
      // An abort here is this layer cancelling its own superseded load -- expected, and not
      // something to surface to the app. Anything else is a real failure and propagates.
      if (isPlanAborted(e) || controller.signal.aborted) return;
      throw e;
    }
    if (generation !== this._generation) return; // superseded by a newer view change
    this.setState({ batches });

    this.props.onLodLoad?.({
      level: plan.level,
      features: batches.reduce((a, b) => a + b.batch.numRows, 0),
      rowGroups: plan.picked.reduce((a, p) => a + p.groups.length, 0),
    });
  }

  renderLayers(): Layer | null | LayersList {
    const batches = this.state.batches;
    if (!batches) return null;
    return batches.map(({ level, batch }) => {
      const family = familyForRecordBatch(batch);
      const id = `L${level}`;
      switch (family) {
        case "Point":
          return new GeoArrowScatterplotLayer(this.getSubLayerProps({ id, ...this.props.pointProps, data: batch }));
        case "LineString":
          return new GeoArrowPathLayer(this.getSubLayerProps({ id, ...this.props.lineProps, data: batch }));
        case "Polygon":
        case "MultiPolygon":
          return new GeoArrowPolygonLayer(this.getSubLayerProps({ id, ...this.props.polygonProps, data: batch }));
      }
    });
  }
}
