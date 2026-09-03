/**
 * Demo viewer for @cogp/render: loads a cloud-optimized GeoParquet artifact (manifest +
 * companion Parquet), plans a viewport into row-group fetches via `planView`/
 * `loadViewPlan`, and renders the result with a caller-selectable `@geoarrow/deck.gl-geoarrow`
 * layer -- switching between layer types that make sense for whatever geometry family the
 * loaded artifact actually turns out to be (derived from the data via `familyForRecordBatch`,
 * not hardcoded per dataset).
 *
 * ## Where things come from
 *
 * - `@cogp/render` itself: consumed by RELATIVE PATH from its compiled output
 *   (`../packages/render/dist/src/*.js`), no npm publish, per this demo's brief. Note the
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
 *   detected` at construction time, across every 9.3.x patch tried. esm.sh's `?deps=`
 *   query param lets a caller pin shared/nested dependencies explicitly so the whole
 *   graph converges on one version each; `DEPS` below does that for every package shared
 *   across this import graph (`@deck.gl/*` and `apache-arrow`), confirmed empirically (a
 *   `Deck` instance constructs and a `GeoArrowScatterplotLayer` renders real data with this
 *   exact set). This matters beyond just avoiding a thrown error: the browser's module
 *   cache treats two `import`s of the identical resolved URL as one singleton module, so
 *   `@cogp/render`'s own `apache-arrow`-built `RecordBatch` (via the import map below) and
 *   `@geoarrow/geoarrow-js`'s internal `instanceof Struct`/`instanceof List` runtime type
 *   checks need to share the same class identities -- a version mismatch here would fail
 *   silently (no thrown error, just geometry nobody recognizes) rather than loudly.
 * - Parquet reading: `hyparquet` + `hyparquet-compressors` (cogp writes zstd-compressed
 *   Parquet), same choice and CDN as the reference viewer
 *   (`geoparquet-tiling/viewer/index.html`), also loaded from jsdelivr's `/+esm`.
 *
 * `@cogp/render`'s own compiled `dist/src/view-plan.js` (via `geoarrow.js`) has exactly one
 * bare specifier at runtime: `"apache-arrow"`. `index.html`'s `<script type="importmap">`
 * maps it to that same pinned `esm.sh/apache-arrow@17.0.0` URL. `layer-support.js` has NO
 * runtime bare specifiers at all (its one `apache-arrow` import is `import type`, erased by
 * tsc) -- so that is the only import-map entry this page needs.
 */
import { readManifest, planView } from "../packages/render/dist/src/index.js";
import { loadViewPlan, isPlanAborted } from "../packages/render/dist/src/view-plan.js";
import { familyForRecordBatch, assertRenderableEncoding } from "../packages/render/dist/src/layer-support.js";

// Every package below that can appear more than once in the dependency graph (deck.gl's
// own family, plus apache-arrow) is pinned to the SAME set via esm.sh's `?deps=` query
// param -- see the docstring above for why. Static `import ... from` specifiers must be
// string literals (unlike dynamic `import()`), hence the query string is spelled out in
// full on each line rather than built from a shared constant -- keep these five in sync
// by hand if a version ever changes.
import { Deck, WebMercatorViewport } from "https://esm.sh/@deck.gl/core@9.3.2?deps=@deck.gl/core@9.3.2,@deck.gl/layers@9.3.2,@deck.gl/geo-layers@9.3.2,@deck.gl/aggregation-layers@9.3.2,apache-arrow@17.0.0";
import { BitmapLayer, PathLayer, ScatterplotLayer, TextLayer, SolidPolygonLayer } from "https://esm.sh/@deck.gl/layers@9.3.2?deps=@deck.gl/core@9.3.2,@deck.gl/layers@9.3.2,@deck.gl/geo-layers@9.3.2,@deck.gl/aggregation-layers@9.3.2,apache-arrow@17.0.0";
import { TileLayer, MVTLayer } from "https://esm.sh/@deck.gl/geo-layers@9.3.2?deps=@deck.gl/core@9.3.2,@deck.gl/layers@9.3.2,@deck.gl/geo-layers@9.3.2,@deck.gl/aggregation-layers@9.3.2,apache-arrow@17.0.0";
import {
  GeoArrowScatterplotLayer,
  GeoArrowPathLayer,
  GeoArrowPolygonLayer,
  GeoArrowSolidPolygonLayer,
  GeoArrowHeatmapLayer,
  GeoArrowColumnLayer,
  GeoArrowPointCloudLayer,
} from "https://esm.sh/@geoarrow/deck.gl-geoarrow@0.4.1?deps=@deck.gl/core@9.3.2,@deck.gl/layers@9.3.2,@deck.gl/geo-layers@9.3.2,@deck.gl/aggregation-layers@9.3.2,apache-arrow@17.0.0";

// No `cachedAsyncBuffer`: this viewer uses `coalesce.js`'s `evictingCache` instead, because
// hyparquet's caches rejected reads as permanently as successful ones -- see its docstring.
import { parquetRead, parquetMetadataAsync, asyncBufferFromUrl } from "https://cdn.jsdelivr.net/npm/hyparquet@1.29.2/+esm";
import { compressors } from "https://cdn.jsdelivr.net/npm/hyparquet-compressors@1.1.1/+esm";

// Two more independently-deletable, decoupled panels, ported from the reference viewer's
// `manifest-inspector.js` / `hilbert-overlay.js` (see those files' own docstrings for what
// changed in the port). Neither imports anything deck.gl/GeoArrow-specific except the three
// plain layer classes `hilbertLayers` draws with -- passed in below, not read off a global.
import { ManifestInspector, INSPECTOR_CSS, rowGroupChainHTML } from "./manifest-inspector.js";
import { hilbertLayers } from "./hilbert-overlay.js";
// Range-read coalescing planned from the Parquet footer, plus the byte cache it sits on --
// see `COALESCE_RUN_BYTES` below and that module's own docstrings for why hyparquet needs
// the help on both counts.
import { coalescedBuffer, evictingCache } from "./coalesce.js";

document.head.appendChild(Object.assign(document.createElement("style"), { textContent: INSPECTOR_CSS }));

const $ = (id) => document.getElementById(id);
const fmtB = (b) => (b > 1e6 ? (b / 1e6).toFixed(2) + " MB" : (b / 1e3).toFixed(1) + " KB");

