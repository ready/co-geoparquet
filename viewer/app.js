/**
 * Demo viewer for @ready.net/co-geoparquet-layers: loads a cloud-optimized GeoParquet artifact (manifest +
 * companion Parquet) and draws it with `COGeoParquetLayer` -- switching between deck.gl
 * layer types that make sense for whatever geometry family the loaded artifact actually
 * turns out to be (derived from the data, not hardcoded per dataset).
 *
 * ## This file is a CONSUMER of the layer now, not a second implementation of it
 *
 * It used to be both. Everything that turns a manifest URL into pixels -- the byte-length
 * probe, the range coalescing planned from the Parquet footer, the evicting byte cache,
 * the concurrency gate, the abortable range reads and their wire counters, the hyparquet
 * decode into `FeatureBatch`, the byte-bounded per-row-group decode cache, and the
 * plan/prune/stream/repaint loop over `streamViewPlan` -- lived HERE, ~500 lines of it,
 * because the layer then left all of it to its caller (a `fetchRowGroup` prop, since
 * removed) to stay Parquet-reader-agnostic. That made this demo a poor demo: it showed how to rebuild the
 * package rather than how to use it, and any real consumer would have had to copy it.
 *
 * All of it now lives in the package (`buffer.ts` for the wire, `hyparquet.ts` for the
 * reader, `source.ts` for the `COGeoParquetSource`, `layers.ts` for the loop), and what remains here is what a demo should
 * be: the props, the callbacks, and the HUD.
 *
 *   - `sublayer` is the whole reason this used to run its own render loop. The layer's
 *     built-in family -> class table has one choice per family; this HUD offers several
 *     (Scatterplot / Heatmap / Column / Point cloud for points, Polygon outline / Solid
 *     for polygons), which the factory prop now expresses directly. See
 *     `buildSublayerFactory` for why a NEW function object per layer-type change is the
 *     mechanism, not a workaround.
 *   - `onPlan` feeds the manifest inspector and the Hilbert overlay (`state.lastPlan`).
 *   - `onRowGroup` feeds the arrived/planned progress figure, and is where the geometry
 *     FAMILY becomes known (from the data, on the first arrival) -- which is what decides
 *     which layer buttons are offered.
 *   - `onLodLoad` feeds the whole-view HUD numbers.
 *   - `onSource` hands over the `COGeoParquetSource` the layer built for itself, which is
 *     the only place the artifact's bbox (for `fitToArtifact`), its true byte length, and
 *     the wire/cache counters behind the "downloaded" table and `__cogpDiag` come from.
 *   - `onError` shows a failure in the HUD instead of the console -- including
 *     `ObjectChangedError`, i.e. "this artifact was replaced on the server mid-session,
 *     reload", which is the one failure a retry cannot fix.
 *
 * ## Where things come from
 *
 * - `@ready.net/co-geoparquet-layers` itself: consumed by RELATIVE PATH from its compiled output
 *   (`../packages/layers/dist/src/*.js`), no npm publish, per this demo's brief. Note the
 *   actual build output lives at `dist/src/*.js`, not `dist/*.js` as package.json's
 *   `main`/`types` claim (tsconfig.json's `rootDir: "."` + `include: ["src/**", "test/**"]`
 *   makes tsc preserve the `src/` subfolder under `outDir: "dist"`) -- a pre-existing
 *   mismatch in that package's package.json, not something this viewer needed to fix since
 *   it never goes through package resolution at all.
 * - deck.gl (`@deck.gl/core`, `@deck.gl/layers`, `@deck.gl/geo-layers`,
 *   `@deck.gl/aggregation-layers`) and `@geoarrow/deck.gl-geoarrow` + its `apache-arrow` /
 *   `@geoarrow/geoarrow-js` peers: loaded from **esm.sh**, not jsdelivr's `/+esm`. Both
 *   bundle an npm package into a browser-ready ES module with no build step, but jsdelivr's
 *   `/+esm` resolves each package's dependencies INDEPENDENTLY, and for this exact package
 *   set that produces two different modules both named `@luma.gl/core` at slightly
 *   different versions (one via `@deck.gl/core`'s own direct dependency, another via
 *   `@luma.gl/engine`'s nested one) -- confirmed directly: even `import "@deck.gl/core"`
 *   ALONE from jsdelivr's `/+esm`, nothing else, throws `luma.gl - multiple versions
 *   detected` at construction time, across every deck.gl 9.3.x patch tried (the same CDN, pinned the same way, now serves
 *   10.0.0-alpha.2). esm.sh's `?deps=`
 *   query param lets a caller pin shared/nested dependencies explicitly so the whole
 *   graph converges on one version each; `DEPS` below does that for every package shared
 *   across this import graph (`@deck.gl/*` and `apache-arrow`), confirmed empirically (a
 *   `Deck` instance constructs and a `GeoArrowScatterplotLayer` renders real data with this
 *   exact set). This matters beyond just avoiding a thrown error: the browser's module
 *   cache treats two `import`s of the identical resolved URL as one singleton module, so
 *   `@ready.net/co-geoparquet-layers`'s own `apache-arrow`-built `RecordBatch` (via the import map in
 *   index.html) and `@geoarrow/geoarrow-js`'s internal `instanceof Struct`/`instanceof
 *   List` runtime type checks need to share the same class identities -- a version mismatch
 *   here would fail silently (no thrown error, just geometry nobody recognizes) rather than
 *   loudly. The import map maps the same specifiers to the same URLs, so the copies
 *   `layers.js` and this file each import are one module, not two.
 * - Parquet reading: `hyparquet` + `hyparquet-compressors` (co-geoparquet writes zstd-compressed
 *   Parquet), from jsdelivr's `/+esm`. This file no longer imports them -- the package's
 *   `dist/src/hyparquet.js` does, and `COGeoParquetSource` reaches that module through a
 *   dynamic `import("./hyparquet.js")` from `source.js`, on the manifest path only. That
 *   compiled module still carries BARE specifiers (`"hyparquet"`,
 *   `"hyparquet-compressors"`), which a page has to resolve, so index.html's import map now
 *   names them alongside `apache-arrow`, `@deck.gl/core` and
 *   `@geoarrow/deck.gl-geoarrow` -- the four bare specifiers the compiled
 *   `dist/src/*.js` actually contain at runtime.
 */
import { COGeoParquetLayer } from "../packages/layers/dist/src/layers.js";

// Every package below that can appear more than once in the dependency graph (deck.gl's
// own family, plus apache-arrow) is pinned to the SAME set via esm.sh's `?deps=` query
// param -- see the docstring above for why. Static `import ... from` specifiers must be
// string literals (unlike dynamic `import()`), hence the query string is spelled out in
// full on each line rather than built from a shared constant -- keep these in sync with
// index.html's import map by hand if a version ever changes.
import { Deck, WebMercatorViewport } from "https://esm.sh/@deck.gl/core@10.0.0-alpha.2?deps=@deck.gl/core@10.0.0-alpha.2,@deck.gl/layers@10.0.0-alpha.2,@deck.gl/geo-layers@10.0.0-alpha.2,@deck.gl/aggregation-layers@10.0.0-alpha.2,@deck.gl/extensions@10.0.0-alpha.2,@deck.gl/mesh-layers@10.0.0-alpha.2,@luma.gl/core@10.0.0-beta.3,@luma.gl/engine@10.0.0-beta.3,@luma.gl/graph@10.0.0-beta.3,@luma.gl/shaders@10.0.0-beta.3,@loaders.gl/core@5.0.1,apache-arrow@21.2.0";
import { BitmapLayer, PathLayer, ScatterplotLayer, TextLayer, SolidPolygonLayer } from "https://esm.sh/@deck.gl/layers@10.0.0-alpha.2?deps=@deck.gl/core@10.0.0-alpha.2,@deck.gl/layers@10.0.0-alpha.2,@deck.gl/geo-layers@10.0.0-alpha.2,@deck.gl/aggregation-layers@10.0.0-alpha.2,@deck.gl/extensions@10.0.0-alpha.2,@deck.gl/mesh-layers@10.0.0-alpha.2,@luma.gl/core@10.0.0-beta.3,@luma.gl/engine@10.0.0-beta.3,@luma.gl/graph@10.0.0-beta.3,@luma.gl/shaders@10.0.0-beta.3,@loaders.gl/core@5.0.1,apache-arrow@21.2.0";
import { TileLayer, MVTLayer } from "https://esm.sh/@deck.gl/geo-layers@10.0.0-alpha.2?deps=@deck.gl/core@10.0.0-alpha.2,@deck.gl/layers@10.0.0-alpha.2,@deck.gl/geo-layers@10.0.0-alpha.2,@deck.gl/aggregation-layers@10.0.0-alpha.2,@deck.gl/extensions@10.0.0-alpha.2,@deck.gl/mesh-layers@10.0.0-alpha.2,@luma.gl/core@10.0.0-beta.3,@luma.gl/engine@10.0.0-beta.3,@luma.gl/graph@10.0.0-beta.3,@luma.gl/shaders@10.0.0-beta.3,@loaders.gl/core@5.0.1,apache-arrow@21.2.0";
import {
  GeoArrowScatterplotLayer,
  GeoArrowPathLayer,
  GeoArrowPolygonLayer,
  GeoArrowSolidPolygonLayer,
  GeoArrowHeatmapLayer,
  GeoArrowColumnLayer,
  GeoArrowPointCloudLayer,
} from "https://esm.sh/@geoarrow/deck.gl-geoarrow@0.4.2?deps=@deck.gl/core@10.0.0-alpha.2,@deck.gl/layers@10.0.0-alpha.2,@deck.gl/geo-layers@10.0.0-alpha.2,@deck.gl/aggregation-layers@10.0.0-alpha.2,@deck.gl/extensions@10.0.0-alpha.2,@deck.gl/mesh-layers@10.0.0-alpha.2,@luma.gl/core@10.0.0-beta.3,@luma.gl/engine@10.0.0-beta.3,@luma.gl/graph@10.0.0-beta.3,@luma.gl/shaders@10.0.0-beta.3,@loaders.gl/core@5.0.1,apache-arrow@21.2.0";

// Two more independently-deletable, decoupled panels, ported from the reference viewer's
// `manifest-inspector.js` / `hilbert-overlay.js` (see those files' own docstrings for what
// changed in the port). Neither imports anything deck.gl/GeoArrow-specific except the three
// plain layer classes `hilbertLayers` draws with -- passed in below, not read off a global.
import { ManifestInspector, rowGroupChainHTML } from "./manifest-inspector.js";
import { hilbertLayers } from "./hilbert-overlay.js";

// HUD explanations live on `data-tip` attributes in index.html and open on hover or focus.
// `initTooltips` is idempotent, so the panels that rebuild part of themselves call it again
// rather than tracking which triggers they have already bound.
import { initTooltips } from "./tooltip.js";

const $ = (id) => document.getElementById(id);
const fmtB = (b) => (b > 1e6 ? (b / 1e6).toFixed(2) + " MB" : (b / 1e3).toFixed(1) + " KB");

