/**
 * HilbertOverlay — draws the Hilbert curve itself over the map.
 *
 * Ported from `geoparquet-tiling/viewer/hilbert-overlay.js` (frozen reference) to
 * `@ready/co-geoparquet-layers`'s exports. Self-contained, like `manifest-inspector.js`: it builds deck.gl
 * layers from the current bounds and returns them. Delete this file and its call site and
 * nothing else changes.
 *
 * The only real change from the original: the original took a single `deck` UMD global and
 * read `deck.PathLayer`/`deck.ScatterplotLayer`/`deck.TextLayer` off it. This module has no
 * UMD global to read (the demo loads `@deck.gl/layers` as a real ES module from esm.sh, see
 * `app.js`'s docstring for why), so the three layer classes are passed in explicitly as
 * `layers` instead — same shape otherwise, right down to `ORDER`/`xyToLonLat`/`lonlatToXY`
 * still coming from the same mercator module (`@ready/co-geoparquet-layers`'s `mercator.ts`, exported from
 * its main barrel, unchanged from the frozen reference's `gpq.js`).
 *
 * The curve cannot be drawn at its true order. The index is order 31, i.e. 4^31 ≈ 4.6e18
 * cells; a screen has ~1e6 pixels. So the overlay picks an order at which the *visible* box
 * holds a legible number of cells (~24 across by default) and draws that. Zooming in raises
 * the order automatically, which is exactly what the range decomposition
 * (`hilbert.ts#hilbertRanges`) does internally — so the picture is a faithful view of the
 * structure at the scale you are looking at, not a different curve.
 *
 * Two things are drawn:
 *   the curve      the order in which space is visited - the snake that makes a 2D box
 *                  collapse into a few 1D intervals
 *   the ranges     the segments the current query actually selected, highlighted; this is
 *                  why a rectangle needs several ranges rather than one
 */
import { ORDER, xyToLonLat, lonlatToXY } from "../packages/layers/dist/src/index.js";

/** Forward Hilbert index at a small order (fits in a Number for order <= ~26). */
function hilbertSmall(cx, cy, order) {
  let x = cx,
    y = cy,
    d = 0;
  const n = 1 << order;
  for (let s = n >> 1; s > 0; s >>= 1) {
    const rx = (x & s) > 0 ? 1 : 0;
    const ry = (y & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        x = n - 1 - x;
        y = n - 1 - y;
      }
      const t = x;
      x = y;
      y = t;
    }
  }
  return d;
}

/** Order at which the visible box spans roughly `cellsAcross` cells. */
export function orderForBounds(bounds, cellsAcross = 24) {
  const [w, s, e, n] = bounds;
  const [x0, y1] = lonlatToXY(w, s);
  const [x1, y0] = lonlatToXY(e, n);
  const extent = Math.max(1, Math.min(Math.abs(x1 - x0), Math.abs(y1 - y0)));
  const o = Math.round(Math.log2(2 ** ORDER / (extent / cellsAcross)));
  return Math.max(1, Math.min(20, o));
}

/**
 * Build the curve path across the visible box.
 * Returns { path, order, cells, segments } where `path` is [lon,lat][] in visit order.
 */
export function hilbertPath(bounds, order) {
  const [w, s, e, n] = bounds;
  const [ax, ay1] = lonlatToXY(w, s);
  const [bx, ay0] = lonlatToXY(e, n);
  const x0 = Math.min(ax, bx),
    x1 = Math.max(ax, bx);
  const y0 = Math.min(ay0, ay1),
    y1 = Math.max(ay0, ay1);

  const size = 2 ** (ORDER - order); // cell width in quantized units
  const cx0 = Math.floor(x0 / size),
    cx1 = Math.floor(x1 / size);
  const cy0 = Math.floor(y0 / size),
    cy1 = Math.floor(y1 / size);
  const nCells = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
  if (nCells > 40_000) return { path: [], order, cells: nCells, truncated: true };

  const cells = [];
  for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) cells.push([hilbertSmall(cx, cy, order), cx, cy]);
  cells.sort((p, q) => p[0] - q[0]);

  const half = size / 2;
  const path = cells.map(([, cx, cy]) => xyToLonLat(cx * size + half, cy * size + half));
  return { path, order, cells: nCells, indices: cells.map((c) => c[0]), size };
}