// ---- Datasets ---------------------------------------------------------------------
//
// `depth` is the GeoArrow nesting depth of THIS demo dataset's `geometry` column (0
// point .. 3 multipolygon; docs/FORMAT.md "Output encoding") -- needed only so
// `rowsToFeatureBatch` below knows how many levels deep to walk hyparquet's decoded JS
// value. It is a fact about how to read *this* Parquet file, not a hardcoded UI choice:
// which LAYERS get offered is derived from `familyForRecordBatch` on the actual decoded
// data (see `onFamilyKnown`), not from this field.
//
// Datasets shipped with the repo, so the published viewer needs no external storage and
// no bucket name is baked into a public page. Anything larger is loaded by URL at runtime
// (see `loadRemote` below) rather than being hardcoded here.
const DATASETS = {
  tx: {
    label: "Texas — 5M points (47.6 MB)",
    manifest: "./data/tx.gpqm",
    parquet: "./data/tx.parquet",
    depth: 0,
  },
};

/** Key under which a URL-loaded artifact is registered, replacing any previous one. */
const REMOTE_ID = "remote";

// ---- Layer registry, keyed by GeoArrow geometry family ----------------------------
//
// This IS a hardcoded correspondence table -- but from FAMILY to which deck.gl layer
// CLASSES are geometrically valid for it (you cannot feed lines to a Scatterplot
// layer), not from dataset to a fixed set of layers. Which family applies to the
// CURRENTLY loaded artifact is derived from the data (see `onFamilyKnown`); this table
// only answers "given that family, which layers make sense" -- exactly the axis the task
// asks not to hardcode (no polygon layer offered for point data, etc).
//
// Arc / Trips / Geohash (also shipped by @geoarrow/deck.gl-geoarrow) are deliberately
// NOT offered for any family here: Arc needs source+target position columns, Trips needs
// per-vertex timestamps, and Geohash needs a geohash-string column -- none of which
// cogp's manifest/Parquet schema produces (docs/FORMAT.md "Output encoding": `geometry` +
// `lod_level` only). Offering them would mean fabricating data to feed them, not
// "deriving what's sensible from the data actually loaded".
//
// GeoArrowTextLayer is also omitted: unlike every other accessor here (a plain callback,
// `{index, data} => value`), its `getText` prop is typed as a literal
// `arrow.Data<arrow.Utf8>` -- a materialized Arrow Utf8 column, not an accessor function.
// Wiring it would mean building that column by hand (Utf8 offset + UTF-8 byte buffers)
// purely for this demo; skipped as out of scope, noted here rather than silently dropped.
const LOD_COLORS = [
  [253, 231, 37], [144, 215, 67], [53, 183, 121],
  [33, 145, 140], [59, 82, 139], [124, 96, 190],
];

/** The same palette as a CSS colour, so the HUD's level indicators can be read against
 *  the map instead of against a legend. A flat accent colour here meant "level 2" in the
 *  breakdown had no visual connection to the teal points actually on screen. */
function lodCss(level, alpha = 1) {
  const [r, g, b] = LOD_COLORS[Math.max(0, level) % LOD_COLORS.length];
  return alpha === 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${alpha})`;
}

/** Every accessor below reads `lod_level` straight off the built RecordBatch (rather than
 *  a passthrough attribute like the source data's `category` column) because
 *  `@cogp/render`'s `geoarrow.ts#buildRecordBatch` only ever carries `lod_level` +
 *  `geometry` through its pipeline (see `view-plan.ts`/`geoarrow.ts`) -- passthrough
 *  attribute columns are not part of this package's `FeatureBatch` shape at all. Coloring
 *  by LOD level is arguably the more on-topic choice for this format anyway. */
function lodColor({ index, data }) {
  const lvl = data.data.getChild("lod_level").get(index);
  return LOD_COLORS[lvl % LOD_COLORS.length];
}
function lodElevation({ index, data }) {
  const lvl = data.data.getChild("lod_level").get(index);
  return 60 + lvl * 45;
}

function buildLayerRegistry() {
  const registry = {
    Point: [
      {
        id: "scatterplot", label: "Scatterplot",
        build: (batch, level) => new GeoArrowScatterplotLayer({
          id: `scatter-L${level}`, data: batch, pickable: true, opacity: 0.85,
          getFillColor: lodColor, radiusUnits: "pixels", getRadius: 3,
          radiusMinPixels: 1.5, radiusMaxPixels: 6,
        }),
      },
      {
        id: "heatmap", label: "Heatmap",
        build: (batch, level) => new GeoArrowHeatmapLayer({
          id: `heatmap-L${level}`, data: batch, radiusPixels: 40, intensity: 1, threshold: 0.02,
        }),
      },
      {
        id: "column", label: "Column (extruded)",
        build: (batch, level) => new GeoArrowColumnLayer({
          id: `column-L${level}`, data: batch, pickable: true,
          diskResolution: 6, radius: 18, extruded: true,
          getElevation: lodElevation, getFillColor: lodColor,
        }),
      },
      {
        id: "pointcloud", label: "Point cloud",
        build: (batch, level) => new GeoArrowPointCloudLayer({
          id: `pointcloud-L${level}`, data: batch, pickable: true,
          pointSize: 3, getColor: lodColor,
        }),
      },
    ],
    LineString: [
      {
        id: "path", label: "Path",
        build: (batch, level) => new GeoArrowPathLayer({
          id: `path-L${level}`, data: batch, pickable: true,
          getColor: lodColor, getWidth: 2, widthUnits: "pixels", widthMinPixels: 1,
        }),
      },
    ],
    Polygon: [
      {
        id: "polygon", label: "Polygon (outline)",
        build: (batch, level) => new GeoArrowPolygonLayer({
          id: `polygon-L${level}`, data: batch, pickable: true,
          stroked: true, filled: false,
          getLineColor: lodColor, getLineWidth: 1, lineWidthUnits: "pixels", lineWidthMinPixels: 1,
        }),
      },
      {
        id: "solid", label: "Solid polygon (filled)",
        build: (batch, level) => new GeoArrowSolidPolygonLayer({
          id: `solid-L${level}`, data: batch, pickable: true,
          filled: true, getFillColor: lodColor,
        }),
      },
    ],
  };
  registry.MultiPolygon = registry.Polygon;
  return registry;
}
const LAYER_REGISTRY = buildLayerRegistry();