// ---- Datasets ---------------------------------------------------------------------
//
// Only the MANIFEST url is listed. The companion Parquet is resolved by the layer from the
// manifest's own `parquet` header field, relative to the manifest URL
// (`layer-support.ts#resolveParquetUrl`), and the artifact's geometry nesting depth comes
// from the Parquet's own GeoParquet `geo` metadata -- so a dataset entry carries no facts
// about the file's shape at all any more. (Both `parquet:` and `depth:` used to live here
// because this file did the reading itself.)
//
// Datasets shipped with the repo, so the published viewer needs no external storage and
// no bucket name is baked into a public page. Anything larger is loaded by URL at runtime
// (see `loadRemote` below) rather than being hardcoded here.
//
// A URL-loaded entry carries EITHER `manifest` (a `.gpqm`) or `parquet` (the file itself,
// whose manifest the layer looks for beside it -- see `cogpLayer`). The shipped entries are
// always the former: they are artifacts, and their manifests ship with them.
const DATASETS = {
  tx: {
    label: "Texas — 5M points (47.5 MB)",
    manifest: "./data/tx.gpqm",
  },
};

/**
 * Merge in the local dataset list, if there is one.
 *
 * `datasets.local.js` is gitignored: it names a bucket, and a bucket hostname names whoever
 * owns it, which does not belong in a public repository. Absent -- a fresh clone, a fork,
 * the deployed docs site -- this resolves to nothing and the viewer offers the bundled
 * artifact plus the `load by URL` box, exactly as before. The 404 the dynamic import logs in
 * that case is expected and harmless; `viewer/devserver.mjs` answers with an empty module so
 * it does not appear during local development.
 *
 * Awaited before the first render so the buttons appear in one pass rather than shifting
 * under the pointer.
 */
async function loadLocalDatasets() {
  try {
    const mod = await import("./datasets.local.js");
    for (const d of mod.default ?? []) {
      if (!d?.id || !d?.manifest) continue;
      DATASETS[d.id] = { label: d.label ?? d.id, manifest: d.manifest };
    }
    // Only a GENERATED list says this (see docs/.vitepress/stage-viewer.mts): the staged
    // site knows whether `data/tx.*` was actually staged, and the viewer cannot. A
    // hand-written list exports nothing here, which leaves the bundled default alone --
    // the right answer in a checkout, where the file is present and costs no network.
    return mod.bundledAvailable;
  } catch {
    /* no local list; the bundled artifact is the whole menu */
    return undefined;
  }
}

/** The dataset to open when no `?url=` named one: the bundled artifact, unless the build
 *  that produced this page told us it is not there, in which case the first one that is. */
function defaultDatasetId(bundledAvailable) {
  if (bundledAvailable === false) {
    const first = Object.keys(DATASETS).find((id) => id !== "tx");
    if (first) return first;
  }
  return "tx";
}

/** Key under which a URL-loaded artifact is registered, replacing any previous one. */
const REMOTE_ID = "remote";

// ---- Layer registry, keyed by GeoArrow geometry family ----------------------------
//
// This IS a hardcoded correspondence table -- but from FAMILY to which deck.gl layer
// CLASSES are geometrically valid for it (you cannot feed lines to a Scatterplot
// layer), not from dataset to a fixed set of layers. Which family applies to the
// CURRENTLY loaded artifact is derived from the data: `COGeoParquetLayer` reads it off
// each row group's Arrow batch (`familyForRecordBatch`) and passes it to the `sublayer`
// factory below, so this table only answers "given that family, which layers make sense"
// -- exactly the axis the task asks not to hardcode (no polygon layer offered for point
// data, etc).
//
// Arc / Trips / Geohash (also shipped by @geoarrow/deck.gl-geoarrow) are deliberately
// NOT offered for any family here: Arc needs source+target position columns, Trips needs
// per-vertex timestamps, and Geohash needs a geohash-string column -- none of which
// co-geoparquet's manifest/Parquet schema produces (docs/FORMAT.md "Output encoding": `geometry` +
// `lod_level` only). Offering them would mean fabricating data to feed them, not
// "deriving what's sensible from the data actually loaded".
//
// GeoArrowTextLayer is also omitted: unlike every other accessor here (a plain callback,
// `{index, data} => value`), its `getText` prop is typed as a literal
// `arrow.Data<arrow.Utf8>` -- a materialized Arrow Utf8 column, not an accessor function.
// Wiring it would mean building that column by hand (Utf8 offset + UTF-8 byte buffers)
// purely for this demo; skipped as out of scope, noted here rather than silently dropped.
// Ordinal, coarsest first, and monotonic in lightness so the levels read in order rather
// than as six unrelated hues: pale sand for L0 (the level every view fetches, so the one
// that should carry) down through ember to madder, then two blues for the deep levels only a
// close zoom reaches. The two ends are the HUD's own accents -- madder is `--wire`, the last
// blue is `--index` lightened to stay legible on a dark basemap -- so the map and the panel
// are one palette rather than two.
const LOD_COLORS = [
  [244, 234, 213], [235, 179, 78], [209, 106, 60],
  [154, 59, 43], [110, 106, 140], [74, 123, 168],
];

/**
 * The same LOD colour, lifted where it is too dark to read on the HUD's panel.
 *
 * The map's ramp spans near-white sand to a deep madder, and it is drawn on a basemap, not
 * on the panel. The panel is darker still, so the ramp's dark end loses contrast against it
 * exactly where the HUD needs to name a level. Blending those stops toward the panel's text
 * colour keeps the hue -- a reader still pairs the swatch with what is on the map -- without
 * asking them to find deep rust on near-black.
 *
 * Applied only below a luminance threshold: the light stops already read, and lifting them
 * further would flatten the ramp's own ordering.
 */
function lodInk(level) {
  const [r, g, b] = LOD_COLORS[Math.max(0, level) % LOD_COLORS.length];
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  if (lum >= 0.42) return `rgb(${r},${g},${b})`;
  // Toward `--ink` (#e6e3da), by more the darker the stop is.
  const k = Math.min(0.55, (0.42 - lum) * 1.6);
  const mix = (c, t) => Math.round(c + (t - c) * k);
  return `rgb(${mix(r, 230)},${mix(g, 227)},${mix(b, 218)})`;
}

/** Palette for a CATEGORICAL attribute column, indexed by a hash of the value -- so the
 *  same class gets the same colour in every row group without anyone having to enumerate
 *  the categories first (a viewer never sees the whole column: it only ever holds the row
 *  groups the current view selected). Okabe-Ito, which is colour-blind safe. */
const CATEGORY_COLORS = [
  [230, 159, 0], [86, 180, 233], [0, 158, 115], [240, 228, 66],
  [0, 114, 178], [213, 94, 0], [204, 121, 167], [160, 160, 160],
];


// Sequential, for a NUMERIC attribute column read min-to-max: one warm progression that
// falls steadily in lightness, so a reader can order two patches by eye without a legend
// lookup. Deliberately not the LOD ramp -- these two encode different things and should not
// be mistaken for each other.
const RAMP = [[244, 238, 222], [233, 197, 124], [216, 140, 70], [178, 80, 45], [124, 42, 32]];

/** FNV-1a, so a category's colour is stable across row groups, sessions and reloads --
 *  which a "first seen wins" counter would not be, since row groups arrive in network
 *  order. */
function categoryColor(value) {
  const s = String(value);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return CATEGORY_COLORS[Math.abs(h) % CATEGORY_COLORS.length];
}

function rampColor(t) {
  const clamped = Math.max(0, Math.min(1, t));
  const at = clamped * (RAMP.length - 1);
  const lo = Math.floor(at);
  const hi = Math.min(RAMP.length - 1, lo + 1);
  const f = at - lo;
  return [0, 1, 2].map((c) => Math.round(RAMP[lo][c] + f * (RAMP[hi][c] - RAMP[lo][c])));
}

/** Colour for a feature whose chosen attribute is null -- distinct from every ramp and
 *  palette colour, because "no value" is a real answer a map should show as one. */
const NO_VALUE_COLOR = [110, 118, 132];

/**
 * Colour by whatever `state.colorColumn` names: `lod_level` (this format's own field, and
 * the default -- always present on the RecordBatch, built from the manifest's layer index,
 * even on an artifact written without a `lod_level` column) or a passthrough attribute
 * column the layer was asked to carry.
 *
 * Attribute columns arrive as extra fields on the row group's `RecordBatch` -- that is what
 * `@ready.net/co-geoparquet-layers`'s `columns` prop buys (`geoarrow.ts#buildRecordBatch` builds one Arrow
 * field per requested column) -- so an accessor is a plain `getChild(name).get(index)`,
 * exactly like the `lod_level` one this file has always had. Numeric columns ramp over the
 * domain observed so far; string columns take a hashed palette entry.
 */
function attributeColor({ index, data }) {
  const column = data.data.getChild(state.colorColumn);
  if (!column) return NO_VALUE_COLOR;
  const value = column.get(index);
  if (value === null || value === undefined) return NO_VALUE_COLOR;
  if (typeof value !== "number" && typeof value !== "bigint") return categoryColor(value);
  const [lo, hi] = state.domain ?? [0, 1];
  return rampColor(hi > lo ? (Number(value) - lo) / (hi - lo) : 0.5);
}

/** The row's LOD level, or 0 for a batch that carries no such column.
 *
 * Every batch on the MANIFEST path has one -- the layer fills it from the manifest layer
 * the row group was found in, even for an artifact written without a `lod_level` column.
 * A PLAIN GeoParquet's batch is the file's own table, so it has the column only if the file
 * happens to have one; there is one level either way (a file with no manifest has no LOD
 * ladder), so 0 is the answer rather than a fallback. */
function lodOf({ index, data }) {
  const column = data.data.getChild("lod_level");
  return column ? column.get(index) : 0;
}
function lodColor({ index, data }) {
  if (state.colorColumn) return attributeColor({ index, data });
  const lvl = lodOf({ index, data });
  return LOD_COLORS[lvl % LOD_COLORS.length];
}
function lodElevation({ index, data }) {
  return 60 + lodOf({ index, data }) * 45;
}

// `build(props)` receives everything `COGeoParquetLayer` would have handed its own
// built-in sublayer class for this row group -- a stable per-row-group `id`, the row
// group's `RecordBatch` as `data`, already run through `getSubLayerProps` -- so each entry
// only has to add what makes it that KIND of layer. The id in particular is the layer's to
// own, not this file's: it is derived from `(level, group)`, so deck.gl matches sublayers
// across plans by id and hands the surviving ones the identical `data` object, skipping
// re-upload of geometry already on the GPU. (This file used to mint those ids itself, via
// an `rgLayerId(kind, level, group)` helper; the kind was never needed for identity, only
// the row group was.)
function buildLayerRegistry() {
  const registry = {
    Point: [
      {
        id: "scatterplot", label: "Scatterplot",
        build: (props) => new GeoArrowScatterplotLayer({
          ...props, pickable: true, opacity: 0.85,
          getFillColor: lodColor, radiusUnits: "pixels", getRadius: 3,
          radiusMinPixels: 1.5, radiusMaxPixels: 6,
        }),
      },
      {
        // The one entry here that progressive rendering changes the LOOK of, not just the
        // timing: a heatmap normalises weights within its own data, so one layer per row
        // group normalises per row group rather than over the whole view. Kept as-is --
        // every alternative (buffering until the plan completes, or re-concatenating every
        // arrival into one batch) gives up either first pixels or the identity-stable
        // `data` prop that keeps a pan off the upload path, for a demo layer.
        id: "heatmap", label: "Heatmap",
        build: (props) => new GeoArrowHeatmapLayer({
          ...props, radiusPixels: 40, intensity: 1, threshold: 0.02,
        }),
      },
      {
        id: "column", label: "Column (extruded)",
        build: (props) => new GeoArrowColumnLayer({
          ...props, pickable: true,
          diskResolution: 6, radius: 18, extruded: true,
          getElevation: lodElevation, getFillColor: lodColor,
        }),
      },
      {
        id: "pointcloud", label: "Point cloud",
        build: (props) => new GeoArrowPointCloudLayer({
          ...props, pickable: true, pointSize: 3, getColor: lodColor,
        }),
      },
    ],
    LineString: [
      {
        id: "path", label: "Path",
        build: (props) => new GeoArrowPathLayer({
          ...props, pickable: true,
          getColor: lodColor, getWidth: 2, widthUnits: "pixels", widthMinPixels: 1,
        }),
      },
    ],
    Polygon: [
      {
        id: "polygon", label: "Polygon (outline)",
        build: (props) => new GeoArrowPolygonLayer({
          ...props, pickable: true, stroked: true, filled: false,
          getLineColor: lodColor, getLineWidth: 1, lineWidthUnits: "pixels", lineWidthMinPixels: 1,
        }),
      },
      {
        id: "solid", label: "Solid polygon (filled)",
        build: (props) => new GeoArrowSolidPolygonLayer({
          ...props, pickable: true, filled: true, getFillColor: lodColor,
        }),
      },
    ],
  };
  registry.MultiPolygon = registry.Polygon;
  return registry;
}
const LAYER_REGISTRY = buildLayerRegistry();

