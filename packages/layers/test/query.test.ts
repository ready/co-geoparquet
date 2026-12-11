/**
 * `planView` / `rowGroupsForRanges` / `coveredFraction` against a full-size manifest:
 * `viewer/data/statewide.gpqm`, 5 layers and 201 row groups over a statewide extent, built
 * by `test/support/gen_statewide.py`. The viewports below sit inside that extent, from the
 * whole state down to a city block, so each one selects a materially different subset.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { gridLevelLimit } from "../src/line-grid.js";
import { decodeManifest, planView, coveredFraction, rowGroupsForRanges, hilbertRanges, SCALE } from "../src/index.js";

const STATEWIDE = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.."),
  "viewer/data/statewide.gpqm");
const bytes = gunzipSync(readFileSync(STATEWIDE));
const manifest = decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));

const VIEWS: Record<string, readonly [number, number, number, number]> = {
  statewide: [-124.4, 32.5, -114.1, 42.0],
  la_z10: [-118.49, 34.0, -117.99, 34.175],
  la_deep: [-118.2412, 34.0494, -118.2388, 34.0506],
};

test("planView: produces a valid, budget-respecting plan for real viewports", () => {
  for (const [name, bbox] of Object.entries(VIEWS)) {
    const plan = planView(manifest, bbox, 500_000);
    assert.ok(plan.level >= 0, `${name}: expected a selected level`);
    assert.ok(plan.level < manifest.layers.length, `${name}: level out of range`);
    assert.ok(plan.plannedRows >= 0, `${name}: plannedRows should be non-negative`);
    assert.ok(plan.estimatedRows >= 0, `${name}: estimatedRows should be non-negative`);
    assert.equal(plan.picked.length, plan.level + 1, `${name}: picked should cover levels 0..level`);
    for (let i = 0; i < plan.picked.length; i++) {
      assert.equal(plan.picked[i]!.level, i, `${name}: picked[${i}].level`);
    }
  }
});

test("planView: a deeper zoom does not fetch more rows than a shallower one from the same manifest", () => {
  const wide = planView(manifest, VIEWS["statewide"]!, 500_000);
  const deep = planView(manifest, VIEWS["la_deep"]!, 500_000);
  assert.ok(deep.plannedRows <= wide.plannedRows, "a tiny viewport should not plan more rows than a statewide one");
});

test("coveredFraction: always returns a value in [0, 1]", () => {
  const layer = manifest.layers[0]!;
  const ranges = hilbertRanges(0, 0, SCALE >> 3, SCALE >> 3, { maxRanges: 8 });
  for (let i = 0; i < layer.rowGroupCount; i++) {
    const f = coveredFraction(layer, i, ranges);
    assert.ok(f >= 0 && f <= 1, `coveredFraction out of [0,1] at row group ${i}: ${f}`);
  }
});

test("rowGroupsForRanges: returned indices are in range and ascending", () => {
  const layer = manifest.layers[0]!;
  const ranges = hilbertRanges(0, 0, SCALE, SCALE, { maxRanges: 8 });
  const idx = rowGroupsForRanges(layer, ranges);
  for (let i = 0; i < idx.length; i++) {
    assert.ok(idx[i]! >= 0 && idx[i]! < layer.rowGroupCount);
    if (i > 0) assert.ok(idx[i]! > idx[i - 1]!, "indices should be strictly ascending");
  }
});

test("adaptive lines respect the overview at full extent and unlock detail on zoom", () => {
  const bbox = VIEWS.statewide!;
  const counts = manifest.layers.map((_, i) => 100 * (i + 1));
  const line = { ...manifest, header: { ...manifest.header, bbox,
    line_lod: { overview_level: 1, cumulative_vertices: counts } } };
  assert.equal(planView(line, bbox, Infinity).level, 1);
  assert.equal(planView(line, VIEWS.la_deep!, Infinity).level, manifest.layers.length - 1);
  assert.equal(planView(line, bbox, 1).level, 0);
  const invalid = { ...line, header: { ...line.header,
    line_lod: { overview_level: 1, cumulative_vertices: [100] } } };
  assert.deepEqual(planView(invalid, bbox, Infinity), planView(manifest, bbox, Infinity));
});

test("line grid budgets fractional edge cells independently of equally sized sparse views", () => {
  const counts = [100, 100, 120].map((n) => [n, ...new Array<number>(255).fill(0)]);
  const policy = { overview_level: 0, cumulative_vertices: [100, 200, 320],
                   vertex_grid: { size: 16, counts } };
  assert.equal(gridLevelLimit(policy, 0, 0, 1 / 16, 1 / 16), 0);
  assert.equal(gridLevelLimit(policy, 0.5 / 16, 0, 1 / 16, 1 / 16), 1);
  assert.equal(gridLevelLimit(policy, 0.5 / 16, 0.5 / 16, 1 / 16, 1 / 16), 2);
  assert.equal(gridLevelLimit(policy, 0.5, 0.5, 0.5 + 1 / 16, 0.5 + 1 / 16), 2);
  assert.equal(gridLevelLimit(policy, -1, -1, 2, 2), 0);
});

test("a malformed local grid preserves the existing area-based line policy", () => {
  const bbox = VIEWS.statewide!;
  const cumulative_vertices = manifest.layers.map((_, i) => 100 * (i + 1));
  const policy = { overview_level: 1, cumulative_vertices };
  const old = { ...manifest, header: { ...manifest.header, bbox, line_lod: policy } };
  const invalid = { ...old, header: { ...old.header, line_lod: {
    ...policy, vertex_grid: { size: 16, counts: cumulative_vertices.map(() => new Array<number>(256).fill(0)) },
  } } };
  assert.deepEqual(planView(invalid, bbox, Infinity), planView(old, bbox, Infinity));
});