// ---- hyparquet -> FeatureBatch adapter ---------------------------------------------
//
// hyparquet decodes a GeoArrow `struct<x,y>` column to a plain JS object `{x, y}`, and a
// `list<...>` column to a plain JS array of children (verified by reading hyparquet's
// `assemble.js`: `invertStruct` builds a named object per struct row, `isListLike`
// handling produces an array per list row) -- so a LineString's `geometry` value is an
// array of `{x,y}` objects, a Polygon's is an array of arrays of `{x,y}`, etc. This walks
// that nested JS value generically to the known `depth` and produces the flat
// `x`/`y`/`offsets` arrays `@cogp/render`'s `FeatureBatch` shape wants (geoarrow.ts),
// mirroring the OUTERMOST-FIRST offsets convention its own `buildLineStringGeometry` /
// `buildPolygonGeometry` / `buildMultiPolygonGeometry` expect. Depth-generic on purpose,
// same reasoning as `geoarrow.ts#selectLevel`'s own docstring: hand-special-casing 1-2
// only, then hitting a real depth-3 dataset, is exactly the bug class this avoids.
/**
 * GeoArrow list-nesting depth of the `geometry` column, read from the Parquet file's own
 * GeoParquet `geo` metadata rather than configured per dataset.
 *
 * `rowsToFeatureBatch` needs a CONCRETE depth before it can walk hyparquet's decoded rows,
 * so leaving it undefined is not an option here -- `loadViewPlan`'s `depth ?? inferDepth`
 * happens later, downstream of this. A URL-loaded artifact could be any of the four
 * shapes and the viewer has no business being told which, so it asks the file.
 *
 * `encoding` here is the GeoParquet geometry encoding (`point`, `linestring`, ...) that
 * `io/writer.py`'s `geo_metadata()` writes, NOT the manifest's `encoding` header, which
 * says `geoarrow` vs `wkb`. The two are different fields with the same name.
 */
const GEOARROW_DEPTH = {
  point: 0,
  linestring: 1, multipoint: 1,
  polygon: 2, multilinestring: 2,
  multipolygon: 3,
};

function geoMetadata(metadata) {
  const kv = (metadata && metadata.key_value_metadata) || [];
  const raw = kv.find((e) => e.key === "geo");
  if (!raw || !raw.value) return null;
  try {
    return JSON.parse(raw.value);
  } catch {
    return null;
  }
}

function depthFromParquet(metadata) {
  const geo = geoMetadata(metadata);
  if (!geo) return undefined;
  const col = geo.primary_column || "geometry";
  const enc = geo.columns && geo.columns[col] && geo.columns[col].encoding;
  return enc ? GEOARROW_DEPTH[String(enc).toLowerCase()] : undefined;
}

/** `[west, south, east, north]` the artifact covers, from its GeoParquet `geo` metadata. */
function bboxFromParquet(metadata) {
  const geo = geoMetadata(metadata);
  if (!geo) return null;
  const col = geo.primary_column || "geometry";
  const bbox = geo.columns && geo.columns[col] && geo.columns[col].bbox;
  return Array.isArray(bbox) && bbox.length === 4 && bbox.every(Number.isFinite) ? bbox : null;
}

/**
 * Frame a newly loaded artifact: centre on its bbox and zoom to fit its full extent.
 *
 * Runs on every dataset load. Without it, loading a California artifact while the map sits
 * over Texas plans and fetches perfectly correctly and draws nothing, because none of the
 * fetched rows are on screen -- which reads as "broken" rather than "you are looking at the
 * wrong state". Framing the whole extent is also the view that shows what this format is
 * for: the coarsest LOD level over the entire dataset, one round trip.
 *
 * The bbox comes from the artifact's own GeoParquet `geo` metadata, so this works for a
 * pasted URL with nothing known about it in advance. Artifacts without a readable bbox
 * simply keep the current camera.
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
}

function rowsToFeatureBatch(rows, depth) {
  const lodLevel = new Uint8Array(rows.length);
  const offsets = Array.from({ length: depth }, () => [0]);
  const xs = [];
  const ys = [];
  function recurse(node, level) {
    if (level === depth) {
      xs.push(node.x);
      ys.push(node.y);
      return;
    }
    for (const child of node) recurse(child, level + 1);
    const count = level + 1 === depth ? xs.length : offsets[level + 1].length - 1;
    offsets[level].push(count);
  }
  for (let i = 0; i < rows.length; i++) {
    const [geometry, lod_level] = rows[i];
    lodLevel[i] = lod_level;
    recurse(geometry, 0);
  }
  return {
    lodLevel,
    x: Float64Array.from(xs),
    y: Float64Array.from(ys),
    offsets: offsets.map((a) => Int32Array.from(a)),
  };
}

// Count what actually crosses the wire (cache misses only), same instrumentation trick
// as the reference viewer -- wraps hyparquet's AsyncBuffer.slice.
//
// A REACTIVE read-ahead / range-coalescing layer was tried here first and REMOVED:
//
//   attempt                     wall clock   bytes fetched
//   baseline (no coalescing)         22.1s         31.5 MB
//   coalesce nearby ranges           42.4s        281.6 MB
//   2MB forward read-ahead           42.2s       1000.3 MB   (file is 790 MB)
//
// Both lost badly. hyparquet does not request bytes in ascending file order -- it walks
// column chunks -- so a forward read-ahead is discarded before the next request needs it,
// and widening a request to span cached blocks re-downloads what is already held. The
// conclusion recorded at the time was that any future attempt must coalesce with knowledge
// of the FULL set of ranges up front rather than reacting to one `slice` at a time. That is
// what `coalesce.js` now does -- it plans one byte span per row group from the footer
// metadata this viewer already holds -- and it SUPERSEDES the reactive attempt above, which
// stays on the record only to explain why the cheap version of the idea does not work.
//
// The dominant cost is not transfer, which is why request COUNT is the thing worth cutting.
// At a 5.8s median request duration for 66KB chunks, almost all of it is queueing behind
// per-origin concurrency limits (a browser opens ~6 connections per origin, and `limiter`
// below caps issue at 8) and, cross-origin, CORS preflights. The bucket serving these
// artifacts does return `Access-Control-Max-Age: 3000`, so a preflight IS cacheable and
// only the first range read of a session pays the extra round trip -- an earlier note here
// said otherwise, which was true of that bucket's configuration then and is not now.

/** The only two columns this viewer ever reads. Shared with the coalescing planner, which
 *  computes byte spans for exactly the columns `parquetRead` will select -- if these two
 *  lists drifted, every read would fall outside its planned span and pass through
 *  uncoalesced (correct, just slow), so they are one constant. */
const PARQUET_COLUMNS = ["geometry", "lod_level"];

