/**
 * Plan viewports against a co-geoparquet manifest and trace bbox -> HTTP Range requests.
 *
 * Uses the shipped planner from @ready.net/co-geoparquet-layers (planView's own primitives), not a
 * reimplementation, so what this prints is what the viewer does.
 *
 *   node examples/ten-points/plan_demo.mjs /tmp/co-geoparquet-ten-points/out.gpqm
 *
 * Requires packages/layers built (`npm run build`) and @ready.net/co-geoparquet-layers resolvable.
 */
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

import { decodeManifest, geometrySpan, hilbertRanges, depthForBox, rowGroupsForRanges,
         coveredFraction, requireField, lonlatToXY } from "@ready.net/co-geoparquet-layers";

const BUDGET = Number(process.env.BUDGET ?? 100);

const raw = gunzipSync(await readFile(process.argv[2]));
const m = decodeManifest(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));

/** Viewport bbox -> the quantised grid box the Hilbert curve is defined on. */
function toGrid([w, s, e, n]) {
  const [x0, y1] = lonlatToXY(w, s);
  const [x1, y0] = lonlatToXY(e, n);
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}

/** Walk levels from 0, charging covered rows, stopping at the budget. */
function plan(bbox, budget) {
  const [gx0, gy0, gx1, gy1] = toGrid(bbox);
  const ranges = hilbertRanges(gx0, gy0, gx1, gy1, { maxRanges: 32 });
  const picked = [];
  let cum = 0, level = -1;
  for (let L = 0; L < m.layers.length; L++) {
    const layer = m.layers[L];
    const groups = rowGroupsForRanges(layer, ranges);
    const rowCount = requireField(layer, "row_count", "number");
    let est = 0;
    for (const i of groups) est += rowCount[i] * coveredFraction(layer, i, ranges);
    if (cum + est > budget && L > 0) return { picked, level, ranges, cum, stoppedAt: L };
    cum += est;
    level = L;
    picked.push({ level: L, groups, est });
  }
  return { picked, level, ranges, cum, stoppedAt: null };
}

/**
 * Byte ranges for a plan, via the shipped `geometrySpan` — one range per selected row
 * group, regardless of which manifest layout the artifact uses.
 *
 * That is the whole point of the helper. Layout 0.2 records the geometry column group as a
 * single `byte_offset_geom`/`byte_length_geom` pair; 0.1 recorded a GeoArrow artifact's `x`
 * and `y` leaves separately — but wrote them adjacently, so a reader always fetched their
 * union as one request anyway. Reading the fields by name here would mean this demo, like
 * every reader, carrying two code paths for one fetch.
 *
 * Ranges from different row groups are still merged where they happen to be contiguous,
 * which is what the buffer layer's `planSpans`/`planSpansFromRanges` do with `runBytes`.
 */
function byteRanges(picked) {
  const spans = [];
  for (const { level, groups } of picked) {
    const layer = m.layers[level];
    for (const i of groups) {
      const [start, end] = geometrySpan(layer, i);
      spans.push({ start, end, label: `L${level}rg${i}` });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) {           // contiguous or overlapping
      last.end = Math.max(last.end, s.end);
      last.labels.push(s.label);
    } else {
      merged.push({ start: s.start, end: s.end, labels: [s.label] });
    }
  }
  return merged;
}

function trace(label, bbox) {
  const [w, s, e, n] = bbox;
  const [gx0, gy0, gx1, gy1] = toGrid(bbox);
  const depth = depthForBox(gx0, gy0, gx1, gy1);
  const p = plan(bbox, BUDGET);

  console.log(`\n${"=".repeat(72)}\n${label}\n${"=".repeat(72)}`);
  console.log(`STEP 1  viewport bbox (lon/lat)`);
  console.log(`        west=${w}  south=${s}  east=${e}  north=${n}`);
  console.log(`\nSTEP 2  quantise to the order-31 grid  (lonlatToXY)`);
  console.log(`        x: ${gx0} .. ${gx1}`);
  console.log(`        y: ${gy0} .. ${gy1}`);
  console.log(`\nSTEP 3  pick a quadtree depth from the box size  (depthForBox) -> ${depth}`);
  console.log(`\nSTEP 4  decompose the box into hilbert ranges  (hilbertRanges) -> ${p.ranges.length}`);
  for (const [rs, re] of p.ranges.slice(0, 4)) console.log(`        ${rs} .. ${re}`);
  if (p.ranges.length > 4) console.log(`        ... ${p.ranges.length - 4} more`);

  console.log(`\nSTEP 5  per level, binary-search hilbert_start for intersecting row groups`);
  for (const { level, groups, est } of p.picked) {
    const layer = m.layers[level];
    const rowCount = requireField(layer, "row_count", "number");
    const parts = groups.map((i) =>
      `rg${i}(rows=${rowCount[i]}, covered=${coveredFraction(layer, i, p.ranges).toExponential(2)})`);
    console.log(`        level ${level}: ${parts.join(" ") || "(none)"}   est on-screen=${est.toFixed(3)}`);
  }
  if (p.stoppedAt !== null) {
    console.log(`        level ${p.stoppedAt}: would exceed budget ${BUDGET} -> STOP`);
  }
  console.log(`        => levels 0..${p.level}, running est ${p.cum.toFixed(3)} / ${BUDGET}`);

  console.log(`\nSTEP 6  row groups -> rows  (row_start / row_count)`);
  for (const { level, groups } of p.picked) {
    const layer = m.layers[level];
    const rs = requireField(layer, "row_start", "number");
    const rc = requireField(layer, "row_count", "number");
    for (const i of groups) {
      console.log(`        L${level}rg${i}: rows ${rs[i]} .. ${rs[i] + rc[i] - 1}`);
    }
  }

  const merged = byteRanges(p.picked);
  const total = merged.reduce((a, r) => a + (r.end - r.start), 0);
  console.log(`\nSTEP 7  rows -> byte ranges, contiguous chunks merged`);
  for (const r of merged) {
    console.log(`        Range: bytes=${r.start}-${r.end - 1}   (${String(r.end - r.start).padStart(5)} B)  ${r.labels.join(" ")}`);
  }
  console.log(`\n        ${merged.length} request(s), ${total} bytes of geometry`);
}

trace("LA close-up", [-118.246, 34.044, -118.234, 34.056]);
trace("SF close-up", [-122.424, 37.766, -122.414, 37.777]);