/** Largest i with a[i] <= v, over a sorted BigInt64Array. */
function bucket(a, v) {
  let lo = 0,
    hi = a.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (a[m] <= v) lo = m;
    else hi = m - 1;
  }
  return lo;
}

/** Row groups are shown by ALTERNATING LUMINANCE, not by hue.
 *
 *  Hue already means something on this map: the LOD level, using the same palette the data
 *  layers color by. Giving row groups their own hues put two different meanings into one
 *  channel. So the curve takes the colour of the level it belongs to, and consecutive row
 *  groups simply alternate bright/dim. Hue = which level. Alternation + boundary dots =
 *  where one fetch ends and the next begins. */
export function rowGroupShade(levelColor, i) {
  const f = i % 2 === 0 ? 1 : 0.5;
  return [Math.round(levelColor[0] * f), Math.round(levelColor[1] * f), Math.round(levelColor[2] * f), 235];
}

/**
 * deck.gl layers for the curve and, if given, the query's selected ranges.
 * `ranges` are BigInt [start, end) pairs at ORDER, as produced by `hilbert.ts#hilbertRanges`
 * (via `query.ts#planView`'s `ViewPlan.ranges`).
 *
 * `layers` is `{ PathLayer, ScatterplotLayer, TextLayer }` from `@deck.gl/layers` -- injected
 * rather than read off a UMD global (see module docstring).
 */
