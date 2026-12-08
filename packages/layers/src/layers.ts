/**
 * `COGeoParquetLayer` -- a real, pluggable deck.gl `CompositeLayer` for streaming a
 * Hilbert-ordered, LOD-manifested GeoParquet artifact.
 *
 * One plan per viewport, not one per tile -- and an actual `Layer` subclass rather than a
 * factory function keyed on an internal geometry-depth number:
 *
 *   deckgl.setProps({ layers: [ new COGeoParquetLayer({ id, source: "https://host/x.parquet",
 *                                                        pointProps: {...} }) ] })
 *
 * A caller composes it like any other deck.gl layer -- passes props, drops it in
 * `layers: [...]`, lets deck.gl own its lifecycle, picking, and update diffing -- rather
 * than re-invoking a factory on every render. It also never surfaces this package's
 * internal 0-3 "geometry nesting depth" concept: `renderLayers` picks a sublayer purely from
 * what the fetched data turned out to contain (its `ARROW:extension:name`, via
 * `layer-support.ts`'s `familyForRecordBatch`) -- not from any prop the caller had to know
 * or set.
 *
 * ## Where the bytes come from
 *
 * Everything below the plan -- the companion-manifest probe, the manifest vs plain routing,
 * the byte probe, range coalescing, the byte cache, the concurrency gate, abortable reads,
 * the loaders.gl `ParquetSource` read and the per-row-group decode cache -- lives in
 * `source.ts`'s {@link COGeoParquetSource}, a loaders.gl v5 `DataSource`. The layer reads
 * through one, and only through its public surface: `getMetadata` once, then per view
 * `explain` (the plan and the thinning) and `readRowGroups` (the row groups, as they
 * arrive), and `rebuild` to re-thin what it holds without refetching.
 *
 * The `source` prop names it: a Parquet URL, which the layer builds a source for (passing
 * `missingManifest`, `columns`, `concurrency` and `cacheBytes`) and closes when done, or a
 * source the caller built, which the layer never closes. `onSource` hands the source back
 * either way, which is how an app frames the camera (`getMetadata`) and shows wire stats
 * (`getTelemetry`). `parquetUrl` is the deprecated spelling of a string `source`.
 *
 * The source reaches `loaders-reader.ts` and `plain.ts` through **dynamic** `import()`s, so
 * `@loaders.gl/tables` is loaded only once a layer actually opens a file, not by importing
 * the package's main entry. In a browser they resolve as relative URLs
 * next to the compiled output, so the page's import map must be able to resolve THOSE
 * modules' own bare specifiers.
 *
 * ## A bare `.parquet`, with and without a manifest beside it
 *
 * Given a Parquet URL, the source looks for the companion manifest beside it
 * (`buildings.parquet` -> `buildings.gpqm`, the pair `co-geoparquet build` writes) with a
 * one-byte Range GET. Found, reads are planned per viewport from the manifest. Not found,
 * `missingManifest` decides: `"plain"` (the default) reads the file as ordinary GeoParquet --
 * whole file, every row group, no LOD ladder and no viewport planning -- and `"error"` raises
 * `MissingManifestError` through `onError` instead. Both paths yield the same shape -- one
 * drawable row group at a time, in arrival order -- so the per-row-group sublayers and the
 * `(level, group)` key arithmetic are the same code. See the `missingManifest` prop's own
 * docstring for what plain mode structurally does not have.
 *
 * ## Choosing the sublayer
 *
 * `renderLayers` picks from a built-in family -> class table (Scatterplot / Path /
 * Polygon), which covers the common case and nothing more. The `sublayer` prop replaces
 * that table entirely: `(family, props) => Layer | null`, so a consumer can draw
 * `NativeSolidPolygonLayer`, a heatmap, an extruded column layer, or nothing at all,
 * per geometry family, without giving up progressive per-row-group rendering.
 *
 * ## Why this file is not in the public barrel, and not exercised by `node --test`
 *
 * 1. It imports deck.gl, which is an OPTIONAL peer dependency: a consumer that only wants
 *    `COGeoParquetSource` (a Node script, a worker, another renderer) must be able to import
 *    `index.ts` without installing deck.gl. So `index.ts` does not re-export
 *    `COGeoParquetLayer`; a deck.gl app imports it from the package's `layers` subpath
 *    (`"@ready.net/co-geoparquet-layers/dist/layers.js"`), the same way it already imports
 *    deck.gl's own layers from their own modules.
 * 2. Constructing a deck.gl `Layer` and driving it through `initializeState` /
 *    `updateState` / `renderLayers` outside a real `LayerManager` (i.e. outside an
 *    actual `Deck`/`DeckGL` instance with a WebGL context) is not something `node --test`
 *    can exercise meaningfully. The pure logic this class leans on --
 *    prop validation, viewport-bounds-to-`Bbox` conversion, and sublayer-family
 *    selection -- is split into `layer-support.ts` and IS unit tested there, directly
 *    (see that module's docstring for why it's safe to import under plain Node); the
 *    geometry flattening the native layers do is in `native-geometry.ts`, also tested.
 */
