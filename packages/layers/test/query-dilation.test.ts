/**
 * `planView` must dilate the viewport by a layer's `max_extent` before deriving Hilbert
 * ranges (docs/FORMAT.md "Types"): a `kind: "geometry"` manifest indexes each feature by
 * its CENTROID, so a line or polygon whose centroid sits just outside the viewport can
 * still cross into it, by at most that row group's `max_extent`. Without the dilation
 * those row groups are never fetched and features pop in at the screen edge.
 *
 * Rather than a real artifact, this builds a synthetic 1-layer manifest whose single row
 * group occupies exactly one quadtree cell's Hilbert range (obtained from `hilbertRanges`
 * itself at a fixed depth, so the index arithmetic here is the library's, not a
 * hand-computed duplicate of it), placed just outside the viewport box in grid space —
 * near enough to be reached by `max_extent`, far enough that the undilated ranges miss it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { planView, hilbertRanges, lonlatToXY, DEFAULT_MAX_DILATION } from "../src/index.js";
import type { Manifest, ManifestFieldArray, ManifestLayer } from "../src/index.js";

/** Quadtree depth every range in this test is decomposed at: cells of 2^(31-17) = 16384
 *  grid units, small against the viewport below (~600k units) and large enough that the
 *  whole box needs only a few dozen ranges, so `maxRanges` never merges gaps. */
const DEPTH = 17;
const CELL = 2 ** (31 - DEPTH);
const OPTS = { maxDepth: DEPTH, maxRanges: 256 } as const;

const BBOX = [-118.3, 34.0, -118.2, 34.1] as const;

function numberField(values: number[]): ManifestFieldArray {
  return { representation: "number", values: Float64Array.from(values) };
}

/** Exact Hilbert range of the depth-`DEPTH` cell containing grid point (x, y). */
function cellRangeAt(x: number, y: number): readonly [bigint, bigint] {
  const ranges = hilbertRanges(x, y, x, y, OPTS);
  assert.equal(ranges.length, 1, "a single grid point should decompose to exactly one cell");
  return ranges[0]!;
}

/** A 1-layer geometry manifest whose only row group spans `[start, end)` on the curve. */
function manifestWithRowGroup(
  span: readonly [bigint, bigint],
  maxExtent: number,
): Manifest {
  const layer: ManifestLayer = {
    rowGroupCount: 1,
    hilbertStart: BigInt64Array.from([span[0], span[1]]),
    fields: new Map([
      ["row_count", numberField([100])],
      ["max_extent", numberField([maxExtent])],
    ]),
  };
  return {
    magic: "GPQM3",
    header: { kind: "geometry", fields: ["row_count", "max_extent"] },
    layers: [layer],
  };
}

// The viewport in grid space, and a row group placed just past its eastern edge: two
// cells past, so the cell is disjoint from the box (no undilated range can touch it) but
// within four cells of it (a `max_extent` of 4 * CELL reaches it).
const [west, south, east, north] = BBOX;
const [gx0, gy1] = lonlatToXY(west, south);
const [gx1, gy0] = lonlatToXY(east, north);
const boxXmax = Math.max(gx0, gx1);
const boxYmid = Math.round((Math.min(gy0, gy1) + Math.max(gy0, gy1)) / 2);
const outsideX = (Math.floor(boxXmax / CELL) + 2) * CELL + 5;
const OUTSIDE_SPAN = cellRangeAt(outsideX, boxYmid);
const REACHING_EXTENT = 4 * CELL;

test("planView: a max_extent layer selects a row group whose centroids are outside the viewport", () => {
  const plan = planView(manifestWithRowGroup(OUTSIDE_SPAN, REACHING_EXTENT), BBOX, 500_000, OPTS);
  assert.deepEqual(plan.picked, [{ level: 0, groups: [0] }]);
  assert.equal(plan.plannedRows, 100);
});

test("planView: the same row group is not selected when max_extent is 0", () => {
  const plan = planView(manifestWithRowGroup(OUTSIDE_SPAN, 0), BBOX, 500_000, OPTS);
  assert.deepEqual(plan.picked, [{ level: 0, groups: [] }]);
  assert.equal(plan.plannedRows, 0);
});

test("planView: ViewPlan.ranges stays the UNDILATED viewport decomposition", () => {
  // The Hilbert overlay (viewer/hilbert-overlay.js) draws `ranges` as the viewport's own
  // footprint on the curve, so dilation must not leak into it.
  const undilated = hilbertRanges(
    Math.min(gx0, gx1),
    Math.min(gy0, gy1),
    Math.max(gx0, gx1),
    Math.max(gy0, gy1),
    OPTS,
  );
  const plan = planView(manifestWithRowGroup(OUTSIDE_SPAN, REACHING_EXTENT), BBOX, 500_000, OPTS);
  assert.deepEqual(plan.ranges, undilated);
});