export function hilbertLayers(
  layers,
  { bounds, order, ranges = [], showCurve = true, pad = 0, manifest = null, level = -1, labels = false, levelColor = [235, 240, 250], onPickRowGroup = null },
) {
  const { PathLayer, ScatterplotLayer, TextLayer } = layers;
  // `pad` widens the drawn box beyond the viewport. It defaults to 0: padded cells land
  // off-screen where nothing can see them, so widening only costs work.
  const [w, s_, e, n] = bounds;
  const dx = (e - w) * pad,
    dy = (n - s_) * pad;
  const box = [w - dx, s_ - dy, e + dx, n + dy];
  const o = order || orderForBounds(box);
  const { path, cells, indices, truncated } = hilbertPath(box, o);
  if (truncated || path.length < 2) return { layers: [], order: o, cells, truncated };

  const out = [];
  let hits = 0,
    outside = 0;
  if (showCurve === true)
    out.push(
      new PathLayer({
        id: "hilbert-curve",
        data: [{ path }],
        getPath: (d) => d.path,
        getColor: [255, 255, 255, 95],
        widthUnits: "pixels",
        getWidth: 1,
        widthMinPixels: 0.8,
        jointRounded: true,
        capRounded: true,
      }),
    );

  // Colour by row group: each drawn cell is bucketed into the row group whose Hilbert span
  // contains it, then consecutive cells with the same id become one coloured run. The breaks
  // between colours ARE the row-group boundaries - the unit the manifest indexes and the unit
  // a fetch actually downloads. A run is contiguous on screen because Hilbert is contiguous.
  let runs = [];
  const layer = manifest && level >= 0 ? manifest.layers[level] : null;
  if (layer && showCurve === "rowgroups") {
    const span = 1n << BigInt(2 * (ORDER - o));
    let cur = null,
      curId = -1;
    for (let i = 0; i < indices.length; i++) {
      const id = bucket(layer.hilbertStart, BigInt(indices[i]) * span);
      if (id !== curId) {
        if (cur && cur.path.length > 1) runs.push(cur);
        cur = { path: [], id, seq: runs.length };
        curId = id;
        if (i > 0) cur.path.push(path[i - 1]); // join to previous run
      }
      cur.path.push(path[i]);
    }
    if (cur && cur.path.length > 1) runs.push(cur);
    out.push(
      new PathLayer({
        id: "hilbert-rowgroups",
        data: runs,
        getPath: (d) => d.path,
        getColor: (d) => rowGroupShade(levelColor, d.seq),
        widthUnits: "pixels",
        getWidth: 2.4,
        widthMinPixels: 1.5,
        jointRounded: true,
        capRounded: true,
      }),
    );

    // A 2 px line is almost impossible to click. Picking runs in its own render pass keyed on
    // an encoded id rather than on display colour, so a fully transparent, much wider copy of
    // the same paths is pickable while staying invisible.
    if (onPickRowGroup)
      out.push(
        new PathLayer({
          id: "hilbert-rg-pick",
          data: runs,
          getPath: (d) => d.path,
          getColor: [0, 0, 0, 0],
          widthUnits: "pixels",
          getWidth: 14,
          widthMinPixels: 14,
          pickable: true,
          onClick: (info) => {
            onPickRowGroup(info.object.id);
            return true;
          },
        }),
      );
    out.push(
      new ScatterplotLayer({
        id: "hilbert-rg-bounds",
        data: runs.slice(1).map((r) => ({ at: r.path[0] })),
        getPosition: (d) => d.at,
        getRadius: 3.2,
        radiusUnits: "pixels",
        getFillColor: [255, 255, 255, 235],
        stroked: true,
        lineWidthUnits: "pixels",
        getLineWidth: 1,
        getLineColor: [10, 14, 20, 220],
      }),
    );
    if (labels)
      out.push(
        new TextLayer({
          id: "hilbert-rg-labels",
          data: runs.filter((r) => r.path.length > 3).map((r) => ({ ...r, at: r.path[r.path.length >> 1] })),
          getPosition: (d) => d.at,
          getText: (d) => `rg ${d.id}`,
          getSize: 11,
          getColor: [245, 248, 255, 240],
          background: true,
          getBackgroundColor: [8, 11, 18, 205],
          backgroundPadding: [3, 1],
          fontFamily: "ui-monospace, monospace",
          getTextAnchor: "middle",
          getAlignmentBaseline: "center",
        }),
      );
  }

  // Visit-order numbers along the plain curve. The full Hilbert value at ORDER 31 is a
  // 19-digit integer and unreadable on a map, so these are the cell's POSITION along the
  // drawn curve (0..cells-1) - the thing the eye is actually trying to follow. Decimated to
  // ~24 labels so they stay legible.
  if (showCurve === true && labels && path.length > 1) {
    const step = Math.max(1, Math.round(path.length / 24));
    const pts = [];
    for (let i = 0; i < path.length; i += step) pts.push({ at: path[i], i });
    out.push(
      new TextLayer({
        id: "hilbert-seq",
        data: pts,
        getPosition: (d) => d.at,
        getText: (d) => `#${d.i}`,
        getSize: 10,
        getColor: [235, 240, 250, 225],
        background: true,
        getBackgroundColor: [8, 11, 18, 200],
        backgroundPadding: [3, 1],
        fontFamily: "ui-monospace, monospace",
        getTextAnchor: "middle",
        getAlignmentBaseline: "center",
      }),
    );
  }

  if (ranges.length) {
    // A cell at this order maps to [i * 4^(ORDER-o), (i+1) * 4^(ORDER-o)) at full order.
    // The query's ranges are usually much NARROWER than a drawn cell (they are decomposed at
    // the view's own depth, which is deeper than the legible drawing order), so consecutive
    // hits rarely chain. Emit one segment per hit cell instead of trying to build long runs -
    // the highlight then marks "the curve passes through here", which is the honest claim at
    // this drawing resolution.
    const span = 1n << BigInt(2 * (ORDER - o));
    const segs = [];
    for (let i = 0; i < indices.length - 1; i++) {
      const lo = BigInt(indices[i]) * span;
      if (!ranges.some(([a, b]) => lo < b && lo + span > a)) continue;
      segs.push({ path: [path[i], path[i + 1]] });
      const [lon, lat] = path[i];
      if (lon < w || lon > e || lat < s_ || lat > n) outside++;
    }
    if (pad > 0)
      out.push(
        new PathLayer({
          id: "hilbert-view",
          data: [
            {
              path: [
                [w, s_],
                [e, s_],
                [e, n],
                [w, n],
                [w, s_],
              ],
            },
          ],
          getPath: (d) => d.path,
          getColor: [120, 220, 255, 180],
          widthUnits: "pixels",
          getWidth: 1.5,
          widthMinPixels: 1.5,
        }),
      );
    if (segs.length)
      out.push(
        new PathLayer({
          id: "hilbert-selected",
          data: segs,
          getPath: (d) => d.path,
          getColor: [255, 210, 80, 230],
          widthUnits: "pixels",
          getWidth: 2.5,
          widthMinPixels: 2,
          jointRounded: true,
          capRounded: true,
        }),
      );
    hits = segs.length;
  }
  return { layers: out, order: o, cells, hits, outside, runs: runs.length, groups: new Set(runs.map((r) => r.id)).size };
}
