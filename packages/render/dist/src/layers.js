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
import { GeoArrowPathLayer, GeoArrowPolygonLayer, GeoArrowScatterplotLayer } from "@geoarrow/deck.gl-geoarrow";
import { readManifest } from "./io.js";
import { planView } from "./query.js";
import { loadViewPlan, isPlanAborted } from "./view-plan.js";
import { assertRenderableEncoding, familyForRecordBatch, resolveManifestSource, viewportBoundsToBbox } from "./layer-support.js";
async function missingFetchRowGroup() {
    throw new Error("COGeoParquetLayer: no `fetchRowGroup` prop was supplied. This package has no " +
        "Parquet-reading dependency of its own -- pass a function that turns a picked row " +
        "group's row range into decoded feature columns (see `RowGroupFetcher` in view-plan.ts).");
}
const defaultProps = {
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
export class COGeoParquetLayer extends CompositeLayer {
    static defaultProps = defaultProps;
    static layerName = "COGeoParquetLayer";
    _timer;
    _generation = 0;
    /** Cancels the in-flight plan's row-group reads when a newer plan supersedes it. */
    _abort;
    initializeState() {
        this.state = { manifest: null, batches: null };
        void this._openManifest();
    }
    finalizeState() {
        if (this._timer !== undefined)
            clearTimeout(this._timer);
        // Removing the layer must not leave its reads running: a plan can be hundreds of range
        // requests, and a layer that is gone will never consume any of them.
        this._abort?.abort();
    }
    shouldUpdateState({ changeFlags }) {
        return changeFlags.propsOrDataChanged || changeFlags.viewportChanged;
    }
    updateState({ changeFlags }) {
        if (changeFlags.viewportChanged || changeFlags.propsChanged) {
            this._scheduleLoad();
        }
    }
    /** Fetch (or accept) the manifest once, at layer initialization -- mirrors
     *  `viewer/co-geoparquet-layer.js`'s `_open()`, called once from `initializeState`.
     *  A caller whose manifest URL genuinely changes should give the layer a new `id`
     *  (standard deck.gl practice for props that require re-initialization) rather than
     *  expect this layer to notice a changed `manifestUrl` prop on an existing instance. */
    async _openManifest() {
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
    _scheduleLoad() {
        if (!this.state.manifest)
            return; // manifest fetch still pending; _openManifest re-schedules once it resolves
        if (this._timer !== undefined)
            clearTimeout(this._timer);
        this._timer = setTimeout(() => {
            void this._load();
        }, this.props.debounceMs);
    }
    async _load() {
        const manifest = this.state.manifest;
        if (!manifest)
            return;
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
            if (generation === this._generation)
                this.setState({ batches: [] });
            return;
        }
        // `depth` is left undefined: it is inferred per level from what `fetchRowGroup`
        // actually returns (see `view-plan.ts`'s `loadViewPlan` docstring) -- this layer
        // never needs to know it, let alone expose it as a prop.
        let batches;
        try {
            batches = await loadViewPlan(manifest, plan, undefined, this.props.fetchRowGroup, controller.signal);
        }
        catch (e) {
            // An abort here is this layer cancelling its own superseded load -- expected, and not
            // something to surface to the app. Anything else is a real failure and propagates.
            if (isPlanAborted(e) || controller.signal.aborted)
                return;
            throw e;
        }
        if (generation !== this._generation)
            return; // superseded by a newer view change
        this.setState({ batches });
        this.props.onLodLoad?.({
            level: plan.level,
            features: batches.reduce((a, b) => a + b.batch.numRows, 0),
            rowGroups: plan.picked.reduce((a, p) => a + p.groups.length, 0),
        });
    }
    renderLayers() {
        const batches = this.state.batches;
        if (!batches)
            return null;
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
//# sourceMappingURL=layers.js.map