/**
 * How many bytes of CONSECUTIVE row-group spans `coalescedBuffer` may bridge into a single
 * request; 0 coalesces within a row group only, which is the default and why.
 *
 * Measured in Node against the S3-hosted California artifacts (bench harness importing this
 * same `coalesce.js`; requests/bytes are the L0 statewide first paint, then the same read
 * for a downtown-LA viewport at the default 5,000-row budget):
 *
 *   dataset        setting        statewide L0                zoom to a city
 *                                 reqs     bytes    wall      reqs     bytes    wall
 *   ca-fabric      baseline         39   1.30 MB    0.4s         6   0.19 MB    0.1s
 *                  runBytes 0       13   1.30 MB    0.2s         2   0.19 MB    0.1s
 *                  1 MB runs         2   1.97 MB    0.2s         2   1.96 MB    0.1s
 *                  2 MB runs         1   2.08 MB    0.2s         2   4.15 MB    0.2s
 *   ca-buildings   baseline        294  20.24 MB    1.9s        24   1.62 MB    0.4s
 *                  runBytes 0       98  20.24 MB    0.8s         8   1.62 MB    0.3s
 *                  1 MB runs        24  21.89 MB    0.9s         4   3.63 MB    0.3s
 *                  2 MB runs        12  23.70 MB    0.9s         3   6.09 MB    0.3s
 *   ca-segments    baseline        477  31.48 MB    3.4s       108   6.87 MB    0.9s
 *                  runBytes 0      159  31.48 MB    1.4s        36   6.87 MB    0.5s
 *                  1 MB runs        40  38.79 MB    1.3s        10   9.72 MB    0.6s
 *                  2 MB runs        20  39.99 MB    1.4s         7  14.04 MB    0.8s
 *
 * `runBytes = 0` is the whole win and none of the cost: it cuts requests by exactly 3x (the
 * three leaf chunks `lod_level`, `geometry.x`, `geometry.y` become one) for BYTE-IDENTICAL
 * transfers, and more than halves wall clock on every dataset. Merging further does buy
 * another 4-8x on requests, but never once beat `runBytes = 0` on wall clock here, and the
 * bytes it adds are worst exactly where the viewer spends most of its time: zoomed in, a
 * plan selects a few scattered row groups, so a merged run bridges neighbours nobody asked
 * for -- 10x the bytes for ca-fabric's city view at 1 MB, 22x at 2 MB, for no reduction in
 * requests at all (2 either way). Left as a knob rather than deleted because the balance
 * flips for a high-latency origin without a cacheable preflight, where a request costs more
 * than the bytes it drags along; 1 MB is the setting to try first if so.
 */
const COALESCE_RUN_BYTES = 0;

/**
 * A range-reading AsyncBuffer whose in-flight reads can be cancelled.
 *
 * Zooming fires a new plan every 180ms, and each plan can issue hundreds of range reads
 * (159 row groups x 3 column chunks for a statewide line view). Nothing used to cancel the
 * previous plan's reads: `update()` discarded their RESULTS via the generation check, but
 * the requests themselves ran to completion, holding connections and buffers. A few
 * seconds of zooming stacks thousands of live fetches and the tab dies.
 *
 * The signal is read per call rather than captured, so one controller can cancel every read
 * belonging to a superseded plan without rebuilding the buffer.
 */
/**
 * Cap how many range reads are in flight at once.
 *
 * One plan can coalesce 159 row groups into a single contiguous run, and the Parquet reader
 * then issues every column chunk in that run concurrently -- measured at 477 simultaneous
 * fetches for one statewide view. A browser only opens ~6 connections per origin, so the
 * other ~470 sit in the connection pool holding promises and buffers. Zoom a few times
 * before they drain and there are thousands live; that is what kills the tab, and
 * cancellation alone cannot help because the damage is done at issue time.
 *
 * Capping also makes cancellation far more effective: reads that never started are simply
 * never issued when the plan is superseded, instead of being started and then aborted.
 */
function limiter(max) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < max && queue.length) {
      const job = queue.shift();
      active++;
      job().finally(() => { active--; pump(); });
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push(() => fn().then(resolve, reject));
    pump();
  });
}

function abortableBuffer(url, byteLength, wire, getSignal, maxConcurrent = 8) {
  const gate = limiter(maxConcurrent);
  return {
    byteLength,
    slice(start, end) {
      return gate(async () => {
      const hi = end ?? byteLength;
      wire.requests++;
      wire.bytes += hi - start;
      wire.inflight++;
      wire.peakInflight = Math.max(wire.peakInflight, wire.inflight);
      try {
        // Checked HERE, not before queueing: a read can sit in the gate for seconds while
        // the plan that wanted it is superseded, and issuing it then is pure waste.
        const signal = getSignal();
        if (signal && signal.aborted) {
          const e = new Error("aborted before issue");
          e.name = "AbortError";
          throw e;
        }
        const res = await fetch(url, {
          headers: { Range: `bytes=${start}-${hi - 1}` },
          signal,
        });
        if (res.status !== 206 && res.status !== 200) {
          throw new Error(`range read failed: HTTP ${res.status} for bytes=${start}-${hi - 1}`);
        }
        const buf = await res.arrayBuffer();
        wire.completed++;
        return buf;
      } catch (e) {
        if (isAbort(e)) wire.aborted++;
        else wire.failed++;
        throw e;
      } finally {
        wire.inflight--;
      }
      });
    },
  };
}

/** True for the DOMException a cancelled fetch rejects with, at any nesting depth. */
function isAbort(e) {
  return !!e && (e.name === "AbortError" || /aborted|abort/i.test(String(e.message || "")));
}

function instrument(buf, wire) {
  return {
    byteLength: buf.byteLength,
    async slice(start, end) {
      wire.requests++;
      wire.bytes += (end ?? buf.byteLength) - start;
      return buf.slice(start, end);
    },
  };
}

// ---- App state ----------------------------------------------------------------------

const state = {
  datasetId: null,
  manifest: null,
  file: null,
  metadata: null,
  depth: null,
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
  cache: new Map(), // "level:start:end" -> FeatureBatch
  wire: { bytes: 0, requests: 0, wasted: 0, inflight: 0, peakInflight: 0, completed: 0, aborted: 0, failed: 0 },
  /** Cancels the in-flight plan's range reads when a newer plan supersedes it. */
  abort: null,
  fileBytes: 0,
  generation: 0,
  // Hilbert overlay + manifest inspector state (see hilbert-overlay.js / manifest-inspector.js).
  hilbert: "off", // 'off' | 'curve' | 'both' | 'rowgroups'
  hilbertLabels: false,
  hilbertOrder: null, // null = auto (orderForBounds)
  lastPlan: null, // { bbox, plan } from the most recent planView() call, for the overlay
  lastDataLayers: [],
  pickedRg: null,
};