/**
 * Frame a newly loaded artifact: centre on its bbox and zoom to fit its full extent.
 *
 * Runs on every dataset load. Without it, loading a California artifact while the map sits
 * over Texas plans and fetches perfectly correctly and draws nothing, because none of the
 * fetched rows are on screen -- which reads as "broken" rather than "you are looking at the
 * wrong state". Framing the whole extent is also the view that shows what this format is
 * for: the coarsest LOD level over the entire dataset, one round trip.
 *
 * The bbox comes from the artifact's own metadata, via the source's `getMetadata()`
 * (`formatSpecificMetadata.bbox`), so this works for a pasted URL with
 * nothing known about it in advance. Artifacts without a readable bbox simply keep the
 * current camera. Moving the camera is enough to make the layer re-plan -- its own
 * `updateState` sees the viewport change -- so nothing has to be kicked by hand here.
 */
function fitToArtifact(bbox) {
  if (!bbox) return;
  const [w, s, e, n] = bbox;

  const spanLon = Math.max(1e-6, e - w);
  const spanLat = Math.max(1e-6, n - s);
  // Mercator latitude spans stretch, so compare against a widened latitude span rather
  // than degrees directly; the 0.4 backs the zoom off enough to leave a margin.
  const zoom = Math.max(0, Math.min(14,
    Math.log2(360 / Math.max(spanLon, spanLat * 1.6)) - 0.4));
  currentViewState = {
    ...currentViewState,
    longitude: (w + e) / 2,
    latitude: (s + n) / 2,
    zoom,
  };
  deckInstance.setProps({ initialViewState: currentViewState });
  repaint();
}

// ---- App state ----------------------------------------------------------------------

const state = {
  datasetId: null,
  /** From `onPlan` -- the layer fetches and decodes the manifest, this file just observes
   *  the one it used, which is what the inspector and the Hilbert overlay read. */
  manifest: null,
  /**
   * Where the current load's byte offsets came from, from the source's `getMetadata()` -- `"manifest"`,
   * `"footer"` or `"plain"`; `null` before anything has opened.
   *
   * Worth its own field rather than being read off `state.manifest`, because `"plain"` is
   * exactly the case where there IS no manifest: a manifest-less file produces no `onPlan`,
   * so `state.manifest` stays null and "nothing loaded yet" and "loaded, but not an
   * artifact" would otherwise be indistinguishable. Several controls below turn on that
   * distinction (see `renderSimplifyNote` and `renderSimplifies`).
   */
  source: null,
  family: null,
  layerId: null,
  budget: 5000,
  // Vector is the default basemap, not raster: the reference viewer's own comment on its
  // raster strategy explains why ("flashes on a big zoom jump because the TileLayer has no
  // tiles cached for the destination zoom; the other three never do") -- vector is the
  // better default behavior, not just a preference.
  // `?basemap=none|raster|vector` so a leak can be bisected without clicking: the basemap
  // is a deck.gl TileLayer whose cache this app does not own, and a crash log showing heap
  // growth with `none` selected would rule it out.
  basemap: new URLSearchParams(location.search).get("basemap") || "vector",
  /**
   * What to do when a pasted `.parquet` URL has no manifest beside it -- the layer's
   * `missingManifest` prop. This demo defaults to `"plain"` (the layer itself defaults to
   * `"error"`): a pasted `.parquet` link renders through the GeoArrow layers rather than failing. The cost is that `"plain"`
   * downloads the entire file, which for the artifacts this format exists to serve is
   * gigabytes; the layer warns with the real size, and the HUD's "offsets from" row says
   * `plain (whole file, <size>)`.
   *
   * `?missingManifest=error` presets the strict mode, the same way `?basemap=` presets the
   * basemap, so a link can refuse a whole-file download on a mistyped URL.
   */
  missingManifest:
    new URLSearchParams(location.search).get("missingManifest") === "error" ? "error" : "plain",
  /**
   * The `COGeoParquetSource` `COGeoParquetLayer` built for itself, handed over by
   * `onSource`. The only source for the artifact's bbox/byte length (`getMetadata()`) and
   * for the wire and cache counters (`getTelemetry()`) the "downloaded" table and
   * `__cogpDiag` report -- all of which this file used to own as `state.wire` /
   * `state.cache` / `state.fileBytes`.
   */
  dataSource: null,
  /** Baseline `getTelemetry()` at the start of the current plan, so the HUD can show bytes and
   *  requests for THIS VIEW rather than for the session. */
  wire0: null,
  /** Row groups arrived / selected by the current plan, from `onRowGroup`. */
  arrived: 0,
  plannedGroups: 0,
  /** Plans the layer has run this session -- the counter that shows whether a zoom gesture
   *  is spawning plans faster than they can drain. */
  plans: 0,
  /**
   * Screen-pixel tolerance handed to the layer's `simplify` prop -- how far a dropped vertex
   * is allowed to move the line -- or `false` for off.
   *
   * A pure render-side switch either way: the layer reads the `vertex_err` column whenever
   * the artifact advertises it, whatever this says, so toggling is an Arrow rebuild from the
   * decode cache and never a refetch.
   */
  simplify: 1,
  /** From `onRowGroup`/`onLodLoad`: vertices decoded vs. actually uploaded for this view,
   *  and the `vertex_err` threshold they were thinned at. */
  verticesDecoded: 0,
  verticesDrawn: 0,
  qMin: 0,
  fileBytes: 0,
  // Hilbert overlay + manifest inspector state (see hilbert-overlay.js / manifest-inspector.js).
  hilbert: "off", // 'off' | 'curve' | 'both' | 'rowgroups'
  hilbertLabels: false,
  hilbertOrder: null, // null = auto (orderForBounds)
  lastPlan: null, // { bbox, plan } from the most recent onPlan, for the overlay
  pickedRg: null,
  /** The companion Parquet's top-level columns, from `dataSource.getColumns()` -- `null` until the
   *  attribute panel asks for them, because asking reads the footer. */
  schemaColumns: null,
  /** Attribute column currently colouring the map, or `null` for `lod_level`. Also what the
   *  layer is asked to CARRY (`columns: [colorColumn]`), which is why changing it gives the
   *  layer a new id: the source reads different columns. */
  colorColumn: null,
  /** `[min, max]` observed so far for a numeric `colorColumn`, widened as row groups
   *  arrive. A viewer never holds the whole column -- only the row groups the current view
   *  selected -- so there is no such thing as the true domain here; this is the honest one,
   *  and `domainKey` below is what makes deck.gl recolour when it widens. */
  domain: null,
  domainKey: "",
  /** Row-group keys already folded into `domain`, so a repaint does not rescan them. */
  domainSeen: new Set(),
  /** Whether the camera has been framed on the current dataset. `fitToArtifact` must fire
   *  once per DATASET, not once per source: picking an attribute column rebuilds the layer
   *  (and therefore its source), and yanking the camera back to the whole state because
   *  the user chose a colour would be maddening. */
  fitted: null,
};

/** `?norender=1` bisects a memory leak: fetching, decoding and Arrow batch construction
 *  all still run inside `COGeoParquetLayer`, but the `sublayer` factory below builds
 *  nothing from the result (returning `null` is how the layer's factory prop says "draw
 *  nothing for this row group"). If heap still climbs with this on, the leak is in
 *  fetch/decode/cache; if it goes flat, it is the render layers holding onto batches or
 *  GPU buffers. */
const NO_RENDER = new URLSearchParams(location.search).has("norender");

const inspector = new ManifestInspector("mi");

/** Resolvers waiting for the next `onLodLoad` -- how `__cogpZoom` awaits a load it no
 *  longer drives itself, since there is no update loop in this file to await. */
let loadWaiters = [];

// ---- deck.gl setup --------------------------------------------------------------------

// The contiguous United States, framed to the window. This is what the map shows until an
// artifact loads (and for good if none does -- no `?url=`, or the shipped Texas artifact is
// absent from a deployment): a recognisable, whole-country view rather than an arbitrary
// city at street zoom. Every successful load then re-frames to that artifact's own bbox via
// `fitToArtifact`, so this never competes with the data.
const USA_BOUNDS = [[-125.0, 24.5], [-66.9, 49.5]];
function usaViewState() {
  const { longitude, latitude, zoom } = new WebMercatorViewport({ width: innerWidth, height: innerHeight })
    .fitBounds(USA_BOUNDS, { padding: 24 });
  return { longitude, latitude, zoom, pitch: 0, bearing: 0 };
}
const INITIAL_VIEW_STATE = usaViewState();
let currentViewState = INITIAL_VIEW_STATE;
let pendingOverlayRepaint = null;

function bboxOf(viewState) {
  const vp = new WebMercatorViewport({ ...viewState, width: innerWidth, height: innerHeight });
  const b = vp.getBounds();
  return [b[0], b[1], b[2], b[3]];
}

// Basemap strategies, ported from the reference viewer's `basemap()` (`viewer/index.html`).
// OSM shortbread v1 schema, verified there by decoding real tiles: water_polygons (Polygon)
// · water_lines (LineString) · streets (LineString, .kind/.rail) · boundaries (LineString) ·
// buildings (Polygon) · *_labels (skipped). binary:false so accessors see plain GeoJSON with
// properties.layerName.
const WATER = [15, 27, 45, 255];
const LAND = [24, 32, 46, 255];
const WATER_EDGE = [38, 62, 96, 200];
const STREET = [64, 78, 100, 210];
const TRANSPARENT = [0, 0, 0, 0];
const STREET_WIDTH = {
  motorway: 2.6, trunk: 2.2, primary: 1.8, secondary: 1.4, tertiary: 1.1,
  residential: 0.7, unclassified: 0.7, living_street: 0.6, service: 0.5, track: 0.4, rail: 0.6,
};