import { CompositeLayer } from "@deck.gl/core";
import type { CompositeLayerProps, DefaultProps, Layer, LayersList, UpdateParameters } from "@deck.gl/core";
import type { PathLayerProps, PolygonLayerProps, ScatterplotLayerProps } from "@deck.gl/layers";
import type { Data, RecordBatch, Vector } from "apache-arrow";

import type { Manifest } from "./manifest.js";
import type { Bbox, ViewPlan } from "./query.js";
import type { GeometryFamily } from "./geoarrow.js";
import type { DrawableRowGroup, SimplifyOptions } from "./view-plan.js";
import type { COGeoParquetLoadStats, MissingManifestMode } from "./layer-support.js";
import { DEFAULT_BUDGET, DEFAULT_MAX_RANGES, DEFAULT_SIMPLIFY, familyForRecordBatch, planKeys, removedLayerPropsNotice, resolveLayerSource, retainKeys, rowGroupKey, viewportBoundsToBbox } from "./layer-support.js";
import { createCOGeoParquetSource } from "./source.js";
import { pickWorkerOptions } from "./net.js";
import { NativePathLayer, NativePointLayer, NativePolygonLayer } from "./deck-native.js";
import type { PointLayerClass } from "./deck-native.js";

// The classes the built-in family table uses, for a `sublayer` factory that wants them.
export { NativePathLayer, NativePointLayer, NativePolygonLayer, NativeSolidPolygonLayer, nativeAdmission } from "./deck-native.js";
export type { PointLayerClass } from "./deck-native.js";
import type {
  COGeoParquetExplain, COGeoParquetReadOptions, COGeoParquetSource, COGeoParquetSourceOptions,
} from "./source.js";

/** Info handed to `onPlan`, right after the source plans the current viewport (`explain`) and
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
  /**
   * What to draw: a Parquet URL, or a {@link COGeoParquetSource} the caller built
   * (`createCOGeoParquetSource`, or loaders.gl's `createDataSource(url,
   * [COGeoParquetSourceLoader])`).
   *
   * A URL is handed to `createCOGeoParquetSource` with this layer's `missingManifest`,
   * `columns`, `concurrency` and `cacheBytes`; the layer owns that source and closes it when
   * it is finalized or `source` changes. A source object is used as given and NEVER closed
   * by the layer -- the caller may share it across layers, so its lifetime is the caller's.
   *
   * When it changes (a string by value, an object by identity) the layer closes the old
   * source if it built it, drops every held row group and re-opens. So create a source
   * object ONCE (outside render, or memoised), not per render: a new object every render is
   * a full reload every render.
   *
   * Deliberately not `data`: deck.gl's `data` is async (a string would be fetched whole by
   * deck.gl's own loader) and its changes drive deck.gl's data diffing.
   */
  source?: string | COGeoParquetSource | null;
  /**
   * @deprecated Pass the URL as `source` instead. Kept for this release as a shorthand for a
   * string `source`; setting both to different values is an error (routed to `onError`).
   */
  parquetUrl?: string | null;
  /**
   * What to do when there is no manifest beside the Parquet `source` names (passed to the
   * source the layer builds; ignored for a source object, which carries its own). Default
   * `"plain"`.
   *
   * `"plain"` (the default): read the file as ORDINARY GeoParquet -- the whole thing, on the standard
   * GeoArrow route (**loaders.gl's `ParquetSource`** -> Arrow record batches -> these same
   * per-row-group sublayers; see `plain.ts`, whose `@loaders.gl/tables` peer
   * dependency is optional and dynamically imported only here). One `read({rowGroups: [n]})`
   * per row group, each yielding one Arrow batch drawn as it arrives. The source's `getMetadata` reports `formatSpecificMetadata.source: "plain"`.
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
   *     and `verticesDrawn === verticesDecoded`.
   *
   *   Object identity is still checked, as on the manifest path: `ParquetSource` compares every
   *   response with the length and `ETag` the file was opened at, and a file replaced mid-read
   *   fails with `ObjectChangedError`.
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
  /** Range reads in flight at once, for the source the layer builds; `null` uses `net.ts`'s
   *  default of 8, which is tuned for HTTP/1.1's ~6 connections per origin. Behind an
   *  HTTP/2 CDN this gate becomes the only limiter and 16-32 is the range to try. */
  concurrency?: number | null;
  /** Decode-cache budget in bytes for the source the layer builds; `null` uses its default of
   *  192 MiB. Bounded by bytes, not entries, because row-group sizes vary by two orders
   *  of magnitude. */
  cacheBytes?: number | null;
  /** Serialized Parquet footer bytes, or a URL to fetch them from, for the source the layer
   *  builds; `null` uses the manifest's own footer, or reads the file's when it has none.
   *  See `COGeoParquetSourceOptions.cogeoparquet.footer`. */
  footer?: ArrayBuffer | Uint8Array | string | null;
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
   * top-level columns of the companion Parquet -- the source's `getColumns()` lists them --
   * and nested ones (a struct, a list) are refused.
   *
   * Read once, when the layer builds its source, because it decides how the source reads:
   * give the layer a new `id` to change it. Ignored for a source object (pass `columns` to
   * `createCOGeoParquetSource` instead), and ignored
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
  /** Props forwarded to the internal `NativePointLayer`, used when the artifact's geometry
   *  family turns out to be Point. Ignored otherwise. `layer` picks the deck.gl class that
   *  draws the points (ScatterplotLayer by default; HeatmapLayer, ColumnLayer,
   *  PointCloudLayer or any class with a `getPosition` accessor), and the rest are that
   *  class's props. */
  pointProps: COGeoParquetPointProps;
  /** Props forwarded to the internal `NativePathLayer` (deck.gl's PathLayer), used when the
   *  artifact's geometry family turns out to be LineString. Ignored otherwise. */
  lineProps: Partial<Omit<WithArrowAccessors<PathLayerProps>, "id" | "data" | "getPath">>;
  /** Props forwarded to the internal `NativePolygonLayer` (deck.gl's SolidPolygonLayer for
   *  fills, PathLayer for outlines), used when the artifact's geometry family turns out to be
   *  Polygon or MultiPolygon. Ignored otherwise. */
  polygonProps: Partial<Omit<WithArrowAccessors<PolygonLayerProps>, "id" | "data" | "getPolygon">>;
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
  /**
   * Keep the previous view's row groups drawn, underneath, until the new plan's row groups
   * have all arrived, instead of dropping them as soon as the new plan is known. Removes the
   * blank or half-drawn frames between LOD levels on a zoom, at the cost of drawing both
   * levels for as long as the new one loads. Default `false`.
   */
  keepPreviousView?: boolean;
  /** Called with the current view's plan, right after the source plans it and before any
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
   * The case worth handling specially is `ObjectChangedError` (the
   * reader's `HttpFile` saw a different length or `ETag`): the artifact was overwritten on the server
   * while this session was reading it, so ranges already read are from the previous
   * version and no amount of retrying helps -- an app should tell the user to reload.
   * A superseded plan's cancelled reads are NOT reported here; they are expected.
   *
   * Left unset, a failure while opening the source is re-thrown as an unhandled rejection
   * and one during a load propagates out of the async load, which is loud but hard for an
   * app to present.
   */
  onError?: ((error: unknown) => void) | null;
  /**
   * Called with the source the layer reads through, as soon as `source` resolves to one
   * (before it has opened) -- whether the layer built it from a URL or was handed it -- and
   * with `null` when the layer is finalized or `source` changes to nothing.
   *
   * This is how an app gets at what only the source knows: `getMetadata()` (the artifact's
   * bbox for framing the camera, and in `formatSpecificMetadata` its byte length, ETag and
   * whether it is read through a manifest or as plain GeoParquet), `getColumns()` (a column
   * picker) and `getTelemetry()` (bytes and requests actually on the wire, cache occupancy).
   */
  onSource?: ((source: COGeoParquetSource | null) => void) | null;
};

