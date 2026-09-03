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
 * ## Where the bytes come from, and the two ways to say so
 *
 * `fetchRowGroup` stays an injected prop (exactly as `view-plan.ts` requires): a caller
 * with parquet-wasm, DuckDB-WASM or a server-side decoder passes their own, and this
 * package's core has no Parquet dependency.
 *
 * But that is a bad DEFAULT, because it made the layer unusable out of the box: the byte
 * probe, range coalescing, the byte cache, the concurrency gate, abortable reads, the
 * hyparquet decode and the per-row-group decode cache all had to be rebuilt by every
 * consumer (~500 lines, all of which the demo viewer had written and none of which is
 * viewer-specific). So when `fetchRowGroup` is NOT supplied, this layer resolves the
 * companion Parquet URL from the manifest's own `parquet` header field
 * (`layer-support.ts`'s `resolveParquetUrl`) and builds the default hyparquet-backed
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
 * `hyparquet-compressors` specifiers -- see `viewer/index.html` for a worked example.
 *
 * ## Choosing the sublayer
 *
 * `renderLayers` picks from a built-in family -> class table (Scatterplot / Path /
 * Polygon), which covers the common case and nothing more. The `sublayer` prop replaces
 * that table entirely: `(family, props) => Layer | null`, so a consumer can draw
 * `GeoArrowSolidPolygonLayer`, a heatmap, an extruded column layer, or nothing at all,
 * per geometry family, without giving up progressive per-row-group rendering. That was the
 * one reason the demo viewer ran its own copy of this layer's whole update loop.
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
import { streamViewPlan } from "./view-plan.js";
import { assertRenderableEncoding, familyForRecordBatch, planKeys, resolveManifestSource, resolveParquetUrl, retainKeys, rowGroupKey, viewportBoundsToBbox } from "./layer-support.js";
const defaultProps = {
    manifestUrl: { type: "object", value: null, optional: true },
    manifest: { type: "object", value: null, optional: true },
    fetchRowGroup: { type: "function", value: null, optional: true },
    // `type: "object"` for these three nullable numbers/strings, matching `manifestUrl`
    // above: deck.gl's `"number"` prop type wants an actual number for its default, and the
    // default here has to be "unset" so the underlying module's own default applies rather
    // than being duplicated in this file.
    parquetUrl: { type: "object", value: null, optional: true },
    concurrency: { type: "object", value: null, optional: true },
    cacheBytes: { type: "object", value: null, optional: true },
    columns: { type: "object", value: null, optional: true, compare: true },
    budget: { type: "number", value: 60_000 },
    maxRanges: { type: "number", value: 32 },
    debounceMs: { type: "number", value: 200 },
    pointProps: { type: "object", value: {}, compare: true },
    lineProps: { type: "object", value: {}, compare: true },
    polygonProps: { type: "object", value: {}, compare: true },
    sublayer: { type: "function", value: null, optional: true },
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
 * the first row group is on screen while the rest are still downloading -- a statewide
 * California buildings view is 8 row groups / 1.70 MB at the viewer's default 5,000-row
 * budget and 512 row groups / 103.90 MB at its unlimited one, where waiting for the last
 * one is the difference between 137 ms and five and a half seconds before anything is
 * visible. Each row group
 * becomes its own sublayer under the stable id `L{level}:{group}`, which is what makes a
 * view change cheap in the ordinary case: deck.gl matches sublayers by id, so the row
 * groups a pan still selects keep their sublayers AND their `data` prop object (see
 * `state.rowGroups` and `layer-support.ts`'s `retainKeys`) and are not re-uploaded to the
 * GPU, while the ones it dropped are finalized and the ones it gained are added.
 */
export class COGeoParquetLayer extends CompositeLayer {
    static defaultProps = defaultProps;
    static layerName = "COGeoParquetLayer";
    initializeState() {
        // Runs ONCE per live layer, not once per constructed object -- see `state`'s docstring.
        this.state = {
            manifest: null, rowGroups: new Map(), fetchRowGroup: null, ownedFetcher: null,
            plannedGroups: 0, generation: 0, abort: null, timer: undefined, cancelFlush: undefined,
        };
        void this._open();
    }
    finalizeState() {
        if (this.state.timer !== undefined)
            clearTimeout(this.state.timer);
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
            this.props.onFetcher?.(null); // `this` IS the live layer here: finalize is not async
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
    get _live() {
        return this.getCurrentLayer() ?? this;
    }
    /** Route a real failure to `onError`, or re-throw if the app did not ask for one. Never
     *  called for THIS layer's own cancelled load (`state.abort`), which is expected rather
     *  than a failure -- but called for an abort that came from anywhere else, since a read
     *  cancelled by something other than the current plan is data silently missing. */
    _fail(error) {
        const onError = this._live.props.onError;
        if (onError)
            onError(error);
        else
            throw error;
    }
    shouldUpdateState({ changeFlags }) {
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
     * right ones, and re-streaming them would rebuild ~100 Arrow batches -- decode-cache
     * hits, so no network, but real work -- only for `_load` to discard every one of them,
     * since an entry already under a key is never replaced. Switching sublayer type is
     * exactly this case, and it is the reason the demo viewer used to run its own copy of
     * this whole loop.
     */
    updateState({ props, oldProps, changeFlags }) {
        if (changeFlags.viewportChanged ||
            props.budget !== oldProps.budget ||
            props.maxRanges !== oldProps.maxRanges) {
            this._scheduleLoad();
        }
    }
    /**
     * Fetch (or accept) the manifest once, and settle on how row groups will be read --
     * mirrors `viewer/co-geoparquet-layer.js`'s `_open()`, called once from
     * `initializeState`. A caller whose manifest URL genuinely changes should give the layer
     * a new `id` (standard deck.gl practice for props that require re-initialization)
     * rather than expect this layer to notice a changed `manifestUrl` prop on an existing
     * instance; the same goes for `fetchRowGroup`/`parquetUrl`.
     *
     * Both halves must happen before the first plan can fetch anything, and both can fail
     * in ways an app wants to show rather than crash on (an unreachable manifest, an
     * artifact these layers cannot render, a manifest with no companion Parquet named), so
     * the whole thing is wrapped once and routed through `onError`.
     */
    async _open() {
        try {
            const source = resolveManifestSource(this.props);
            const manifest = source.kind === "inline" ? source.manifest : await readManifest(source.url);
            // Fail loudly on an artifact these layers cannot render at all (WKB, or the legacy
            // pre-`encoding` quantized layout) rather than silently rendering nothing -- see
            // `layer-support.ts`'s `assertRenderableEncoding` docstring. Checked here so it
            // covers both `manifestUrl`- and inline-`manifest`-supplied sources.
            assertRenderableEncoding(manifest.header);
            this.state.fetchRowGroup =
                this._live.props.fetchRowGroup ?? await this._openDefaultFetcher(manifest);
            this.setState({ manifest });
            this._scheduleLoad();
        }
        catch (e) {
            this._fail(e);
        }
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
    async _openDefaultFetcher(manifest) {
        const props = this._live.props;
        const parquetUrl = resolveParquetUrl(manifest, props);
        const { createHyparquetFetcher } = await import("./hyparquet.js");
        const fetcher = createHyparquetFetcher({
            parquetUrl,
            // The manifest is handed over, not just its `parquet` field: with manifest layout
            // 0.2 it carries every byte range the read needs, so the fetcher never fetches the
            // Parquet footer at all (see `hyparquet.ts`'s "Footer-free geometry reads").
            manifest,
            ...(props.concurrency === null ? {} : { concurrency: props.concurrency }),
            ...(props.cacheBytes === null ? {} : { cacheBytes: props.cacheBytes }),
            ...(props.columns === null || props.columns.length === 0 ? {} : { columns: props.columns }),
        });
        this.state.ownedFetcher = fetcher;
        // Reported before `ready` resolves, so an app can await `ready` itself (to frame the
        // camera on the artifact's bbox) rather than racing the layer's first plan.
        this._live.props.onFetcher?.(fetcher);
        return fetcher.fetchRowGroup;
    }
    _scheduleLoad() {
        // `_open` sets both together and re-schedules once it has; until then there is nothing
        // to plan against and nothing to read with.
        if (!this.state.manifest || this.state.fetchRowGroup === null)
            return;
        if (this.state.timer !== undefined)
            clearTimeout(this.state.timer);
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
    _flush() {
        this.state.cancelFlush?.();
        this.state.cancelFlush = undefined;
        this.setState({ rowGroups: this.state.rowGroups });
        this.setNeedsUpdate();
    }
    /**
     * Coalesce a burst of arrivals into ONE state update per animation frame.
     *
     * A statewide plan is 8 row groups at the viewer's default budget and up to 512 at its
     * unlimited one (128 for the same view of the line artifact), most of which land within a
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
    _scheduleFlush(generation) {
        if (this.state.cancelFlush !== undefined)
            return;
        if (typeof requestAnimationFrame === "function") {
            const handle = requestAnimationFrame(() => {
                this.state.cancelFlush = undefined;
                if (generation === this.state.generation)
                    this._flush();
            });
            this.state.cancelFlush = () => { cancelAnimationFrame(handle); };
            return;
        }
        const timer = setTimeout(() => {
            this.state.cancelFlush = undefined;
            if (generation === this.state.generation)
                this._flush();
        }, 16);
        this.state.cancelFlush = () => { clearTimeout(timer); };
    }
    async _load() {
        const manifest = this.state.manifest;
        const fetchRowGroup = this.state.fetchRowGroup;
        if (!manifest || fetchRowGroup === null)
            return;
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
        const bbox = viewportBoundsToBbox(this.context.viewport.getBounds());
        const plan = planView(manifest, bbox, props.budget, { maxRanges: props.maxRanges });
        props.onPlan?.({ bbox, plan, manifest });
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
        // `depth` is left undefined: it is inferred per row group from what `fetchRowGroup`
        // actually returns (see `view-plan.ts`'s `streamViewPlan` docstring) -- this layer
        // never needs to know it, let alone expose it as a prop.
        try {
            for await (const item of streamViewPlan(manifest, plan, undefined, fetchRowGroup, controller.signal)) {
                if (generation !== this.state.generation)
                    return; // superseded by a newer view change
                const key = rowGroupKey(item.level, item.group);
                // Insert, never REPLACE. A row group's contents are immutable -- `(level, group)`
                // names bytes in the file -- so an entry already under this key holds the same
                // geometry, and keeping it keeps the `RecordBatch` object deck.gl has already
                // uploaded. Overwriting it with the freshly built (equal) batch would be invisible
                // and cost a re-upload of everything the two views have in common.
                if (!rowGroups.has(key))
                    rowGroups.set(key, item);
                // Per ARRIVAL, not per flush: this is the only progress signal that moves while a
                // view loads, and coalescing it to the frame (as the repaint is) would make it a
                // worse progress bar for no saving -- it is a callback, not a re-render.
                props.onRowGroup?.({
                    level: item.level, group: item.group, rows: item.rows,
                    arrived: rowGroups.size, planned: this.state.plannedGroups,
                });
                this._scheduleFlush(generation);
            }
        }
        catch (e) {
            // ONLY this layer's own cancellation is expected -- `_load` aborts `controller` itself
            // when a newer view supersedes this load (and `finalizeState` does when the layer goes
            // away), so `controller.signal.aborted` is the whole test for "we did this".
            //
            // An `AbortError` arriving while our own signal is still live is emphatically NOT
            // that: it is a read that was shared with a plan that has since been superseded and
            // that the buffer layer could not re-issue (see `buffer.ts`'s `ForeignAbortOptions`).
            // Treating it as cancellation is what left a plan half-drawn with nothing in flight
            // and no error shown -- so it goes to `onError` like any other failure, alongside
            // `ObjectChangedError`, which an app should turn into "the dataset changed, reload".
            if (controller.signal.aborted)
                return;
            this._fail(e);
            return;
        }
        if (generation !== this.state.generation)
            return; // superseded by a newer view change
        // Draw the final frame's arrivals now rather than one frame later, so `onLodLoad` never
        // reports a view as loaded while part of it is still waiting on a scheduled flush.
        this._flush();
        props.onLodLoad?.({
            level: plan.level,
            // Summed over ENTRIES, which after the prune above are exactly this plan's row
            // groups -- including any it inherited from the previous view without re-fetching.
            features: [...rowGroups.values()].reduce((a, e) => a + e.rows, 0),
            rowGroups: plan.picked.reduce((a, p) => a + p.groups.length, 0),
        });
    }
    /** This layer's per-family prop bag, the one the built-in table would have used and the
     *  one a `sublayer` factory is handed for the same family. */
    _familyProps(family) {
        switch (family) {
            case "Point": return this.props.pointProps;
            case "LineString": return this.props.lineProps;
            case "Polygon":
            case "MultiPolygon": return this.props.polygonProps;
        }
    }
    renderLayers() {
        const rowGroups = this.state.rowGroups;
        if (rowGroups.size === 0)
            return null;
        const sublayer = this.props.sublayer;
        // One sublayer per ROW GROUP, id'd by its stable `L{level}:{group}` key: that is what
        // lets deck.gl diff the list across plans (unchanged ids keep their sublayer and its
        // GPU buffers, ids that went away are finalized, new ones are added) instead of
        // rebuilding one big per-level layer every time a read lands.
        const layers = [];
        for (const [id, { batch }] of rowGroups.entries()) {
            // From the DATA, not from a prop: `familyForRecordBatch` reads the batch's
            // `ARROW:extension:name`, which `geoarrow.ts` wrote from the depth inferred from
            // what the fetcher returned -- so neither this layer nor its caller is ever told a
            // geometry depth.
            const family = familyForRecordBatch(batch);
            const props = this.getSubLayerProps({ id, ...this._familyProps(family), data: batch });
            if (sublayer) {
                // A factory that returns null draws nothing for this row group -- the fetch and
                // decode still happened, which is exactly what a "is the leak in rendering?" bisect
                // needs.
                const built = sublayer(family, props);
                if (built)
                    layers.push(built);
                continue;
            }
            switch (family) {
                case "Point":
                    layers.push(new GeoArrowScatterplotLayer(props));
                    break;
                case "LineString":
                    layers.push(new GeoArrowPathLayer(props));
                    break;
                case "Polygon":
                case "MultiPolygon":
                    layers.push(new GeoArrowPolygonLayer(props));
                    break;
            }
        }
        return layers;
    }
}
//# sourceMappingURL=layers.js.map