function basemapLayers() {
  if (state.basemap === "none") return [];

  if (state.basemap === "raster") {
    // Kept as an option, but NOT the default: it flashes on a big zoom jump because the
    // TileLayer has no tiles cached for the destination zoom; vector never does.
    return [
      new TileLayer({
        id: "raster-base",
        minZoom: 0,
        maxZoom: 19,
        tileSize: 256,
        data: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
        renderSubLayers: (props) =>
          new BitmapLayer(props, {
            data: null,
            image: props.data,
            opacity: 0.35,
            bounds: [props.tile.boundingBox[0][0], props.tile.boundingBox[0][1], props.tile.boundingBox[1][0], props.tile.boundingBox[1][1]],
          }),
      }),
    ];
  }

  // vector (default): shortbread ships no land polygon below ~z6, so a background paint
  // layer goes underneath -- every real vector style does this.
  const background = new SolidPolygonLayer({
    id: "base-vector-bg",
    data: [{ polygon: [[-180, -85], [180, -85], [180, 85], [-180, 85]] }],
    getPolygon: (d) => d.polygon,
    getFillColor: LAND,
    filled: true,
    stroked: false,
    pickable: false,
  });
  return [
    background,
    new MVTLayer({
      id: "base-vector",
      data: "https://vector.openstreetmap.org/shortbread_v1/{z}/{x}/{y}.mvt",
      binary: false,
      minZoom: 0,
      maxZoom: 14,
      refinementStrategy: "best-available",
      // 600 was far too many. With `binary: false` each cached tile is a set of GeoJSON
      // FEATURE OBJECTS, not typed arrays, and a dense OSM shortbread tile runs to several
      // MB in that form -- so the cache alone could hold multiple GB. A logged zoom session
      // reached 3042 MB of heap against a 4192 MB limit while this viewer's own artifact
      // data accounted for 9.4 MB of it, which is the profile of a basemap cache, not a
      // data-path leak. A viewport shows tens of tiles; a few screens' worth is ample.
      maxCacheSize: 40,
      stroked: true,
      filled: true,
      pickable: false,
      getFillColor: (f) => {
        const l = f.properties.layerName;
        if (l === "ocean" || l === "water_polygons") return WATER;
        if (l === "land") return LAND;
        if (l === "buildings") return [34, 42, 56, 255];
        return TRANSPARENT;
      },
      getLineColor: (f) => {
        const l = f.properties.layerName;
        if (l === "ocean" || l === "water_polygons" || l === "water_lines") return WATER_EDGE;
        if (l === "boundaries") return [104, 120, 146, 170];
        if (l === "streets") return f.properties.rail ? [56, 66, 84, 130] : STREET;
        return TRANSPARENT;
      },
      getLineWidth: (f) => {
        const l = f.properties.layerName;
        if (l === "streets") return STREET_WIDTH[f.properties.kind] ?? 0.7;
        if (l === "water_lines") return 0.8;
        if (l === "boundaries") return 1.2;
        return 0;
      },
      lineWidthUnits: "pixels",
      lineWidthMinPixels: 0.4,
      lineWidthMaxPixels: 4,
      pointType: "circle",
      getPointRadius: 0,
      pointRadiusMaxPixels: 0,
      updateTriggers: { getFillColor: 1, getLineColor: 1, getLineWidth: 1 },
    }),
  ];
}

const deckInstance = new Deck({
  canvas: "deck-canvas",
  initialViewState: INITIAL_VIEW_STATE,
  controller: true,
  onViewStateChange: ({ viewState }) => {
    currentViewState = viewState;
    // Re-planning is `COGeoParquetLayer`'s job now (it debounces the viewport change
    // itself), so this only has to rebuild the layers whose geometry is computed from the
    // CAMERA rather than from the data: the Hilbert overlay. Debounced at the same 180ms
    // this file used to debounce the whole update loop at, because the overlay is ~1,000
    // cells and rebuilding it per frame of a drag is visible.
    if (state.hilbert !== "off") {
      clearTimeout(pendingOverlayRepaint);
      pendingOverlayRepaint = setTimeout(repaint, 180);
    }
    return viewState;
  },
  onError: (err) => showError(err),
  layers: basemapLayers(),
});

// ---- The layer ------------------------------------------------------------------------

/**
 * A NEW factory function object per layer-type change, deliberately.
 *
 * deck.gl compares function props by identity, so handing `COGeoParquetLayer` a different
 * `sublayer` is what marks it for update and re-runs its `renderLayers` -- rebuilding one
 * sublayer per row group from the `RecordBatch`es it ALREADY HOLDS, with no new plan and no
 * refetch (the layer's `updateState` re-plans only on a viewport / `budget` / `maxRanges`
 * change, precisely so a render-only prop change costs nothing). That is what makes
 * "switch Scatterplot to Heatmap" instant, and it is the behaviour this file used to get by
 * running its own copy of the layer's whole update loop.
 *
 * The factory itself reads `state.layerId` at call time rather than closing over the chosen
 * definition, so an arrival landing between the click and the next frame still draws with
 * the newly chosen layer type.
 */
function buildSublayerFactory() {
  return (family, props) => {
    // The geometry family arrives FROM THE DATA (the layer read it off this row group's
    // Arrow batch), on the first row group rather than after the plan completes -- which is
    // what lets the layer buttons be offered while the first pixels are already up.
    noteFamily(family);
    if (NO_RENDER) return null;
    const defs = LAYER_REGISTRY[family] ?? [];
    const chosen = defs.find((d) => d.id === state.layerId) ?? defs[0];
    if (!chosen) return null;
    noteDomain(props.id, props.data);
    // `updateTriggers` on the colour accessor, keyed by the column AND the numeric domain:
    // deck.gl caches generated attributes per sublayer, so without this a row group drawn
    // before the domain widened would keep its old colours while its neighbours got new
    // ones. Colouring by `lod_level` has a constant key, so it costs nothing there.
    return chosen.build({
      ...props,
      updateTriggers: { ...props.updateTriggers, getFillColor: state.domainKey, getColor: state.domainKey },
    });
  };
}

/**
 * Fold one row group's numeric attribute values into `state.domain`.
 *
 * Once per row group (`domainSeen`), not once per repaint: a pan re-renders every sublayer
 * it kept, and rescanning a whole plan's worth of values on every frame of a drag -- up to
 * 512 row groups and 466,050 features for a statewide buildings view at the unlimited
 * budget -- would be the most expensive thing this file does. The domain only ever widens, so a row group
 * dropped from the view does not narrow it back -- which is what keeps colours stable while
 * panning instead of re-normalising under the cursor.
 */
function noteDomain(id, batch) {
  if (!state.colorColumn || state.domainSeen.has(id)) return;
  state.domainSeen.add(id);
  const column = batch?.getChild?.(state.colorColumn);
  if (!column) return;
  let [lo, hi] = state.domain ?? [Infinity, -Infinity];
  let numeric = false;
  for (let i = 0; i < column.length; i++) {
    const value = column.get(i);
    if (typeof value !== "number" && typeof value !== "bigint") continue;
    const n = Number(value);
    if (!Number.isFinite(n)) continue;
    numeric = true;
    if (n < lo) lo = n;
    if (n > hi) hi = n;
  }
  if (!numeric) return;
  state.domain = [lo, hi];
  const key = `${state.colorColumn}:${lo}:${hi}`;
  if (key !== state.domainKey) {
    state.domainKey = key;
    renderAttrLegend();
  }
}
let sublayerFactory = buildSublayerFactory();

/**
 * The one data layer. Reconstructed on every `repaint()` -- which is how deck.gl is meant
 * to be driven: layers are immutable prop descriptors, and deck.gl matches them across
 * renders by `id`, so the SAME `COGeoParquetLayer` instance state (manifest, source, the
 * row groups on screen) survives every repaint. The `id` carries the dataset, so switching
 * datasets is what tears the old one down -- and its `finalizeState` is what disposes the
 * source, cancelling in-flight reads and dropping the decode cache.
 *
 * One URL is the only input: the layer's `source` is always the PARQUET, and the layer
 * looks for the manifest beside it (and, per `missingManifest`, either fails or reads the
 * file as plain GeoParquet). A dataset named by its `.gpqm` is handed over as its companion
 * Parquet -- the same name, `.parquet` (`sourceUrlOf`) -- with `missingManifest: "error"`,
 * since a manifest the user named must exist. The geometry nesting depth and the geometry
 * family are read from the artifact itself.
 */
/** The Parquet URL a dataset is read from: its own `parquet`, or the companion of its
 *  `manifest` (`x.gpqm` -> `x.parquet`, the pair `co-geoparquet build` writes). */