/** Observes every `planView` call via the same `{ bbox, plan, manifest }` shape
 *  `COGeoParquetLayer`'s own `onPlan` prop already uses (`layers.ts`'s `COGeoParquetPlanInfo`)
 *  -- this demo doesn't construct `COGeoParquetLayer` itself (see module docstring), but its
 *  own render loop calls `planView` at exactly the same point, so the inspector observes it
 *  the same way it would observe a real `onPlan` callback. */
const NO_RENDER = new URLSearchParams(location.search).has("norender");

const inspector = new ManifestInspector("mi");

/** Rough retained size of a decoded batch, for bounding the cache by bytes not entries. */
function batchBytes(b) {
  if (!b) return 0;
  let n = (b.x?.byteLength ?? 0) + (b.y?.byteLength ?? 0) + (b.lodLevel?.byteLength ?? 0);
  for (const o of b.offsets ?? []) n += o?.byteLength ?? o?.length * 4 ?? 0;
  return n;
}

/**
 * Decoded row-group cache, bounded by BYTES.
 *
 * One entry per ROW GROUP, because that is what `loadViewPlan` now asks for: a row group's
 * `level:start:end` is a property of the file, not of the viewport, so a pan re-uses every
 * entry for a row group it still selects. (While this was keyed by `loadViewPlan`'s
 * coalesced RUNS, a pan that moved one run boundary invalidated every row group in that
 * run and re-decoded all of them.)
 *
 * It was also an unbounded `Map`, which is fine while a view keeps re-selecting the same row
 * groups -- 36 entries in a logged session -- and fatal once panning makes every plan select
 * DIFFERENT ones. Each entry retains a fully decoded batch: float64 x/y plus offsets, far
 * larger than the compressed bytes that produced it. A continental pan crashed the tab with
 * rendering disabled and the basemap off, which is what isolated it to here.
 *
 * Bounded by bytes rather than entry count because row-group sizes vary by two orders of
 * magnitude: 24 entries of 10k rows and 24 of 1M rows are not the same commitment.
 * Insertion order is eviction order (Map preserves it), which for a pan is close enough to
 * LRU without tracking access times.
 */
const CACHE_BYTE_BUDGET = 192 * 1024 * 1024;

function cachePut(key, batch) {
  state.cache.set(key, batch);
  state.cacheBytes = (state.cacheBytes ?? 0) + batchBytes(batch);
  while (state.cacheBytes > CACHE_BYTE_BUDGET && state.cache.size > 1) {
    const oldest = state.cache.keys().next().value;
    state.cacheBytes -= batchBytes(state.cache.get(oldest));
    state.cache.delete(oldest);
    state.cacheEvicted = (state.cacheEvicted ?? 0) + 1;
  }
}

function makeFetchRowGroup() {
  return async ({ level, start, end, signal }) => {
    // `loadViewPlan` calls this once per row group, so `[start, end)` are that row group's
    // own row bounds -- the same key every view that selects it produces.
    const key = `${level}:${start}:${end}`;
    const cached = state.cache.get(key);
    if (cached) return cached;
    let rows;
    await parquetRead({
      file: state.file,
      metadata: state.metadata,
      columns: PARQUET_COLUMNS,
      rowStart: start,
      rowEnd: end,
      compressors,
      onComplete: (d) => {
        rows = d;
      },
    });
    if (signal?.aborted) {
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    }
    const batch = rowsToFeatureBatch(rows, state.depth);
    cachePut(key, batch);
    return batch;
  };
}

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
let pendingUpdate = null;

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
    clearTimeout(pendingUpdate);
    pendingUpdate = setTimeout(() => void update(), 180);
    return viewState;
  },
  onError: (err) => {
    $("err").textContent = "deck.gl layer error: " + String(err && err.message ? err.message : err);
    console.error(err);
  },
  layers: basemapLayers(),
});

// ---- Core update loop -----------------------------------------------------------------

/** Redraw with whatever data layers and overlay layers are currently current, without
 *  re-planning or re-fetching -- used both at the end of `update()` and by UI controls
 *  (hilbert toggle, labels, draw order) that only change how the SAME plan is drawn. */
function repaint() {
  deckInstance.setProps({ layers: [...basemapLayers(), ...state.lastDataLayers, ...overlayLayers()] });
}

async function update() {
  // All three, not just the manifest: `loadDataset` sets `state.manifest` and only THEN
  // awaits the Parquet buffer and its footer, so there is a real window where a manifest
  // is present and the file is not. `onViewStateChange` debounces update() by 180ms, which
  // local fixtures beat and a cross-origin 477MB artifact does not -- that window is how
  // "parquet expected AsyncBuffer" got thrown the moment the viewer was pointed at S3.
  // loadDataset calls update() itself once everything is ready, so returning early here
  // drops nothing.
  if (!state.manifest || !state.file || !state.metadata) return;
  // Cancel the superseded plan's reads. The generation check below already discards their
  // RESULTS; without this the requests still run to completion, and a few seconds of
  // zooming leaves thousands of live fetches holding connections and buffers.
  if (state.abort) state.abort.abort();
  const controller = new AbortController();
  state.abort = controller;

  const gen = ++state.generation;
  const bbox = bboxOf(currentViewState);
  const plan = planView(state.manifest, bbox, state.budget);

  // Observe the plan the same way COGeoParquetLayer's own `onPlan` prop would (see
  // `state.lastPlan`'s docstring) -- BEFORE the fetch, same as the layer does.
  state.lastPlan = { bbox, plan };
  inspector.observe({ bbox, plan, manifest: state.manifest });

  if (plan.level < 0) {
    state.lastDataLayers = [];
    repaint();
    return;
  }

  const b0 = state.wire.bytes;
  const r0 = state.wire.requests;
  let batches;
  try {
    // The signal goes to `loadViewPlan` as well as to the buffer: the buffer cancels reads
    // already in flight, while `loadViewPlan` stops ISSUING the rest -- a plan is hundreds
    // of row-group reads and most of them have not started yet when a view change lands.
    batches = await loadViewPlan(
      state.manifest, plan, state.depth, makeFetchRowGroup(), controller.signal);
  } catch (e) {
    // An abort here is this function cancelling ITSELF from a newer call -- expected, and
    // not something to surface. Anything else is a real failure.
    if (isPlanAborted(e) || isAbort(e) || controller.signal.aborted) return;
    throw e;
  }
  if (gen !== state.generation) return; // superseded by a newer view change

  if (state.family === null && batches.length > 0) {
    onFamilyKnown(familyForRecordBatch(batches[0].batch));
  }

  updateHud(plan, batches, state.wire.bytes - b0, state.wire.requests - r0);

  const defs = state.family ? LAYER_REGISTRY[state.family] ?? [] : [];
  const chosen = defs.find((d) => d.id === state.layerId) ?? defs[0];
  // `?norender=1` bisects a memory leak: fetching, decoding and Arrow batch construction
  // all still run, but no deck.gl layer is built from the result. If heap still climbs with
  // this on, the leak is in fetch/decode/cache; if it goes flat, it is the render layers
  // holding onto batches or GPU buffers.
  state.lastDataLayers = (chosen && !NO_RENDER)
    ? batches.map(({ level, batch }) => chosen.build(batch, level))
    : [];
  repaint();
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
    : `o${r.order} · ${r.cells.toLocaleString()} cells` +
      (state.hilbert === "both" ? ` · ${r.hits} lit` : "") +
      (state.hilbert === "rowgroups" ? ` · L${level} · ${r.groups} row groups` : "");
  return r.layers;
}