test("planView: a row group reached only by dilation is fetched but charged no on-screen rows", () => {
  // The budget is "rows expected ON SCREEN" (docs/FORMAT.md). A row group the undilated
  // ranges miss entirely contributes at most the few features that reach in from outside,
  // so it is planned (plannedRows) without being charged (estimatedRows). Charging it the
  // dilated coverage instead was what kept line artifacts on L0 at every zoom: at street
  // zoom the dilation dwarfs the viewport and the charge dwarfs the budget.
  const plan = planView(manifestWithRowGroup(OUTSIDE_SPAN, REACHING_EXTENT), BBOX, 500_000, OPTS);
  assert.equal(plan.plannedRows, 100);
  assert.equal(plan.estimatedRows, 0);
});

/** A 1-layer manifest with TWO row groups on consecutive curve spans: `OUTSIDE_SPAN` and
 *  the cell that follows it, each with its own `max_extent`. */
function manifestWithTwoRowGroups(extentA: number, extentB: number): Manifest {
  const [a0, a1] = OUTSIDE_SPAN;
  const b1 = a1 + (a1 - a0);
  const layer: ManifestLayer = {
    rowGroupCount: 2,
    hilbertStart: BigInt64Array.from([a0, a1, b1]),
    fields: new Map([
      ["row_count", numberField([100, 100])],
      ["max_extent", numberField([extentA, extentB])],
    ]),
  };
  return {
    magic: "GPQM3",
    header: { kind: "geometry", fields: ["row_count", "max_extent"] },
    layers: [layer],
  };
}

test("planView: each row group is dilated by its OWN max_extent, not the layer's maximum", () => {
  // Row group 0 sits two cells outside the viewport with max_extent 0: none of its
  // features can reach the screen. Row group 1 carries an extent that would reach it.
  // Dilating the whole layer by the maximum would select row group 0 on the strength of a
  // neighbour's long features -- the over-fetch that made a single 200 km LineString in
  // California's finest level drag 425 row groups into every street-zoom plan.
  const plan = planView(manifestWithTwoRowGroups(0, REACHING_EXTENT), BBOX, 500_000, OPTS);
  const groups = plan.picked[0]?.groups ?? [];
  assert.ok(!groups.includes(0), `row group 0 must not be selected, got ${JSON.stringify(groups)}`);
});

test("planView: a row group's own max_extent still reaches it when a neighbour's is 0", () => {
  const plan = planView(manifestWithTwoRowGroups(REACHING_EXTENT, 0), BBOX, 500_000, OPTS);
  const groups = plan.picked[0]?.groups ?? [];
  assert.ok(groups.includes(0), `row group 0 must be selected, got ${JSON.stringify(groups)}`);
});

test("planView: a row group whose max_extent exceeds maxDilation is fetched outright, not dilated", () => {
  // Row group 0 is far outside the viewport (no dilation this test allows reaches it) and
  // claims an extent wider than the cap: its features could be anywhere, so it is taken
  // unconditionally. Row group 1 has the same span with a modest extent and is not.
  const HUGE = DEFAULT_MAX_DILATION * 4;
  const plan = planView(manifestWithTwoRowGroups(HUGE, 0), BBOX, 500_000, OPTS);
  assert.deepEqual(plan.picked[0]?.groups, [0]);
  // The cap is the caller's: lowered under REACHING_EXTENT, a row group that would normally
  // be reached by dilation is taken outright instead, and its extent-0 neighbour still is not.
  const strict = planView(manifestWithTwoRowGroups(0, REACHING_EXTENT), BBOX, 500_000, { ...OPTS, maxDilation: CELL });
  assert.deepEqual(strict.picked[0]?.groups, [1]);
});

test("planView: a layer with no max_extent field is planned undilated (points)", () => {
  const layer: ManifestLayer = {
    rowGroupCount: 1,
    hilbertStart: BigInt64Array.from([OUTSIDE_SPAN[0], OUTSIDE_SPAN[1]]),
    fields: new Map([["row_count", numberField([100])]]),
  };
  const manifest: Manifest = {
    magic: "GPQM3",
    header: { fields: ["row_count"] },
    layers: [layer],
  };
  const plan = planView(manifest, BBOX, 500_000, OPTS);
  assert.deepEqual(plan.picked, [{ level: 0, groups: [] }]);
});