/** An attribute column given as an accessor: an Arrow `Data` or `Vector` with one value per
 *  row of the batch (a `FixedSizeList<Uint8>` for colours, a float column for widths and
 *  elevations). The native layers read it per drawn object, through the part-to-row map for
 *  multi-part rows. */
export type ArrowColumnAccessor = Data | Vector;

/** A deck.gl props type whose `get*` accessors also take an {@link ArrowColumnAccessor}. */
export type WithArrowAccessors<P> = {
  [K in keyof P]: K extends `get${string}` ? P[K] | ArrowColumnAccessor : P[K];
};

/** `pointProps`: the drawing class in `layer`, plus that class's props. Typed as
 *  ScatterplotLayer's (the default class); other classes' props pass through untyped. */
export type COGeoParquetPointProps = Partial<Omit<WithArrowAccessors<ScatterplotLayerProps>, "id" | "data" | "getPosition">> & {
  layer?: PointLayerClass;
  [key: string]: unknown;
};

/** The props `COGeoParquetLayer` would have handed the built-in sublayer class for one row
 *  group -- a stable `id`, the row group's Arrow `RecordBatch` as `data`, and the matching
 *  `pointProps`/`lineProps`/`polygonProps` -- after `getSubLayerProps`. Passed to
 *  {@link COGeoParquetSublayerFactory} so `new NativePolygonLayer(props)` is enough. */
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
  /** Of {@link rows}, the lines `simplify` hid on a `vertex_err.feature_cap` artifact: still
   *  rows of the batch, with no vertices, and not drawn. `rows - rowsHidden` is what this row
   *  group adds to `onLodLoad`'s `features`. */
  readonly rowsHidden: number;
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
  // `type: "object"` for these nullable strings/numbers: deck.gl's `"number"`/`"string"`
  // prop types want an actual value for their default, and the default here has to be
  // "unset" so the underlying module's own default applies rather than being duplicated in
  // this file. An `"object"` prop compares by identity, which is by value for a string and
  // by identity for a source object -- exactly when `updateState` must re-open.
  source: { type: "object", value: null, optional: true },
  parquetUrl: { type: "object", value: null, optional: true },
  missingManifest: "plain",
  concurrency: { type: "object", value: null, optional: true },
  cacheBytes: { type: "object", value: null, optional: true },
  footer: { type: "object", value: null, optional: true },
  columns: { type: "object", value: null, optional: true, compare: true },
  // `type: "object"` because the value is a number OR `false`, which deck.gl's `"number"`
  // prop type does not admit -- same reason the nullable numbers above are objects.
  simplify: { type: "object", value: DEFAULT_SIMPLIFY },
  budget: { type: "number", value: DEFAULT_BUDGET },
  maxRanges: { type: "number", value: DEFAULT_MAX_RANGES },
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
  keepPreviousView: false,
  onPlan: { type: "function", value: null, optional: true },
  onRowGroup: { type: "function", value: null, optional: true },
  onLodLoad: { type: "function", value: null, optional: true },
  onError: { type: "function", value: null, optional: true },
  onSource: { type: "function", value: null, optional: true },
};