function showChain() {
  const level = state.lastPlan?.plan.level ?? -1;
  $("chain").innerHTML =
    state.manifest && state.pickedRg != null
      ? rowGroupChainHTML(state.manifest, level, state.pickedRg)
      : '<div class="mi-d">row-group mode: click the curve to trace one to its rows</div>';
}

function onFamilyKnown(family) {
  state.family = family;
  const defs = LAYER_REGISTRY[family] ?? [];
  state.layerId = defs[0]?.id ?? null;
  renderLayerButtons();
}

// ---- HUD ------------------------------------------------------------------------------

function updateHud(plan, batches, dBytes, dReqs) {
  const feats = batches.reduce((a, b) => a + b.batch.numRows, 0);
  $("family").textContent = state.family ?? "–";
  $("lvl").textContent = `L${plan.level} of ${state.manifest.layers.length - 1}`;
  $("feats").textContent = feats.toLocaleString();
  $("rgs").textContent = plan.picked.reduce((a, p) => a + p.groups.length, 0);
  $("rng").textContent = plan.ranges.length;
  $("bytes").textContent = fmtB(dBytes);
  $("reqs").textContent = dReqs;
  $("total").textContent = fmtB(state.wire.bytes);
  $("cache").textContent = `${state.cache.size} row groups`;
  $("levels").innerHTML = state.manifest.layers
    .map((_, i) => {
      const on = i <= plan.level;
      return `<i class="${on ? "on" : ""}" title="L${i}${on ? "" : " (not in this plan)"}"
                 style="background:${on ? lodCss(i) : lodCss(i, 0.16)}"></i>`;
    })
    .join("");

  // Per-level breakdown of THIS view: reuses `ManifestInspector`'s own `perLevel`
  // computation (`inspector.log[0]`, already populated by the `inspector.observe(...)` call
  // in `update()` right before this function runs) rather than recomputing it here --
  // exactly the same numbers the "3 · budget → level" panel on the right shows, just laid
  // out as a per-level bar chart in the primary HUD instead of prose.
  const entry = inspector.log[0];
  if (entry) {
    const maxRows = Math.max(1, ...entry.perLevel.map((p) => p.rows));
    $("levelBreakdown").innerHTML = entry.perLevel
      .map(
        (p) => `<div class="lv"><b style="color:${lodCss(p.level)}">L${p.level}</b>
        <u><s style="width:${(100 * p.rows) / maxRows}%;background:${lodCss(p.level)}"></s></u>
        <em>${p.n} rg → ${p.rows.toLocaleString()} rows</em>
      </div>`,
      )
      .join("");
  } else {
    $("levelBreakdown").innerHTML = "";
  }

  // Actual file size vs. bytes actually fetched this session (the format's whole argument,
  // made concrete). `state.fileBytes` comes from hyparquet's `asyncBufferFromUrl`, which
  // resolves the TRUE Content-Length of the companion Parquet file via a HEAD/range probe
  // (see `loadDataset`) -- not a manifest-declared estimate (docs/FORMAT.md's header has no
  // total-file-size key; `rows`/`renderable_rows` count rows, not bytes). `state.wire.bytes`
  // counts only genuine cache-miss network reads (see `instrument()`'s docstring below) --
  // repeated fetches of an already-cached row-group range are NOT recounted, so this ratio
  // cannot be inflated by redundant reads.
  const pct = state.fileBytes ? (100 * state.wire.bytes) / state.fileBytes : 0;
  $("dlfill").style.width = Math.min(100, pct).toFixed(2) + "%";
  $("dlpct").textContent = state.fileBytes
    ? `${pct.toFixed(3)}% of the ${fmtB(state.fileBytes)} file fetched so far (${fmtB(state.wire.bytes)})`
    : "–";
}

// ---- Dataset / layer / budget / basemap controls --------------------------------------