function sourceUrlOf(ds) {
  return ds.parquet ?? ds.manifest.replace(/\.gpqm(?=$|[?#])/i, ".parquet");
}

function cogpLayer() {
  const ds = DATASETS[state.datasetId];
  if (!ds) return [];
  return [
    new COGeoParquetLayer({
      // The chosen attribute column is part of the id, deliberately. `columns` decides how
      // the layer's source READS -- geometry alone (footer-free, for a 0.2 artifact) or
      // geometry plus attribute chunks located from the footer -- and the layer settles
      // that once, when it initializes. A new id is how deck.gl is told to start over, and
      // it is the same thing a dataset switch does.
      //
      // `missingManifest` joins the id for a `.parquet` dataset for exactly the same
      // reason: the layer probes for the manifest once, when it initializes, so flipping the
      // toggle has to re-open the layer or it would change nothing. It is left OUT of the id
      // for a `.gpqm` dataset, where it is pinned to "error" (a manifest the user named must
      // exist), so it never changes and including it would throw away a loaded artifact on
      // an irrelevant click.
      // ...EXCEPT on a plain read, where it deliberately is not. A manifest-less file is
      // read as its whole TABLE -- every column comes along, because there is nothing to
      // select from and no footer step to pay for -- so choosing a colour column needs no
      // different read, and tearing the layer down for one would re-download the entire
      // file to show data it already holds. `state.source` only becomes `"plain"` after the
      // first `ready`, by which point `loadDataset` has already reset `colorColumn` to
      // null, so this pins the component at its initial value rather than changing it.
      id: `co-geoparquet-${state.datasetId}-${state.source === "plain" ? "geometry" : state.colorColumn ?? "geometry"}` +
        (ds.parquet ? `-${state.missingManifest}` : ""),
      source: sourceUrlOf(ds),
      missingManifest: ds.parquet ? state.missingManifest : "error",
      // Ignored on the plain path (see above), so it is not sent there at all.
      ...(state.colorColumn && state.source !== "plain" ? { columns: [state.colorColumn] } : {}),
      budget: state.budget,
      // Thinning is a RENDER-side prop, not a read-side one: the layer reads the column
      // whenever the artifact advertises it, and it rides inside the geometry's own byte
      // range -- so changing this rebuilds the Arrow batches the layer already holds and
      // never refetches. Hence it is absent from the id above, unlike `columns`.
      simplify: state.simplify,
      // The viewer's own 180ms feel, rather than the layer's more conservative 200ms
      // default -- this is the number the "zoom hard and watch `inflight`" reproduction in
      // devserver.mjs was tuned against.
      debounceMs: 180,
      sublayer: sublayerFactory,
      onPlan: onPlan,
      onRowGroup: onRowGroup,
      onLodLoad: onLodLoad,
      onSource: onSource,
      onError: showError,
    }),
  ];
}

/** Redraw with the current basemap, the data layer, and the overlay layers -- no
 *  re-planning and no refetching, since all three are pure functions of state the layer
 *  already holds. Used by every UI control (hilbert toggle, labels, basemap, layer type). */
function repaint() {
  deckInstance.setProps({ layers: [...basemapLayers(), ...cogpLayer(), ...overlayLayers()] });
}

// ---- Layer callbacks ------------------------------------------------------------------

/** Observes every plan the layer makes, BEFORE its fetch -- the same `{bbox, plan,
 *  manifest}` the inspector and the Hilbert overlay need, and the point at which the
 *  "this view" byte/request baseline is taken. */
function onPlan({ bbox, plan, manifest }) {
  state.manifest = manifest;
  state.lastPlan = { bbox, plan };
  state.plans += 1;
  state.arrived = 0;
  const wire = state.dataSource?.getTelemetry();
  state.wire0 = wire ? { bytes: wire.bytes, requests: wire.requests } : null;
  inspector.observe({ bbox, plan, manifest });
  // Only now is the manifest in hand, so only now can the note say whether this artifact
  // has a `vertex_err` column at all.
  renderSimplifies();
  renderSimplifyNote();
  finishRemoteUi();
}

/** The one figure that moves WHILE a view loads: row groups drawn so far out of what the
 *  current plan selected. */
function onRowGroup({ arrived, planned, verticesDecoded, verticesDrawn }) {
  state.arrived = arrived;
  state.plannedGroups = planned;
  state.verticesDecoded = verticesDecoded;
  state.verticesDrawn = verticesDrawn;
  updateProgress();
}

function onLodLoad(stats) {
  state.plannedGroups = stats.rowGroups;
  state.verticesDecoded = stats.verticesDecoded;
  state.verticesDrawn = stats.verticesDrawn;
  state.qMin = stats.qMin;
  updateHud(stats);
  const waiting = loadWaiters;
  loadWaiters = [];
  for (const resolve of waiting) resolve();
}

/**
 * The layer built its `COGeoParquetSource` for itself (from `source`'s URL), and hands it
 * over here.
 *
 * The `null` the layer sends on finalize is deliberately IGNORED: a dataset switch gives
 * the layer a new id, and deck.gl initializes the incoming layer before it finalizes the
 * outgoing one, so acting on that `null` would risk clearing the source the new layer had
 * just published. `loadDataset` clears `state.dataSource` itself, at the one moment it is
 * actually stale.
 */
function onSource(dataSource) {
  if (!dataSource) return;
  state.dataSource = dataSource;
  // A fresh source reads different columns, so nothing learned from the previous one's
  // batches applies; the footer schema does (it describes the file, not the read).
  state.domain = null;
  state.domainKey = state.colorColumn ? `${state.colorColumn}:pending` : "";
  state.domainSeen = new Set();
  dataSource.getMetadata({ formatSpecificMetadata: true }).then(({ formatSpecificMetadata }) => {
    const { bbox, byteLength, etag, source, footerReason } = formatSpecificMetadata;
    // A stale `ready` from a dataset that has since been switched away from must not move
    // the camera or relabel the HUD.
    if (state.dataSource !== dataSource) return;
    // Before anything else: `plain` is what several controls below key off, and a plain
    // load never produces the `onPlan` that would otherwise have told this file anything.
    state.source = source;
    renderSimplifies();
    renderSimplifyNote();
    state.fileBytes = byteLength;
    $("filetotal").textContent = fmtB(byteLength);
    // Shown because it is the thing that makes a mid-session artifact replacement
    // detectable rather than silent (see `buffer.ts`'s ETag pinning): a dash here means the
    // host exposes no `ETag` and reads are UNPINNED.
    $("pin").textContent = etag ? etag.replace(/^"|"$/g, "").slice(0, 18) : "unpinned";
    $("pin").className = etag ? "v hi" : "v warn";
    // The headline number of manifest layout 0.2: `manifest` means the Parquet footer was
    // never fetched, and `footerReason` names what a 0.1 artifact is missing. `plain` is a
    // different statement entirely -- there is no manifest, so the whole file is being read
    // -- and it says so rather than showing a bare word that looks like a third layout.
    $("src").textContent = source === "plain"
      ? `plain (whole file, ${fmtB(byteLength)})`
      : source;
    $("src").className = source === "manifest" ? "v hi" : "v warn";
    $("src").title = footerReason ?? "every byte offset came from the manifest";
    // Only now is it known that there was no manifest, so only now can the dataset button
    // say so (see `loadRemote`).
    const ds = DATASETS[state.datasetId];
    if (source === "plain" && ds && ds.basename && !ds.plain) {
      ds.plain = true;
      ds.label = `URL: ${ds.basename} (plain GeoParquet)`;
      renderDatasetButtons();
    }
    // A plain load produces no `onPlan` (there is no plan), so the "load" button's own
    // re-enable has to happen here -- this is the first signal that the URL opened at all.
    finishRemoteUi();
    // Framed once per dataset: see `state.fitted`.
    if (state.fitted !== state.datasetId) {
      state.fitted = state.datasetId;
      fitToArtifact(bbox);
    }
  }, showError).catch((e) => {
    // A throw inside the handler above (not a getMetadata rejection, which showError took):
    // log it rather than leave an unhandled rejection.
    console.error("onSource handler failed", e);
  });
}

// ---- attribute columns ----------------------------------------------------------------

/** List the companion Parquet's own columns. This is the one thing the manifest cannot
 *  answer, so it costs a footer read -- which is why it is a button rather than something
 *  the page does on load. */
async function loadAttributeColumns() {
  const dataSource = state.dataSource;
  if (!dataSource) return;
  const plain = state.source === "plain";
  $("attrState").textContent = plain ? "reading table schema…" : "reading footer…";
  $("attrLoad").disabled = true;
  try {
    const columns = await dataSource.getColumns();
    if (state.dataSource !== dataSource) return;
    state.schemaColumns = columns;
    const wire = dataSource.getTelemetry();
    // On a plain read there is no footer step to report: parquet-wasm has the whole table's
    // schema in hand from the metadata it already read, so listing the columns costs no
    // request at all -- which is the one thing this mode is better at than the manifest
    // path, and worth saying rather than showing a bare `0 B`.
    $("attrState").textContent = plain
      ? `${columns.length} columns, read from the table with no footer`
      : `${columns.length} columns, ${fmtB(wire.footerBytes)} of footer`;
  } catch (e) {
    showError(e);
    $("attrState").textContent = "failed";
  } finally {
    $("attrLoad").disabled = false;
    renderAttrButtons();
  }
}

/** One button per offered column, plus `lod_level` as the "off" state -- offered whether or
 *  not the file has such a column, since the level comes from the manifest either way. A
 *  nested column (a
 *  GeoArrow geometry, a struct, a list) is shown but disabled: `buildRecordBatch` refuses
 *  nested values, and a greyed button explains that better than a hidden one. */
function renderAttrButtons() {
  const el = $("attrCols");
  if (!state.schemaColumns) {
    el.innerHTML = "";
    renderAttrLegend();
    return;
  }
  const offered = state.schemaColumns.filter((c) => c.name !== "lod_level");
  el.innerHTML =
    `<span class="lbl" data-tip="A column arrives as an extra field on each row group's batch. Nested columns cannot be carried, so they are offered greyed out.">colour by</span>` +
    `<button data-c="" class="${state.colorColumn ? "" : "sel"}">lod_level</button>` +
    offered
      .map((c) => {
        const cls = [c.nested ? "dim" : "", state.colorColumn === c.name ? "sel" : ""].filter(Boolean).join(" ");
        const title = c.nested
          ? "nested column (geometry, struct or list) — cannot be carried as an attribute"
          : `type ${c.type ?? "?"}`;
        return `<button data-c="${c.name}" class="${cls}" title="${title}">${c.name}</button>`;
      })
      .join("");
  initTooltips(el);
  for (const b of el.querySelectorAll("button")) {
    b.onclick = () => {
      const column = b.dataset.c || null;
      const nested = state.schemaColumns.find((c) => c.name === column)?.nested;
      if (nested) return;
      if (column === state.colorColumn) return;
      state.colorColumn = column;
      state.domain = null;
      state.domainKey = column ? `${column}:pending` : "";
      state.domainSeen = new Set();
      renderAttrButtons();
      // On the MANIFEST path a new layer id (see `cogpLayer`) tears the old layer down and
      // opens a source that reads the new column set -- a re-plan and a refetch, which is
      // the honest cost of asking for another column when only the footer says where its
      // chunks are.
      //
      // On the PLAIN path the id deliberately does not change, because the batches on
      // screen already carry every column. Nothing about the layer's props moves, then, so
      // a bare `repaint()` would leave `renderLayers` un-re-run and the map showing the old
      // colours -- so the `sublayer` factory is rebuilt, exactly as the layer-type buttons
      // do it: a new function OBJECT is a changed prop, and the row groups are recoloured
      // from the Arrow they already hold with no request at all.
      if (state.source === "plain") sublayerFactory = buildSublayerFactory();
      repaint();
    };
  }
  renderAttrLegend();
}

/** What the colours mean: a ramp with its observed domain for a numeric column, the
 *  palette for a categorical one, and nothing at all when colouring by `lod_level` (the
 *  "plan" panel's level bar already says that). */
function renderAttrLegend() {
  const el = $("attrLegend");
  if (!el) return;
  if (!state.colorColumn) { el.innerHTML = ""; return; }
  if (state.domain) {
    const [lo, hi] = state.domain;
    const stops = RAMP.map((c) => `rgb(${c[0]},${c[1]},${c[2]})`).join(",");
    el.innerHTML =
      `<span>${lo.toLocaleString()}</span>` +
      `<span><u style="background:linear-gradient(90deg,${stops})"></u></span>` +
      `<span>${hi.toLocaleString()} max, ${state.colorColumn} (observed range)</span>`;
    return;
  }
  el.innerHTML =
    `<span>${state.colorColumn}: hashed palette</span>` +
    CATEGORY_COLORS.map((c) => `<span><i style="background:rgb(${c[0]},${c[1]},${c[2]})"></i></span>`).join("") +
    `<span><i style="background:rgb(${NO_VALUE_COLOR.join(",")})"></i> null</span>`;
}

/** The layer's `onError`, plus the one failure worth rewording: `MissingManifestError`
 *  means nothing is broken -- the file simply is not an artifact -- and both ways forward
 *  are things the user can do, so the HUD says them instead of printing the (much longer)
 *  library message. Everything else is shown as-is; the console keeps the full object
 *  either way. */
function showError(e) {
  const missing = e && e.name === "MissingManifestError";
  $("err").textContent = missing
    ? "no manifest beside this file — build one with `co-geoparquet build`, or switch to plain mode " +
      "to download the whole file"
    : String((e && e.message) || e);
  console.error(e);
  finishRemoteUi();
}

// ---- Hilbert curve overlay + row-group inspector ---------------------------------------
//
// Ported from the reference viewer's `hilbert-overlay.js` / the row-group-picking half of
// `co-demo.html`. Rebuilt from `state.lastPlan` on every repaint (curve+ranges mode needs
// the current plan's `ranges`; row-groups mode needs its `level`) -- cheap enough to do
// inline, same as the original (~1,000 cells at the adaptive draw order).
function overlayLayers() {
  if (state.hilbert === "off" || !state.manifest) {
    $("hinfo").textContent = "–";
    return [];
  }
  const bounds = bboxOf(currentViewState);
  const level = state.lastPlan?.plan.level ?? -1;
  const ranges = state.hilbert === "both" ? state.lastPlan?.plan.ranges ?? [] : [];
  const r = hilbertLayers(
    { PathLayer, ScatterplotLayer, TextLayer },
    {
      bounds,
      order: state.hilbertOrder,
      ranges,
      showCurve: state.hilbert === "rowgroups" ? "rowgroups" : true,
      manifest: state.manifest,
      level,
      levelColor: LOD_COLORS[Math.max(0, level) % LOD_COLORS.length],
      onPickRowGroup: (rg) => {
        state.pickedRg = rg;
        $("rgin").value = rg;
        showChain();
      },
      labels: state.hilbertLabels,
    },
  );
  $("hinfo").textContent = r.truncated
    ? `o${r.order} too busy`
    : `order ${r.order}, ${r.cells.toLocaleString()} cells` +
      (state.hilbert === "both" ? `, ${r.hits} lit` : "") +
      (state.hilbert === "rowgroups" ? `, L${level} in ${r.groups} row groups` : "");
  return r.layers;
}

function showChain() {
  const level = state.lastPlan?.plan.level ?? -1;
  $("chain").innerHTML =
    state.manifest && state.pickedRg != null
      ? rowGroupChainHTML(state.manifest, level, state.pickedRg)
      : '<div class="mi-d">row-group mode: click the curve to trace one to its rows</div>';
}

/**
 * Record the geometry family the layer derived from the data, and offer the layer types
 * that make sense for it.
 *
 * Called from inside the `sublayer` factory, i.e. from within the layer's own
 * `renderLayers`. `state.family`/`state.layerId` are set synchronously (the factory reads
 * `layerId` immediately after, and `?? defs[0]` gives the right answer either way), but the
 * DOM work is deferred to a microtask: rebuilding HUD buttons in the middle of deck.gl's
 * render pass is the kind of interleaving that turns a render into a layout thrash.
 */
function noteFamily(family) {
  if (state.family === family) return;
  state.family = family;
  state.layerId = (LAYER_REGISTRY[family] ?? [])[0]?.id ?? null;
  queueMicrotask(() => {
    renderLayerButtons();
    $("family").textContent = state.family ?? "–";
  });
}

// ---- HUD ------------------------------------------------------------------------------

/** Row groups drawn so far, out of what the current plan selected -- the progressive
 *  counterpart to the HUD's other, whole-view numbers, and the one figure that changes
 *  while a view loads. Updated on every arrival. */
function updateProgress() {
  $("rgs").textContent = `${state.arrived} / ${state.plannedGroups}`;
  updateVertices();
}

/**
 * "vertices drawn X of Y (-Z %)" -- what geometry thinning actually bought for this view.
 *
 * Both numbers come from the layer, which counts them per row group as it builds each Arrow
 * batch: `verticesDecoded` is what came off the wire (or out of the decode cache) and
 * `verticesDrawn` is what reached the GPU. They are EQUAL, and the note below says why, on
 * any artifact built without `--vertex-err` -- there is nothing to threshold, so the layer
 * draws every vertex it decoded and the prop is a documented no-op.
 */
function updateVertices() {
  const { verticesDecoded: dec, verticesDrawn: drawn } = state;
  if (!dec) {
    $("verts").textContent = "–";
    $("verts").className = "v";
  } else {
    const cut = 100 * (1 - drawn / dec);
    $("verts").textContent = `${drawn.toLocaleString()} of ${dec.toLocaleString()}` +
      (cut >= 0.05 ? ` (−${cut.toFixed(1)}%)` : "");
    $("verts").className = cut >= 0.05 ? "v hi" : "v";
  }
  // The threshold itself, because it is the one number that explains the ratio: it comes
  // from the CAMERA (`qMinForZoom(zoom, pixels)`), not from the data, so it moves on every
  // zoom while the decoded count does not.
  const on = state.simplify !== false && state.simplify > 0;
  const applies = simplifyApplies() !== false;
  $("qmin").textContent = !applies ? "n/a" : on ? String(state.qMin) : "off";
  $("qmin").className = on && applies ? "v" : "v dim";
  renderSimplifyNote();
}

/**
 * Whether the loaded file carries the optional `vertex_err` column -- `true`/`false` from
 * the MANIFEST HEADER, and `null` only while nothing is loaded.
 *
 * A plain GeoParquet read is a definite `false`, not an unknown. The column's meaning comes
 * from the manifest header (`vertex_err: {encoding: "log2x8"}`, which is what says the
 * values are quantised deviations a reader may threshold), so a file with no manifest has
 * nothing to declare one -- and the reader therefore never reads a column of that name even
 * if the Parquet happens to have one, rather than trusting bytes on an unstated scale. So
 * simplify is off on that path, and it is off for a reason the UI can state.
 */
function hasVertexErr() {
  if (state.source === "plain") return false;
  if (!state.manifest) return null;
  return state.manifest.header?.vertex_err ? true : false;
}

function renderSimplifyNote() {
  const el = $("simplifyNote");
  if (!el) return;
  if (state.source === "plain") {
    el.innerHTML =
      "Simplify <b>needs a co-geoparquet manifest</b>. This file has none, so nothing declares a " +
      "<code>vertex_err</code> quantisation for the reader to threshold against — every " +
      "decoded vertex is drawn, whatever this is set to. Build an artifact with " +
      "<code>co-geoparquet build &lt;input&gt; &lt;output&gt; --vertex-err</code> to thin geometry " +
      "by zoom.";
    return;
  }
  const has = hasVertexErr();
  if (has === false) {
    el.innerHTML =
      "This artifact carries no <code>vertex_err</code> column, so simplify is a no-op — " +
      "every decoded vertex is drawn. Rebuild it with <code>co-geoparquet build --vertex-err</code> " +
      "to thin geometry by zoom.";
    return;
  }
  if (has === null) {
    el.textContent = "";
    return;
  }
  el.innerHTML =
    "Drops each vertex whose stored Douglas–Peucker deviation is under the tolerance at " +
    "this zoom. The column is fetched inside the geometry's own byte range, so changing " +
    "this rebuilds the Arrow batches from cache — <b>no new request</b>.";
}

/** The whole-view numbers, once a plan has fully loaded (`onLodLoad`). The one figure that
 *  moves WHILE it loads is `updateProgress`'s arrived/planned row-group count, which this
 *  leaves alone. */
function updateHud({ level, features }) {
  const plan = state.lastPlan?.plan;
  const wire = state.dataSource?.getTelemetry();
  $("family").textContent = state.family ?? "–";
  $("lvl").textContent = state.manifest ? `L${level} of ${state.manifest.layers.length - 1}` : "–";
  $("feats").textContent = features.toLocaleString();
  updateProgress();
  $("rng").textContent = plan ? plan.ranges.length : "–";
  // `.idle` quiets the placeholder: this number is set at 30px, which is right for a byte
  // count and wrong for the dash that stands in for one before an artifact opens.
  const haveBytes = Boolean(wire && state.wire0);
  $("bytes").textContent = haveBytes ? fmtB(wire.bytes - state.wire0.bytes) : "not loaded yet";
  $("bytes").classList.toggle("idle", !haveBytes);
  $("reqs").textContent = wire && state.wire0 ? wire.requests - state.wire0.requests : "–";
  $("total").textContent = wire ? fmtB(wire.bytes) : "–";
  $("cache").textContent = wire ? `${wire.cachedRowGroups} row groups` : "–";
  // 0 B here is the whole point of manifest layout 0.2 -- and the number a 0.1 artifact
  // pays before its first pixel (10.40 MB for the California buildings artifact).
  //
  // A plain read reports 0 for a different reason and must not be shown as the good one:
  // parquet-wasm reads the file's metadata itself, inside the wasm module, so those bytes
  // are not observable here. Neutral, and the title says so -- a green "0 B" would tell the
  // user their file is a footer-free artifact, which is the opposite of what it is.
  const plain = state.source === "plain";
  $("footerb").textContent = wire ? (plain ? "n/a" : fmtB(wire.footerBytes)) : "–";
  $("footerb").className = plain ? "v dim" : wire && wire.footerBytes === 0 ? "v hi" : "v warn";
  $("footerb").title = plain
    ? "plain GeoParquet: parquet-wasm reads the file's metadata inside the wasm module, so " +
      "those bytes are not counted here"
    : "";
  $("levels").innerHTML = (state.manifest?.layers ?? [])
    .map((_, i) => {
      const on = i <= level;
      return `<i class="${on ? "on" : ""}" title="L${i}${on ? "" : " (not in this plan)"}"
                 style="background:${on ? lodInk(i) : "var(--panel-sunk)"}"></i>`;
    })
    .join("");

  // Per-level breakdown of THIS view: reuses `ManifestInspector`'s own `perLevel`
  // computation (`inspector.log[0]`, already populated by the `inspector.observe(...)` call
  // in `onPlan` before the fetch that just finished) rather than recomputing it here --
  // exactly the same numbers the "3. budget -> level" panel on the right shows, just laid
  // out as a per-level bar chart in the primary HUD instead of prose.
  const entry = inspector.log[0];
  if (entry) {
    const maxRows = Math.max(1, ...entry.perLevel.map((p) => p.rows));
    $("levelBreakdown").innerHTML = entry.perLevel
      .map(
        (p) => `<div class="lv"><b style="color:${lodInk(p.level)}">L${p.level}</b>
        <u><s style="width:${(100 * p.rows) / maxRows}%;background:${lodInk(p.level)}"></s></u>
        <em>${p.n} rg → ${p.rows.toLocaleString()} rows</em>
      </div>`,
      )
      .join("");
  } else {
    $("levelBreakdown").innerHTML = "";
  }

  // Actual file size vs. bytes actually fetched this session (the format's whole argument,
  // made concrete). `state.fileBytes` comes from the source's `getMetadata()` byteLength, which is
  // the TRUE Content-Length of the companion Parquet resolved via a Range probe (see
  // `buffer.ts`'s `probeObject`, and why HEAD cannot be trusted on a compressing server) --
  // not a manifest-declared estimate (docs/FORMAT.md's header has no total-file-size key;
  // `rows`/`renderable_rows` count rows, not bytes). `getTelemetry().bytes` counts only genuine
  // cache-miss network reads (sub-slices of a coalesced span and byte-cache hits never
  // reach the layer that counts), so this ratio cannot be inflated by redundant reads.
  const fetched = wire ? wire.bytes : 0;
  const pct = state.fileBytes ? (100 * fetched) / state.fileBytes : 0;
  $("dlfill").style.width = Math.min(100, pct).toFixed(2) + "%";
  $("dlpct").textContent = state.fileBytes
    ? `${pct.toFixed(3)}% of the ${fmtB(state.fileBytes)} file fetched so far (${fmtB(fetched)})`
    : "–";
}

// ---- Dataset / layer / budget / basemap controls --------------------------------------

/**
 * Point the viewer at one of the registered datasets.
 *
 * Synchronous, and shorter than it used to be by everything it no longer does: no manifest
 * fetch (`COGeoParquetLayer` reads it), no byte-length probe, no footer read, no buffer
 * stack construction, no depth derivation, no cache resets. Giving the layer a new `id`
 * (`co-geoparquet-${datasetId}`) is what makes deck.gl finalize the previous one, which closes its
 * source -- cancelling in-flight reads and dropping the decode cache -- and initialize a
 * fresh one that opens the new artifact.
 */
function loadDataset(id) {
  if (!DATASETS[id]) return;
  $("err").textContent = "";
  state.datasetId = id;
  markDatasetButtons();

  // Nothing about the outgoing artifact is valid for the incoming one (its manifest, its
  // family, its row-group keys and its wire counters all describe a different file), and
  // `state.dataSource` in particular must not be read again until `onSource` hands over
  // the new layer's own.
  state.manifest = null;
  // Cleared with the manifest, and for the same reason: until the incoming file's own
  // `ready` resolves, nothing is known about which read path it will take.
  state.source = null;
  state.family = null;
  state.layerId = null;
  state.dataSource = null;
  state.wire0 = null;
  state.arrived = 0;
  state.plannedGroups = 0;
  state.verticesDecoded = 0;
  state.verticesDrawn = 0;
  state.qMin = 0;
  state.fileBytes = 0;
  state.lastPlan = null;
  state.pickedRg = null;
  // The incoming artifact's columns are its own; so is whether its manifest can be read
  // footer-free. Colouring falls back to the LOD level, which every batch carries whether
  // or not the artifact has a `lod_level` COLUMN (it is opt-in in the writer now):
  // `@ready.net/co-geoparquet-layers` fills it from the manifest layer the row group came from, and
  // `buildRecordBatch` puts it on the RecordBatch either way.
  state.schemaColumns = null;
  state.colorColumn = null;
  state.domain = null;
  state.domainKey = "";
  state.domainSeen = new Set();
  state.fitted = null;
  inspector.reset();
  showChain();
  renderLayerButtons();
  renderAttrButtons();
  $("filetotal").textContent = "–";
  $("pin").textContent = "–";
  $("pin").className = "v";
  $("src").textContent = "–";
  $("src").className = "v";
  $("footerb").textContent = "–";
  $("footerb").className = "v";
  $("attrState").textContent = "–";
  $("verts").textContent = "–";
  $("verts").className = "v";
  $("qmin").textContent = "–";
  $("qmin").className = "v";
  $("simplifyNote").textContent = "";
  // Re-enabled: `state.source` is null again, so the control is live until the incoming
  // file turns out to be a manifest-less one.
  renderSimplifies();

  repaint();
}

function markDatasetButtons() {
  const sel = document.getElementById("datasetSel");
  if (sel && sel.value !== state.datasetId) sel.value = state.datasetId;
}

/**
 * The dataset picker, as a `<select>`.
 *
 * A button per artifact wrapped onto four rows once the local list was more than a couple
 * of entries, and pushed everything the HUD actually reports below the fold. A select is
 * one line whatever the list length, and it is the control a reader already knows how to
 * drive from the keyboard.
 */
function renderDatasetButtons() {
  const el = $("datasets");
  const escape = (t) => String(t).replace(/[&<>"]/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  el.innerHTML =
    `<span class="lbl" data-tip="Artifacts bundled with this page, plus any listed in viewer/datasets.local.js, plus whichever one a ?url= parameter named.">dataset</span>` +
    `<select id="datasetSel" aria-label="Dataset">` +
    Object.entries(DATASETS)
      .map(([id, ds]) => `<option value="${escape(id)}">${escape(ds.label)}</option>`)
      .join("") +
    `</select>`;
  el.querySelector("#datasetSel").onchange = (e) => loadDataset(e.target.value);
  // The row rebuilt its own label, so the tip on it needs binding again.
  initTooltips(el);
  markDatasetButtons();
}

/** Re-enable the "load" button once the URL-loaded artifact has either produced a plan or
 *  failed. The load is the layer's now, so there is no promise to await -- the first
 *  `onPlan` (or an `onError`) is the signal. */
function finishRemoteUi() {
  const go = $("remoteGo");
  if (!go.disabled) return;
  go.textContent = "load";
  go.disabled = false;
}

/** True for a URL whose path ends in a Parquet extension -- the same set
 *  `layer-support.ts#companionManifestUrl` recognises, since that is what the layer will
 *  apply to it. Query string and fragment are stripped first so a signed URL still
 *  classifies. */
function isParquetUrl(url) {
  const path = url.split("#")[0].split("?")[0].toLowerCase();
  return path.endsWith(".parquet") || path.endsWith(".parq") || path.endsWith(".pq");
}

/**
 * Load an artifact from an arbitrary URL typed into the HUD -- a `.gpqm` manifest, or the
 * `.parquet` itself.
 *
 * This function does not read either one: `COGeoParquetLayer` does. Given a manifest URL it
 * fetches and decodes the manifest and resolves the companion Parquet from its own
 * `parquet` header field; given a Parquet URL it probes for the manifest BESIDE the file
 * (same name, `.gpqm`) and, if there is none, either fails with `MissingManifestError` or
 * reads the file as plain GeoParquet -- whichever `state.missingManifest` says. Either way
 * the GeoArrow nesting depth comes from the file's own `geo` metadata, so a pasted URL could
 * be points, lines, polygons or multipolygons and nothing here has to be told which.
 *
 * The button label cannot say "plain" yet, because at paste time nobody knows whether the
 * manifest is there -- that is what the probe is for. `onSource`'s `getMetadata()` handler relabels
 * it once the layer reports `source: "plain"`.
 *
 * The host must serve HTTP Range requests and allow the `Range` header via CORS. Those
 * failures surface as opaque network errors in the browser, so the note in index.html says
 * so explicitly; the layer's own errors arrive at `onError` -> `showError`.
 */
function loadRemote(rawUrl) {
  const url = String(rawUrl || "").trim();
  $("err").textContent = "";
  if (!url) return;
  if (!/^https?:\/\//i.test(url)) {
    $("err").textContent = "enter an http(s) URL to a .parquet file (or its .gpqm manifest)";
    return;
  }

  const go = $("remoteGo");
  go.textContent = "loading…";
  go.disabled = true;

  // Labelled with the basename of what was actually pasted. Labelling a manifest load with
  // the companion Parquet name meant loading `tx.gpqm` produced a button reading
  // "tx.parquet", sitting next to the shipped "Texas" button, which read as two datasets.
  const shown = decodeURIComponent(url.split("/").pop().split("?")[0]) || url;
  DATASETS[REMOTE_ID] = isParquetUrl(url)
    ? { label: `URL: ${shown}`, parquet: url, basename: shown, remote: true }
    : { label: `URL: ${shown}`, manifest: url, basename: shown, remote: true };
  renderDatasetButtons();
  loadDataset(REMOTE_ID);
}

function renderLayerButtons() {
  const el = $("layers");
  const defs = state.family ? LAYER_REGISTRY[state.family] ?? [] : [];
  $("layerNote").textContent = "";
  const layerTip = state.family
    ? `Which deck.gl layers can draw ${state.family} geometry. Read off the data's own `
      + "ARROW:extension:name, not from a per-dataset table."
    : "";
  el.innerHTML =
    (defs.length ? `<span class="lbl" data-tip="${layerTip}">layer</span>` : "") +
    defs.map((d) => `<button data-l="${d.id}" class="${d.id === state.layerId ? "sel" : ""}">${d.label}</button>`).join("");
  initTooltips(el);
  for (const b of el.querySelectorAll("button")) {
    b.onclick = () => {
      state.layerId = b.dataset.l;
      renderLayerButtons();
      // A new factory OBJECT, so the layer sees a changed `sublayer` prop and re-runs
      // `renderLayers` over the row groups it already holds -- no new plan, no refetch, no
      // Arrow rebuild (see `buildSublayerFactory`). Any arrivals still in flight pick up
      // the new layer type on their own next frame, since the factory reads `state.layerId`
      // when it is called.
      sublayerFactory = buildSublayerFactory();
      repaint();
    };
  }
}

function markBudgetButtons() {
  for (const b of document.querySelectorAll("#budgets button")) {
    b.classList.toggle("sel", Number(b.dataset.b) === state.budget);
  }
}

/** `data-s` is `"false"` for the off button and a pixel count otherwise -- the layer's own
 *  `simplify` prop type (`number | false`). */
const simplifyOf = (attr) => (attr === "false" ? false : Number(attr));

/**
 * Whether the simplify control can do anything for what is loaded: `false` on a plain
 * GeoParquet (no manifest, so no declared `vertex_err` quantisation) and on an artifact
 * whose manifest declares no `vertex_err` column -- the six S3 presets today. In both cases
 * the layer draws every decoded vertex whatever the buttons say, so the control is greyed
 * rather than left looking broken. `null` while nothing is loaded yet.
 */
function simplifyApplies() {
  if (state.source === "plain") return false;
  return hasVertexErr();
}

/**
 * Mark the selected tolerance, and DISABLE the whole control when it cannot apply.
 *
 * Disabled rather than hidden, and with `#simplifyNote` saying why (the same reason a
 * nested attribute column is greyed rather than dropped): the control is a real feature of
 * this format, and a user who pasted a plain `.parquet` link -- or loaded an artifact built
 * without `--vertex-err` -- should be told what a rebuild would buy them, not left to wonder
 * where the buttons went or why clicking them changes nothing. Greyed is also the honest
 * state -- the layer pins its threshold at 0 there, so clicking would change nothing. A
 * dataset with no manifest decoded yet (`null`) stays enabled, so the selection made before
 * the load survives it.
 */
function renderSimplifies() {
  const off = simplifyApplies() === false;
  for (const b of document.querySelectorAll("#simplifies button")) {
    b.classList.toggle("sel", !off && simplifyOf(b.dataset.s) === state.simplify);
    b.classList.toggle("dim", off);
    b.disabled = off;
    b.title = off ? "needs a co-geoparquet manifest with vertex_err — see the note below" : "";
  }
}
/** Kept as the old name for the boot sequence and the click handler, which only ever want
 *  the selection re-marked. */
const markSimplifyButtons = renderSimplifies;
for (const b of document.querySelectorAll("#simplifies button")) {
  b.onclick = () => {
    if (simplifyApplies() === false) return;
    const px = simplifyOf(b.dataset.s);
    if (px === state.simplify) return;
    state.simplify = px;
    renderSimplifies();
    // A prop change, not a new layer id: the layer's `updateState` sees `simplify` move and
    // re-thins the row groups it already holds from their cached `FeatureBatch`es. No plan,
    // no request -- which is the whole claim this control demonstrates.
    repaint();
  };
}

function markBasemapButtons() {
  for (const b of document.querySelectorAll("#basemaps button")) {
    b.classList.toggle("sel", b.dataset.m === state.basemap);
  }
}

for (const b of document.querySelectorAll("#budgets button")) {
  b.onclick = () => {
    state.budget = Number(b.dataset.b);
    markBudgetButtons();
    // The `budget` prop change makes the layer re-plan itself -- it is one of the two props
    // its `updateState` treats as plan-affecting.
    repaint();
  };
}
for (const b of document.querySelectorAll("#basemaps button")) {
  b.onclick = () => {
    state.basemap = b.dataset.m;
    markBasemapButtons();
    repaint();
  };
}

/** The `missing manifest` toggle. Only consulted for a `.parquet` dataset, and changing it
 *  re-opens the layer (its id carries the mode -- see `cogpLayer`), which is the whole point:
 *  the probe and the decision happen once, when the layer initializes. */
function markMissingButtons() {
  for (const b of document.querySelectorAll("#missing button")) {
    b.classList.toggle("sel", b.dataset.mm === state.missingManifest);
  }
}
for (const b of document.querySelectorAll("#missing button")) {
  b.onclick = () => {
    if (b.dataset.mm === state.missingManifest) return;
    state.missingManifest = b.dataset.mm;
    markMissingButtons();
    // Switching modes after a MissingManifestError means retrying the load, so the stale
    // message must go -- and the HUD numbers a failed load left behind with it.
    $("err").textContent = "";
    const ds = DATASETS[state.datasetId];
    if (ds && ds.parquet) {
      // The "(plain GeoParquet)" suffix was earned by a load that has just been abandoned;
      // it is re-earned by the next one if the manifest is still absent.
      if (ds.plain) {
        ds.plain = false;
        ds.label = `URL: ${ds.basename}`;
        renderDatasetButtons();
      }
      loadDataset(state.datasetId);
    } else {
      repaint();
    }
  };
}

function markHilbertButtons() {
  for (const b of document.querySelectorAll("#hilbert button")) {
    b.classList.toggle("sel", b.dataset.h === state.hilbert);
  }
}
for (const b of document.querySelectorAll("#hilbert button")) {
  b.onclick = () => {
    state.hilbert = b.dataset.h;
    markHilbertButtons();
    repaint(); // pure redraw -- no re-plan/re-fetch needed for a display-only toggle
  };
}
$("hlabels").onclick = (e) => {
  state.hilbertLabels = !state.hilbertLabels;
  e.target.dataset.on = state.hilbertLabels ? "1" : "0";
  e.target.textContent = state.hilbertLabels ? "on" : "off";
  e.target.classList.toggle("sel", state.hilbertLabels);
  repaint();
};
// No user-facing draw-order control: `hilbertOrder` stays `null` (automatic --
// `hilbert-overlay.js`'s `orderForBounds` picks an order where the visible box holds a
// legible number of cells, raising it on zoom). Per docs/CONCEPTS.md, exposing this as a
// knob confused readers into thinking it was the manifest's `order = 31` (a different
// concept entirely, shown right next to it in the "manifest queries" panel); the automatic
// selection logic is correct and stays, only the manual override control is gone. `#hinfo`
// still reports the order/cell count it chose, for anyone curious.
$("rgin").oninput = (e) => {
  const v = e.target.value.trim();
  state.pickedRg = v === "" ? null : Math.max(0, parseInt(v, 10));
  showChain();
};

// ---- Boot -------------------------------------------------------------------------

renderDatasetButtons();
markBudgetButtons();
markSimplifyButtons();
markBasemapButtons();
markMissingButtons();
markHilbertButtons();
showChain();
$("attrLoad").onclick = () => { void loadAttributeColumns(); };
renderAttrButtons();
// ---- diagnostics ---------------------------------------------------------------------
// Exposed for manual reproduction of the zoom crash. The interesting number is `inflight`:
// if it climbs without bound while zooming, superseded plans are still fetching and the
// abort path is not working. `aborted` climbing instead is the fix doing its job.
window.__cogpDiag = () => {
  const wire = state.dataSource?.getTelemetry();
  return {
    dataset: state.datasetId,
    plans: state.plans,
    inflightNow: wire?.inflight ?? 0,
    peakInflight: wire?.peakInflight ?? 0,
    requests: wire?.requests ?? 0,
    // How many byte spans the footer was planned into: with the default `runBytes = 0` this
    // is the file's row-group count, and `requests` should stay near one per row group READ
    // -- if it drifts back towards three per row group, reads are missing their spans and
    // passing through uncoalesced.
    coalescedSpans: wire?.coalescedSpans ?? 0,
    // Where the byte offsets came from, and what the footer cost. `source: "manifest"` with
    // `footerBytes: 0` is a manifest layout 0.2 artifact read footer-free; `"footer"` means
    // the manifest could not supply them (or attribute columns were requested), and
    // `ready.footerReason` -- shown as the "offsets from" row's tooltip -- says which.
    source: wire?.source ?? "unknown",
    footerBytes: wire?.footerBytes ?? 0,
    colorColumn: state.colorColumn,
    // Geometry thinning. `simplify` is the screen tolerance asked for, `qMin` the
    // `vertex_err` code it becomes at the current zoom, and the two vertex counts what that
    // cost/saved. `verticesDrawn === verticesDecoded` with a non-zero `qMin` means either a
    // zoom deep enough that nothing is droppable or -- see `hasVertexErr` -- an artifact
    // with no such column.
    simplify: state.simplify,
    qMin: state.qMin,
    verticesDecoded: state.verticesDecoded,
    verticesDrawn: state.verticesDrawn,
    verticesCutPct: state.verticesDecoded
      ? +(100 * (1 - state.verticesDrawn / state.verticesDecoded)).toFixed(2) : 0,
    hasVertexErr: hasVertexErr(),
    completed: wire?.completed ?? 0,
    aborted: wire?.aborted ?? 0,
    failed: wire?.failed ?? 0,
    // Reads a plan re-issued because the in-flight read it was sharing belonged to a plan
    // that had just been superseded (`buffer.ts`'s `ForeignAbortOptions`). Non-zero is
    // normal over a high-latency origin -- notably the `fitToArtifact` re-frame on first
    // load, which supersedes the initial plan while its span reads are still in flight --
    // and is this hazard being survived. Before the retry existed the same situation left
    // `rowGroupsDrawn` short of `plannedGroups` with `inflightNow: 0` and no error.
    retriedAfterForeignAbort: wire?.retriedAfterForeignAbort ?? 0,
    fetchedMB: +(((wire?.bytes ?? 0) / 1048576).toFixed(1)),
    cachedRowGroups: wire?.cachedRowGroups ?? 0,
    cacheMB: +(((wire?.cacheBytes ?? 0) / 1048576).toFixed(1)),
    cacheEvicted: wire?.cacheEvicted ?? 0,
    // The object version every range read is pinned to, and how the pin is enforced
    // (`if-match` | `response-etag` | `unpinned`) -- see `buffer.ts`. `unpinned` means the
    // host exposes no ETag, so an artifact replaced mid-session would NOT be detected.
    etag: wire?.etag ?? null,
    etagEnforcement: wire?.etagEnforcement ?? "unknown",
    // Progressive rendering draws one sublayer per ROW GROUP, so `arrived` is what deck.gl
    // is diffing each frame, and against `plannedGroups` it is how much of the current plan
    // is on screen. A number that keeps growing across plans instead of settling near the
    // plan's own row-group count would mean the layer's prune is not dropping what the new
    // plan no longer selects.
    rowGroupsDrawn: NO_RENDER ? 0 : state.arrived,
    plannedGroups: state.plannedGroups,
    // Basemap tiles are fetched by deck.gl, not by the source, so they never appear in
    // `getTelemetry()`. Counting them here is what distinguishes "our data leaks" from "the
    // basemap cache is eating the heap" in a crash log.
    basemap: state.basemap,
    basemapTiles: performance.getEntriesByType("resource")
      .filter((e) => e.name.includes("openstreetmap.org")).length,
    heapMB: performance.memory
      ? Math.round(performance.memory.usedJSHeapSize / 1048576) : "n/a",
    heapLimitMB: performance.memory
      ? Math.round(performance.memory.jsHeapSizeLimit / 1048576) : "n/a",
    lastError: document.getElementById("err")?.textContent.trim() || null,
  };
};
console.info("co-geoparquet: call __cogpDiag() in the console for fetch/abort/heap counters");

// A programmatic zoom, for reproducing view-change bugs without a real pointer.
// Synthetic WheelEvents do not reach deck.gl's controller and Playwright's trusted wheel
// events did not either, so automated stress tests of the zoom path measured nothing. This
// drives the SAME path a real zoom does -- move the camera and let the layer notice -- so a
// leak or a pileup reproduces identically. It resolves on the layer's own `onLodLoad`
// rather than on an update loop this file owns (there isn't one any more), with a ceiling
// so a stress script cannot hang on a plan that was superseded before it completed.
window.__cogpZoom = async (deltaZoom, opts = {}) => {
  currentViewState = {
    ...currentViewState,
    zoom: Math.max(1, Math.min(18, currentViewState.zoom + deltaZoom)),
    longitude: currentViewState.longitude + (opts.dLon ?? 0),
    latitude: currentViewState.latitude + (opts.dLat ?? 0),
  };
  deckInstance.setProps({ initialViewState: currentViewState });
  repaint();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, opts.timeoutMs ?? 30_000);
    loadWaiters.push(() => { clearTimeout(timer); resolve(); });
  });
  return { zoom: currentViewState.zoom, ...window.__cogpDiag() };
};

// ---- ?log=1 : stream diagnostics to devserver.mjs ------------------------------------
// A crashing tab cannot report what killed it: the console dies with the page. Beacons are
// sent with `navigator.sendBeacon`, which the browser flushes during teardown, so the last
// line the server records is the state immediately before the crash.
if (new URLSearchParams(location.search).has("log")) {
  const send = (kind, extra) => {
    try {
      const body = JSON.stringify({ kind, diag: window.__cogpDiag(), ...extra });
      // sendBeacon survives teardown; fetch(keepalive) is the fallback for older engines.
      if (!navigator.sendBeacon?.("/log", new Blob([body], { type: "application/json" }))) {
        void fetch("/log", { method: "POST", body, keepalive: true });
      }
    } catch { /* diagnostics must never break the thing they observe */ }
  };

  send("open", { url: location.href });
  // 500ms: fast enough to catch the ramp into a crash, slow enough not to distort it.
  setInterval(() => send("tick"), 500);
  window.addEventListener("error", (e) => send("error", { error: String(e.message) }));
  window.addEventListener("unhandledrejection", (e) =>
    send("rejection", { error: String((e.reason && e.reason.message) || e.reason) }));
  // Fires on tab close AND on the browser killing the page, which is the case that matters.
  window.addEventListener("pagehide", () => send("pagehide"));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") send("hidden");
  });
  console.info("co-geoparquet: ?log=1 active - streaming diagnostics to the dev server");
}