/** Notices already printed by {@link warnOnce}: one line per distinct message per page,
 *  not one per layer re-open. */
const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(message);
}

/**
 * A pluggable deck.gl `CompositeLayer` that streams a cloud-optimized GeoParquet
 * artifact through a {@link COGeoParquetSource}: per viewport it asks the source for a plan
 * (`explain`), reads that plan's row groups (`readRowGroups`) and renders whichever native
 * sublayer matches what the data actually contains. See this module's docstring for the
 * full rationale and the two reasons it isn't imported from `index.ts` or exercised by
 * `node --test`.
 *
 * ## Progressive: one sublayer per ROW GROUP, drawn as it arrives
 *
 * `_load` consumes the source's `readRowGroups` rather than awaiting a whole plan, so the
 * first row group is on screen while the rest are still downloading -- a wide view at a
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
   * reset to its initializer on the FIRST re-render -- a source held that way would let the
   * layer load once and then never re-plan again, because `_scheduleLoad`'s guard would see
   * no source. It only shows up under a real repainting app, never in a test that
   * constructs one layer object and drives it directly.
   */
  declare state: {
    /** What the layer reads through, from the `source`/`parquetUrl` props
     *  (`layer-support.ts`'s `resolveLayerSource`); `null` when neither names anything. */
    source: COGeoParquetSource | null;
    /** Whether THIS layer built `source` (from a URL) and so owns closing it. A source
     *  object the caller passed may be shared with other layers, so it is never closed
     *  here. */
    owned: boolean;
    /** Set once `getMetadata` has resolved for `source` -- the open succeeded, so there is
     *  something to plan against. This is what gates {@link _scheduleLoad}. */
    opened: boolean;
    /** How the open source is read: through a manifest (viewport-planned) or as plain
     *  GeoParquet (the whole file, once). `null` until opened. */
    kind: "manifest" | "plain" | null;
    /** The decoded manifest, for `onPlan` (`formatSpecificMetadata.manifest`); `null` until
     *  opened and on the plain path, which has none. */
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
    /**
     * With `keepPreviousView`: the last COMPLETED view's row groups the current plan does not
     * select, drawn underneath `rowGroups` until the current plan completes. Never more than
     * one previous view: a plan superseded before it completed never becomes "previous".
     */
    outgoing: Map<string, DrawableRowGroup>;
    /** The `qMin` the `outgoing` entries were built at, so one the next plan selects again
     *  can be revived at the right threshold. */
    outgoingQMin: number;
    /** Whether the last plan ran to completion (see `outgoing`). */
    viewComplete: boolean;
    /** Row groups the current plan selected, for `onRowGroup`'s `planned`. */
    plannedGroups: number;
    /** LOD level of the most recent completed plan, so a re-thin -- which happens without a
     *  plan of its own -- can report the same `level` the load did. `-1` before any. */
    lastLevel: number;
    /** True once a plain read has completed, which is what stops the viewport from
     *  re-triggering it: the file is already entirely on screen, and re-streaming it would
     *  rebuild every Arrow batch for `_load` to discard each one, since an entry already
     *  under a key is never replaced. */
    plainLoaded: boolean;
    /** Bumped per plan (and per source change); a load whose generation is stale discards
     *  its results. */
    generation: number;
    /** Cancels the in-flight plan's row-group reads when a newer plan supersedes it. */
    abort: AbortController | null;
    /**
     * The `vertex_err` threshold every held `RecordBatch` was built at -- derived by the
     * source's `explain` from the CAMERA's zoom and the `simplify` prop, and `0` when nothing
     * is being thinned. Held in state because it is what decides whether the batches on
     * screen are still the right ones: while it is unchanged every row group keeps its
     * `RecordBatch` object and its GPU buffers, and when it changes {@link _applySimplify}
     * rebuilds them all from `part` (the source's `rebuild`) with no refetch.
     */
    qMin: number;
    /** The full thinning options `qMin` came with (`explain().simplify`), which arrivals are
     *  built at so they match what is already on screen. `null` until the first explain. */
    simplify: SimplifyOptions | null;
    /** Order of the explains whose thinning may be applied: each `_load`/`_rethin` takes the
     *  next number before awaiting `explain`, and a result older than the last one applied is
     *  dropped, so an explain that resolves late cannot roll the threshold back. */
    thinSeq: number;
    /** The `thinSeq` of the last thinning applied. */
    thinApplied: number;
    /** The debounce between a viewport/prop change and the next plan. */
    timer: ReturnType<typeof setTimeout> | undefined;
    /** The debounce between a `simplify` change and the next re-thin. */
    rethinTimer: ReturnType<typeof setTimeout> | undefined;
    /** Cancels a scheduled render-state flush; see {@link _scheduleFlush}. */
    cancelFlush: (() => void) | undefined;
  };

  override initializeState(): void {
    // Runs ONCE per live layer, not once per constructed object -- see `state`'s docstring.
    // Opening happens in the first `updateState`, which sees `source` change from nothing.
    this.state = {
      source: null, owned: false, opened: false, kind: null, manifest: null,
      rowGroups: new Map(), outgoing: new Map(), outgoingQMin: 0, viewComplete: true, plannedGroups: 0, lastLevel: -1, plainLoaded: false,
      generation: 0, abort: null, qMin: 0, simplify: null, thinSeq: 0, thinApplied: 0,
      timer: undefined, rethinTimer: undefined, cancelFlush: undefined,
    };
  }

  override finalizeState(): void {
    // Removing the layer must not leave its reads running: a plan can be hundreds of range
    // requests, and a layer that is gone will never consume any of them -- and, if this
    // layer built the source, must not leave its decode cache alive either: 192 MiB of
    // decoded row groups retained by a layer nobody can see.
    const had = this._releaseSource();
    // `this` IS the live layer here: finalize is not async.
    if (had) this.props.onSource?.(null);
  }

  /**
   * Stop everything tied to the current source: timers, the scheduled flush, the in-flight
   * plan; close the source if this layer built it. Bumps `generation` so a load or flush
   * already past its await discards its results.
   *
   * @returns whether there was a source to release
   */
  private _releaseSource(): boolean {
    if (this.state.timer !== undefined) clearTimeout(this.state.timer);
    if (this.state.rethinTimer !== undefined) clearTimeout(this.state.rethinTimer);
    this.state.timer = undefined;
    this.state.rethinTimer = undefined;
    this.state.cancelFlush?.();
    this.state.cancelFlush = undefined;
    this.state.generation += 1;
    this.state.abort?.abort();
    this.state.abort = null;
    const source = this.state.source;
    if (source === null) return false;
    if (this.state.owned) void source.close();
    this.state.source = null;
    this.state.owned = false;
    return true;
  }

  /**
   * The live layer object for this id, for reading props from an ASYNC continuation.
   *
   * Same root cause as `state`'s docstring: deck.gl reconstructs the layer object on every
   * re-render and moves `state`/`internalState` onto the new one, so `_open`'s metadata
   * await and the debounced `_load` can both still be running on an instance that has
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
   * Re-open on a `source` change; re-plan on a viewport change, or on a prop change that
   * actually affects the PLAN -- and deliberately not on one that only affects how the row
   * groups already held are drawn.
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
    // The first call sees deck.gl's empty `oldProps`, so this is also the initial open.
    if (props.source !== oldProps.source || props.parquetUrl !== oldProps.parquetUrl) {
      this._reopen();
      return;
    }
    // A `simplify` change re-thins what is held without a plan. A zoom re-thins too, but
    // through the load it also schedules: `_load` settles the threshold before it prunes or
    // reads anything (see {@link _applySimplify}).
    if (props.simplify !== oldProps.simplify) {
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
   * Drop the current source (closing it if this layer built it) and every row group held
   * from it, then open whatever `source`/`parquetUrl` name now. What a `source` change does,
   * and how the layer first opens.
   */
  private _reopen(): void {
    const had = this._releaseSource();
    this.state.opened = false;
    this.state.kind = null;
    this.state.manifest = null;
    this.state.plannedGroups = 0;
    this.state.lastLevel = -1;
    this.state.plainLoaded = false;
    this.state.qMin = 0;
    this.state.simplify = null;
    this.state.viewComplete = true;
    if (this.state.rowGroups.size > 0 || this.state.outgoing.size > 0) {
      this.state.rowGroups.clear();
      this.state.outgoing.clear();
      this._flush();
    }
    void this._open(had);
  }

  /**
   * Resolve the source, report it, and open it -- called from {@link _reopen}.
   *
   * Opening (the companion-manifest probe, the manifest read, or the plain file's metadata)
   * is the source's; what the layer needs from it is that it succeeded, whether it is a
   * manifest or a plain read (`formatSpecificMetadata.source`), and the manifest for
   * `onPlan`. Every failure on the way -- conflicting props, an unreachable or unrenderable
   * artifact, a missing manifest under `missingManifest: "error"` -- is routed through
   * `onError` once.
   *
   * @param hadSource whether a previous source was just released, so `onSource(null)` must
   *   be reported when nothing replaces it
   */
  private async _open(hadSource: boolean): Promise<void> {
    const props = this._live.props;
    // A removed prop (`manifestUrl`, `fetchRowGroup`, ...) would otherwise be dropped by
    // deck.gl without a word, leaving a blank layer. Reported, not thrown: alongside a
    // `source` the layer still draws.
    const removed = removedLayerPropsNotice(props);
    if (removed !== null) {
      if (props.onError) props.onError(new Error(removed));
      else warnOnce(removed);
    }
    let resolved: ReturnType<typeof resolveLayerSource>;
    try {
      resolved = resolveLayerSource(props, (url) => createCOGeoParquetSource(url, this._sourceOptions()));
    } catch (e) {
      if (hadSource) props.onSource?.(null);
      this._fail(e);
      return;
    }
    if (resolved === null) {
      if (hadSource) props.onSource?.(null);
      return;
    }
    const { source, owned } = resolved;
    this.state.source = source;
    this.state.owned = owned;
    // Reported before the open resolves, so an app can await `getMetadata()` itself (to frame
    // the camera on the artifact's bbox) rather than racing the layer's first load.
    props.onSource?.(source);
    let metadata: Awaited<ReturnType<COGeoParquetSource["getMetadata"]>>;
    try {
      metadata = await source.getMetadata({ formatSpecificMetadata: true });
    } catch (e) {
      if (this.state.source !== source) return; // superseded (and closed) meanwhile
      this._fail(e);
      return;
    }
    if (this.state.source !== source) return; // superseded meanwhile
    const specific = metadata.formatSpecificMetadata ?? {};
    this.state.kind = specific["source"] === "plain" ? "plain" : "manifest";
    this.state.manifest = (specific["manifest"] as Manifest | undefined) ?? null;
    this.state.opened = true;
    this._scheduleLoad();
  }

  /** The options a source built from a URL gets: this layer's reader props, with `null`
   *  left out so the source's own defaults apply. Failures are routed by the layer
   *  (`onError`), so the source's own report would only print the same error twice. */
  private _sourceOptions(): COGeoParquetSourceOptions {
    const props = this._live.props;
    // deck.gl's standard `loadOptions` prop: its worker options (`core.worker`,
    // `parquet.workerUrl`, ...) reach loaders.gl's ParquetSource. Read when the source opens.
    const workers = pickWorkerOptions(props.loadOptions as { core?: object; parquet?: unknown } | undefined);
    return {
      core: { ...workers.core, onError: () => {} },
      ...(workers.parquet === undefined ? {} : { parquet: workers.parquet }),
      cogeoparquet: {
        missingManifest: props.missingManifest,
        ...(props.columns === null || props.columns.length === 0 ? {} : { columns: props.columns }),
        ...(props.concurrency === null ? {} : { concurrency: props.concurrency }),
        ...(props.cacheBytes === null ? {} : { cacheBytes: props.cacheBytes }),
        ...(props.footer === null ? {} : { footer: props.footer }),
      },
    };
  }

  /**
   * What to ask the source for the CURRENT view: the viewport's bbox (also what `onPlan`
   * reports), its zoom (which, with `simplify`, sets the thinning threshold), and the
   * planning props. A viewport with no usable zoom (a headless test) plans with no zoom,
   * which thins nothing: the honest answer when nobody has said where the camera is.
   */
  private _readOptions(): { bbox: Bbox; options: COGeoParquetReadOptions } {
    const props = this._live.props;
    const viewport = this.context.viewport;
    const bbox = viewportBoundsToBbox(viewport.getBounds());
    const zoom = viewport.zoom;
    const simplify = props.simplify;
    return {
      bbox,
      options: {
        boundingBox: [[bbox[0], bbox[1]], [bbox[2], bbox[3]]],
        ...(typeof zoom === "number" && Number.isFinite(zoom) ? { zoom } : {}),
        budget: props.budget,
        maxRanges: props.maxRanges,
        ...(props.maxDilation == null ? {} : { maxDilation: props.maxDilation }),
        // `null` reaches here only from untyped callers; it has always meant "no thinning".
        simplify: simplify === null ? false : simplify,
      },
    };
  }

  /**
   * Rebuild every held row group's Arrow batch at `simplify`, if its threshold moved.
   *
   * The whole point of `FeatureBatch` surviving on `RowGroupBatch.part`: thinning is a pure
   * function of the decoded columns plus a threshold, so a camera move that changes the
   * threshold costs an Arrow rebuild (the source's `rebuild`) and nothing else -- no plan,
   * no request, no Parquet decode. (Which is why `simplify` is not a "give the layer a new
   * id" prop like `columns` is: `columns` changes what is READ, this changes only what is
   * drawn from it.)
   *
   * `seq` orders the explains this comes from (`state.thinSeq`): one older than the last
   * applied is dropped. Idempotent for an unchanged threshold -- and it must be, because an
   * arrival has to be built at the same threshold as everything already on screen, which
   * `_load` guarantees by settling it here before it prunes or reads.
   *
   * @returns whether anything changed
   */
  private _applySimplify(simplify: SimplifyOptions, seq: number): boolean {
    if (seq < this.state.thinApplied) return false;
    this.state.thinApplied = seq;
    const qMin = simplify.qMin ?? 0;
    const changed = qMin !== this.state.qMin;
    this.state.qMin = qMin;
    this.state.simplify = simplify;
    const source = this.state.source;
    if (!changed || source === null) return false;
    const rowGroups = this.state.rowGroups;
    // A plain-GeoParquet batch has no `part` to rebuild from, and `rebuild` returns it
    // unchanged -- unreachable in practice, since the source pins the plain path's threshold
    // at 0 and it therefore never moves.
    for (const [key, held] of rowGroups) rowGroups.set(key, source.rebuild(held, simplify));
    return true;
  }

  /** Debounce a re-thin of what is already on screen after a `simplify` change, at the same
   *  `debounceMs` as a load: a slider dragged across values must not rebuild a large plan's
   *  batches per step. */
  private _scheduleRethin(): void {
    // Nothing drawn yet, so nothing to rebuild: the next load settles the threshold before
    // its first arrival is built.
    if (this.state.rowGroups.size === 0) return;
    if (this.state.rethinTimer !== undefined) clearTimeout(this.state.rethinTimer);
    this.state.rethinTimer = setTimeout(() => {
      this.state.rethinTimer = undefined;
      void this._rethin();
    }, this._live.props.debounceMs);
  }

  /** Ask the source what thinning the current view and `simplify` imply, and re-thin to it.
   *  No plan is acted on and no row group is read. */
  private async _rethin(): Promise<void> {
    const source = this.state.source;
    if (source === null || !this.state.opened) return;
    const seq = (this.state.thinSeq += 1);
    let explained: COGeoParquetExplain;
    try {
      explained = await source.explain(this._readOptions().options);
    } catch (e) {
      if (this.state.source !== source) return; // superseded (and closed) meanwhile
      this._fail(e);
      return;
    }
    if (this.state.source !== source) return;
    if (!this._applySimplify(explained.simplify, seq)) return;
    this._flush();
    // Reported through `onLodLoad`, because what just happened is exactly what that
    // callback describes: this view is fully drawn, and here is what it drew. A re-thin
    // has no plan of its own -- no row group moved, no request was made -- so `level` and
    // `rowGroups` come from the last plan that did (`state.lastLevel`), and only the
    // vertex counts and `qMin` are new. Without this a UI that shows the thinning ratio
    // would go stale the moment thinning actually changed, which is the one moment it
    // must not.
    if (this.state.lastLevel >= 0) this._reportLoaded(this.state.lastLevel);
  }

  private _scheduleLoad(): void {
    // `_open` marks the source opened and re-schedules once it has; until then there is
    // nothing to plan against.
    if (this.state.source === null || !this.state.opened) return;
    // A completed plain read is final: the plan is the whole file, so no view change can
    // select anything it has not already got (see `state.plainLoaded`).
    if (this.state.plainLoaded) return;
    if (this.state.timer !== undefined) clearTimeout(this.state.timer);
    this.state.timer = setTimeout(() => {
      this.state.timer = undefined;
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

  /**
   * Plan the current view and stream its row groups in: `source.explain` -> `onPlan` ->
   * settle the threshold -> prune -> `source.readRowGroups` -> the consumer loop.
   */
  private async _load(): Promise<void> {
    const source = this.state.source;
    if (source === null || !this.state.opened) return;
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
    const { bbox, options } = this._readOptions();
    const seq = (this.state.thinSeq += 1);
    let explained: COGeoParquetExplain;
    try {
      explained = await source.explain({ ...options, signal: controller.signal });
    } catch (e) {
      if (controller.signal.aborted) return;
      this._fail(e);
      return;
    }
    if (generation !== this.state.generation) return; // superseded by a newer view change
    const plan: ViewPlan = explained.viewPlan;
    // On the plain path the plan is a constant -- level 0, every row group -- and there is
    // no `onPlan`: nothing about the viewport went into it, so reporting it as a plan would
    // be reporting a decision nobody made (and would hand a viewer a synthetic manifest to
    // draw a Hilbert overlay from, which would be a fiction).
    const plain = this.state.kind === "plain";
    const manifest = this.state.manifest;
    if (!plain && manifest !== null) props.onPlan?.({ bbox, plan, manifest });

    // Before the prune and before any arrival: whatever is already held and whatever is
    // about to land must be drawn at ONE threshold, and this is the point at which the
    // camera that produced `plan` is also the camera the threshold comes from.
    this._applySimplify(explained.simplify, seq);
    // What is on screen is what arrivals are built at -- normally `explained.simplify`, but
    // a re-thin that explained later and resolved first wins (see `state.thinSeq`).
    const simplify = this.state.simplify ?? explained.simplify;

    const rowGroups = this.state.rowGroups;
    if (plan.level < 0) {
      rowGroups.clear();
      this.state.outgoing.clear();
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
    if (props.keepPreviousView) this._keepPrevious(keys, simplify);
    else this.state.outgoing.clear();
    retainKeys(rowGroups, keys);
    this.state.viewComplete = false;
    this._flush();

    // ONE consumer loop for both read paths -- the source yields the same per-row-group shape
    // whether the bytes came through a manifest plan or straight out of loaders.gl's `ParquetSource` -- so
    // the generation check, the insert-never-replace rule, the progress callback and the
    // frame-coalesced flush below are the same code either way.
    const arrivals = source.readRowGroups(plan, { simplify, signal: controller.signal });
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
          level: item.level, group: item.group, rows: item.rows, rowsHidden: item.rowsHidden ?? 0,
          arrived: rowGroups.size, planned: this.state.plannedGroups,
          verticesDecoded, verticesDrawn,
        });
        this._scheduleFlush(generation);
      }
    } catch (e) {
      // ONLY this layer's own cancellation is expected -- `_load` aborts `controller` itself
      // when a newer view supersedes this load (and `finalizeState`/a `source` change does
      // when the source goes away), so `controller.signal.aborted` is the whole test for "we
      // did this".
      //
      // An `AbortError` arriving while our own signal is still live is emphatically NOT
      // that: it is a read that was shared with a plan that has since been superseded and
      // that cancelled it (see `view-plan.ts`'s `ForeignAbortError`).
      // Treating it as cancellation would leave a plan half-drawn with nothing in flight
      // and no error shown -- so it goes to `onError` like any other failure, alongside
      // `ObjectChangedError`, which an app should turn into "the dataset changed, reload".
      if (controller.signal.aborted) return;
      this._fail(e);
      return;
    }
    if (generation !== this.state.generation) return; // superseded by a newer view change
    // Draw the final frame's arrivals now rather than one frame later, so `onLodLoad` never
    // reports a view as loaded while part of it is still waiting on a scheduled flush. The
    // previous view (`keepPreviousView`) goes in the same flush the last arrival does.
    this.state.outgoing.clear();
    this.state.viewComplete = true;
    this._flush();
    // Set only on COMPLETION, so a plain read cancelled or failed part-way is still retried
    // by the next view change rather than left permanently half-drawn.
    if (plain) this.state.plainLoaded = true;

    this.state.lastLevel = plan.level;
    this._reportLoaded(plan.level);
  }

  /**
   * `keepPreviousView`, at the prune: move what the new plan drops into `outgoing` (if the
   * view it belongs to completed), and revive into `rowGroups` anything `outgoing` holds
   * that the new plan selects again -- no refetch, and at the current threshold.
   */
  private _keepPrevious(keys: ReadonlySet<string>, simplify: SimplifyOptions): void {
    const { rowGroups, outgoing, source } = this.state;
    for (const key of keys) {
      const held = outgoing.get(key);
      if (held === undefined) continue;
      outgoing.delete(key);
      if (rowGroups.has(key)) continue;
      const stale = this.state.outgoingQMin !== this.state.qMin && source !== null;
      rowGroups.set(key, stale ? source.rebuild(held, simplify) : held);
    }
    // A plan superseded before it completed never becomes the "previous view": its partial
    // extras are simply dropped, so at most one older view is ever kept.
    if (!this.state.viewComplete) return;
    outgoing.clear();
    for (const [key, held] of rowGroups) if (!keys.has(key)) outgoing.set(key, held);
    this.state.outgoingQMin = this.state.qMin;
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
      features += held.rows - (held.rowsHidden ?? 0);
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
    const { rowGroups, outgoing } = this.state;
    if (rowGroups.size === 0 && outgoing.size === 0) return null;
    const sublayer = this.props.sublayer;
    // One sublayer per ROW GROUP, id'd by its stable `L{level}:{group}` key: that is what
    // lets deck.gl diff the list across plans (unchanged ids keep their sublayer and its
    // GPU buffers, ids that went away are finalized, new ones are added) instead of
    // rebuilding one big per-level layer every time a read lands.
    const layers: Layer[] = [];
    // The previous view (`keepPreviousView`) first, so the new one draws over it. The two
    // maps never share a key (`_keepPrevious`), so neither do their sublayer ids.
    for (const [id, { batch }] of [...outgoing.entries(), ...rowGroups.entries()]) {
      // From the DATA, not from a prop: `familyForRecordBatch` reads the batch's
      // `ARROW:extension:name`, which `geoarrow.ts` wrote from the depth inferred from
      // what the source returned -- so neither this layer nor its caller is ever told a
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
          layers.push(new NativePointLayer(props));
          break;
        case "LineString":
          layers.push(new NativePathLayer(props));
          break;
        case "Polygon":
        case "MultiPolygon":
          layers.push(new NativePolygonLayer(props));
          break;
      }
    }
    return layers;
  }
}