async function loadDataset(id) {
  const ds = DATASETS[id];
  $("err").textContent = "";
  state.datasetId = id;
  markDatasetButtons();
  try {
    // `preloaded` is set by `loadRemote`, which has already fetched this manifest to
    // discover the companion Parquet name; re-fetching it here would be a second
    // round trip for no new information.
    const manifest = ds.preloaded ?? await readManifest(ds.manifest);
    // Same guard `COGeoParquetLayer` runs internally (`layers.ts#_openManifest`) -- called
    // explicitly here because this demo builds its own render loop (to support switching
    // sublayer type, which `COGeoParquetLayer` does not expose) rather than constructing
    // `COGeoParquetLayer` itself. It matters most for URL-loaded artifacts: paste a
    // WKB-encoded one and this throws an explanatory message instead of failing deep
    // inside a deck.gl layer that has no idea what WKB is.
    assertRenderableEncoding(manifest.header);

    state.manifest = manifest;
    state.depth = ds.depth;   // provisional; replaced by depthFromParquet below
    // Cleared together, and re-set together below: the coalescing wrapper is built FROM the
    // footer, so `state.file` and `state.metadata` describe one file or neither. Leaving the
    // previous dataset's pair in place while this one loads would let `update()`'s guard
    // (which requires all three) pass on a mismatched combination.
    state.file = null;
    state.metadata = null;
    state.family = null;
    state.layerId = null;
    state.cache = new Map();
    state.cacheBytes = 0;
    state.cacheEvicted = 0;
    state.wire = { bytes: 0, requests: 0, wasted: 0, inflight: 0, peakInflight: 0, completed: 0, aborted: 0, failed: 0 };
    if (state.abort) state.abort.abort();
    state.abort = null;
    state.lastPlan = null;
    state.pickedRg = null;
    inspector.reset();
    showChain();
    renderLayerButtons();

    // Explicit byteLength, so hyparquet does not fall back to its own HEAD -- see
    // `remoteByteLength` for why HEAD cannot be trusted on a compressing server.
    const byteLength = await remoteByteLength(ds.parquet);
    // Not `asyncBufferFromUrl`: its reads cannot be cancelled, and a superseded plan's
    // hundreds of reads must be. A byte cache is still applied on top for byte-level reuse
    // -- `state.cache` above only memoises fully decoded row groups -- but `evictingCache`
    // rather than hyparquet's `cachedAsyncBuffer`: that one caches the PROMISE and never
    // evicts, so every read aborted by a view change would be replayed as an `AbortError`
    // for the rest of the session and those row groups would silently stop rendering.
    const base = evictingCache(
      abortableBuffer(ds.parquet, byteLength, state.wire, () => state.abort && state.abort.signal));
    // The footer read goes to the UNWRAPPED buffer, necessarily: it is what produces the
    // metadata the coalescing wrapper plans from. (It would pass through anyway -- the
    // footer lies outside every column-chunk span -- but the ordering is the point.)
    const metadata = await parquetMetadataAsync(base);
    // Coalescing OUTSIDE cache-and-abort, so one span fetch is one cancellable, cached,
    // counted request and its sub-slices are pure memory reads; see `coalescedBuffer`'s
    // docstring for why the other orderings are worse.
    state.metadata = metadata;
    state.file = coalescedBuffer(base, metadata, PARQUET_COLUMNS, { runBytes: COALESCE_RUN_BYTES });
    // The file is authoritative about its own geometry nesting; `ds.depth` is only a
    // fallback for an artifact whose `geo` metadata is missing or unrecognised.
    const derived = depthFromParquet(state.metadata);
    if (derived === undefined && ds.depth === undefined) {
      throw new Error(
        "cannot determine the geometry nesting depth: the Parquet has no readable " +
        "GeoParquet `geo` metadata and no depth was configured for this dataset.");
    }
    state.depth = derived !== undefined ? derived : ds.depth;
    state.fileBytes = byteLength;
    fitToArtifact(bboxFromParquet(state.metadata));
    // `fitToArtifact` moves the camera, which fires `onViewStateChange` and schedules a
    // debounced update. That update would bump `state.generation` mid-flight and make the
    // `await update()` below return early as "superseded" -- so the caller's await resolves
    // in ~2s while the real fetch runs for another ~20s, and any UI tracking that await
    // (the load button) reports the wrong thing. Cancel it: the awaited update below is the
    // one that should run, and it already uses the camera fitToArtifact just set.
    clearTimeout(pendingUpdate);
    pendingUpdate = null;
    $("filetotal").textContent = fmtB(state.fileBytes);

    await update();
  } catch (e) {
    $("err").textContent = String((e && e.message) || e);
    console.error(e);
  }
}

function markDatasetButtons() {
  for (const b of document.querySelectorAll("#datasets button")) {
    b.classList.toggle("sel", b.dataset.d === state.datasetId);
  }
}

function renderDatasetButtons() {
  const el = $("datasets");
  el.innerHTML =
    '<span class="lbl">dataset</span>' +
    Object.entries(DATASETS)
      .map(([id, ds]) => `<button data-d="${id}">${ds.label}</button>`)
      .join("");
  for (const b of el.querySelectorAll("button")) b.onclick = () => void loadDataset(b.dataset.d);
  markDatasetButtons();
}

/**
 * True byte length of a remote file, taken from a Range response rather than HEAD.
 *
 * HEAD's `content-length` is the length of what the server would SEND, which is the
 * COMPRESSED size whenever it applies `content-encoding`. GitHub Pages gzips
 * `application/octet-stream`, so a browser (which always sends `Accept-Encoding`) is told
 * a 47,558,256-byte Parquet is 46,661,322 bytes. hyparquet then computes the footer offset
 * from that and reads ~900KB short of the end -- "parquet file invalid (footer != PAR1)".
 * curl hid the problem by not requesting compression.
 *
 * A range request does not have this ambiguity: it is served uncompressed and its
 * `Content-Range` total is the real entity size (`bytes 0-0/47558256`).
 *
 * Cross-origin, `Content-Range` is only readable if the server lists it in
 * `Access-Control-Expose-Headers`, so HEAD remains the fallback -- with the caveat that a
 * cross-origin compressing server cannot be detected and will still mis-size. Such a host
 * cannot serve this format correctly anyway, since its ranges would address compressed
 * bytes.
 */
async function remoteByteLength(url) {
  try {
    const r = await fetch(url, { headers: { Range: "bytes=0-0" } });
    const cr = r.headers.get("content-range");
    if (r.status === 206 && cr) {
      const m = /\/\s*(\d+)\s*$/.exec(cr);
      if (m) return Number(m[1]);
    }
  } catch {
    /* fall through to HEAD */
  }
  const h = await fetch(url, { method: "HEAD" });
  if (!h.ok) throw new Error(`could not size ${url} (HTTP ${h.status})`);
  const len = Number(h.headers.get("content-length"));
  if (!Number.isFinite(len) || len <= 0) {
    throw new Error(`server did not report a usable size for ${url}`);
  }
  return len;
}

/**
 * Load an artifact from an arbitrary URL typed into the HUD.
 *
 * Only the MANIFEST url is asked for. The companion Parquet is read from the manifest's
 * own `parquet` header field and resolved relative to the manifest's URL -- which is
 * exactly what that field is for, and means a correctly-built artifact pair needs one
 * input rather than two. `depth` is deliberately left undefined so `loadViewPlan` infers
 * the GeoArrow nesting from the data itself; a pasted artifact could be points, lines,
 * polygons or multipolygons and the viewer should not have to be told which.
 *
 * The host must serve HTTP Range requests and allow the `Range` header via CORS. Those
 * failures surface as opaque network errors in the browser, so they are called out
 * explicitly in the message rather than shown raw.
 */