// ---- remote-URL loader wiring ------------------------------------------------------
initTooltips();
$("remoteGo").onclick = () => loadRemote($("remoteUrl").value);
$("remoteUrl").onkeydown = (e) => {
  if (e.key === "Enter") loadRemote($("remoteUrl").value);
};
// `?picker=0` hides the viewer's OWN dataset row.
//
// For an embedder that already offers one -- the docs page's `artifact` bar, which drives
// this frame through `?url=` -- two pickers side by side is one too many, and the inner one
// can only ever echo what the outer one chose. The row is hidden rather than skipped so
// every code path that writes to it (`renderDatasetButtons`, `markDatasetButtons`, the
// URL loader's own entry) keeps working untouched.
if (new URLSearchParams(location.search).get("picker") === "0") {
  $("datasets").hidden = true;
}

// A `?url=` query parameter loads an artifact directly, so a link can point at one
// without the recipient having to paste anything.
//
// The box is deliberately NOT prefilled with it. Echoing the parameter into a visible input
// put the host the artifact came from on screen in every screenshot and every shared frame,
// which for a bucket whose hostname carries an account id is information the page had no
// reason to display. The artifact is already loading; the box's job is the NEXT one, and the
// dataset picker names what is open.
const _q = new URLSearchParams(location.search).get("url");
if (_q) {
  loadRemote(_q);
} else {
  const bundledAvailable = await loadLocalDatasets();
  renderDatasetButtons();
  loadDataset(defaultDatasetId(bundledAvailable));
}