async function loadRemote(rawUrl) {
  const url = String(rawUrl || "").trim();
  $("err").textContent = "";
  if (!url) return;
  if (!/^https?:\/\//i.test(url)) {
    $("err").textContent = "enter an http(s) URL to a .gpqm manifest";
    return;
  }

  const go = $("remoteGo");
  const label0 = go.textContent;
  go.textContent = "loading…";
  go.disabled = true;
  try {
    let manifest;
    try {
      manifest = await readManifest(url);
    } catch (e) {
      throw new Error(
        `could not read the manifest at ${url} -- ${String((e && e.message) || e)}. ` +
        "If the host is another origin it must allow CORS and the Range header.");
    }

    const companion = manifest.header && manifest.header.parquet;
    if (!companion) {
      throw new Error("manifest has no `parquet` field, so its companion file cannot be " +
                      "resolved; this artifact was written by a producer that omits it.");
    }
    const parquetUrl = new URL(companion, url).href;

    // Labelled with the manifest basename -- the thing that was actually pasted. Labelling
    // it with the companion Parquet name meant loading `tx.gpqm` produced a button reading
    // "tx.parquet", sitting next to the shipped "Texas" button, which read as two datasets.
    const shown = decodeURIComponent(url.split("/").pop().split("?")[0]) || url;
    DATASETS[REMOTE_ID] = {
      label: `URL: ${shown}`,
      manifest: url,
      parquet: parquetUrl,
      depth: undefined,          // inferred from the data by loadViewPlan
      preloaded: manifest,
      remote: true,
    };
    renderDatasetButtons();
    await loadDataset(REMOTE_ID);
  } catch (e) {
    $("err").textContent = String((e && e.message) || e);
  } finally {
    go.textContent = label0;
    go.disabled = false;
  }
}

function renderLayerButtons() {
  const el = $("layers");
  const defs = state.family ? LAYER_REGISTRY[state.family] ?? [] : [];
  $("layerNote").textContent = state.family
    ? `layers offered for ${state.family} geometry (derived from the loaded artifact, not hardcoded)`
    : "";
  el.innerHTML =
    (defs.length ? '<span class="lbl">layer</span>' : "") +
    defs.map((d) => `<button data-l="${d.id}" class="${d.id === state.layerId ? "sel" : ""}">${d.label}</button>`).join("");
  for (const b of el.querySelectorAll("button")) {
    b.onclick = () => {
      state.layerId = b.dataset.l;
      renderLayerButtons();
      void update();
    };
  }
}

function markBudgetButtons() {
  for (const b of document.querySelectorAll("#budgets button")) {
    b.classList.toggle("sel", Number(b.dataset.b) === state.budget);
  }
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
    void update();
  };
}
for (const b of document.querySelectorAll("#basemaps button")) {
  b.onclick = () => {
    state.basemap = b.dataset.m;
    markBasemapButtons();
    void update();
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
markBasemapButtons();
markHilbertButtons();
showChain();
$("note").textContent =
  "Parquet reads: hyparquet, via HTTP Range requests. Colors are by lod_level (this format's own field) -- " +
  "@cogp/render's pipeline carries only geometry + lod_level through, not other passthrough attributes.";
// ---- diagnostics ---------------------------------------------------------------------
// Exposed for manual reproduction of the zoom crash. The interesting number is `inflight`:
// if it climbs without bound while zooming, superseded plans are still fetching and the
// abort path is not working. `aborted` climbing instead is the fix doing its job.
window.__cogpDiag = () => ({
  dataset: state.datasetId,
  plans: state.generation,
  inflightNow: state.wire.inflight,
  peakInflight: state.wire.peakInflight,
  requests: state.wire.requests,
  // How many byte spans the footer was planned into: with COALESCE_RUN_BYTES = 0 this is
  // the file's row-group count, and `requests` should stay near one per row group READ --
  // if it drifts back towards three per row group, reads are missing their spans and
  // passing through uncoalesced.
  coalescedSpans: state.file && state.file.spans ? state.file.spans.length : 0,
  completed: state.wire.completed,
  aborted: state.wire.aborted,
  failed: state.wire.failed,
  fetchedMB: +(state.wire.bytes / 1048576).toFixed(1),
  cachedRowGroups: state.cache.size,
  cacheMB: +(((state.cacheBytes ?? 0) / 1048576).toFixed(1)),
  cacheEvicted: state.cacheEvicted ?? 0,
  // Basemap tiles are fetched by deck.gl, not by this app, so they never appear in
  // `state.wire`. Counting them here is what distinguishes "our data leaks" from "the
  // basemap cache is eating the heap" in a crash log.
  basemap: state.basemap,
  basemapTiles: performance.getEntriesByType("resource")
    .filter((e) => e.name.includes("openstreetmap.org")).length,
  heapMB: performance.memory
    ? Math.round(performance.memory.usedJSHeapSize / 1048576) : "n/a",
  heapLimitMB: performance.memory
    ? Math.round(performance.memory.jsHeapSizeLimit / 1048576) : "n/a",
  lastError: document.getElementById("err")?.textContent.trim() || null,
});
console.info("cogp: call __cogpDiag() in the console for fetch/abort/heap counters");

// A programmatic zoom, for reproducing view-change bugs without a real pointer.
// Synthetic WheelEvents do not reach deck.gl's controller and Playwright's trusted wheel
// events did not either, so automated stress tests of the zoom path measured nothing. This
// drives the SAME path a real zoom does -- set the view state, run a plan -- so a leak or a
// pileup reproduces identically.
window.__cogpZoom = async (deltaZoom, opts = {}) => {
  currentViewState = {
    ...currentViewState,
    zoom: Math.max(1, Math.min(18, currentViewState.zoom + deltaZoom)),
    longitude: currentViewState.longitude + (opts.dLon ?? 0),
    latitude: currentViewState.latitude + (opts.dLat ?? 0),
  };
  deckInstance.setProps({ initialViewState: currentViewState });
  clearTimeout(pendingUpdate);
  await update();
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
  console.info("cogp: ?log=1 active - streaming diagnostics to the dev server");
}


// ---- remote-URL loader wiring ------------------------------------------------------
$("remoteGo").onclick = () => void loadRemote($("remoteUrl").value);
$("remoteUrl").onkeydown = (e) => {
  if (e.key === "Enter") void loadRemote($("remoteUrl").value);
};
// A `?url=` query parameter loads an artifact directly, so a link can point at one
// without the recipient having to paste anything.
const _q = new URLSearchParams(location.search).get("url");
if (_q) {
  $("remoteUrl").value = _q;
  void loadRemote(_q);
} else {
  void loadDataset("tx");
}
