/**
 * `view-plan.ts`: the seam between `query.ts`'s `planView` (already ported/tested
 * against the real `layout_A.gpqm` fixture in query.test.ts) and `geoarrow.ts`'s Arrow
 * adapter. Builds a synthetic `ViewPlan` shaped exactly like a real one -- `picked`
 * entries naming levels and row-group indices, as `planView` produces -- so this test
 * targets `loadViewPlan`/`runsForGroups` themselves without re-testing `planView`'s
 * Hilbert-range logic (query.test.ts's job).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import type { ManifestFieldArray, ManifestLayer } from "../src/manifest.js";
import type { ViewPlan } from "../src/query.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import { loadViewPlan, runsForGroups } from "../src/view-plan.js";

function numberField(values: number[]): ManifestFieldArray {
  return { representation: "number", values: Float64Array.from(values) };
}

test("runsForGroups: coalesces adjacent row groups, keeps a gap as a separate run", () => {
  const rowStart = Float64Array.from([0, 100, 250]);
  const rowCount = Float64Array.from([100, 50, 80]);
  const runs = runsForGroups(rowStart, rowCount, [0, 1, 2]);

  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0], { start: 0, end: 150, rowGroupIndices: [0, 1] });
  assert.deepEqual(runs[1], { start: 250, end: 330, rowGroupIndices: [2] });
});

test("runsForGroups: a single, non-contiguous selection produces one run per group", () => {
  const rowStart = Float64Array.from([0, 500]);
  const rowCount = Float64Array.from([50, 50]);
  const runs = runsForGroups(rowStart, rowCount, [0, 1]);
  assert.equal(runs.length, 2);
});

test("loadViewPlan: a ViewPlan feeds through to one correctly-filtered RecordBatch per level", async () => {
  // Layer 0: two contiguous row groups (rows [0,100) and [100,150)), row-grouped as
  // planView would leave them -- runsForGroups must coalesce them into a single fetch.
  const layer0: ManifestLayer = {
    rowGroupCount: 2,
    hilbertStart: BigInt64Array.from([0n, 10n, 20n]),
    fields: new Map([
      ["row_start", numberField([0, 100])],
      ["row_count", numberField([100, 50])],
    ]),
  };
  const manifest = {
    magic: "GPQM3" as const,
    header: { fields: ["row_start", "row_count"] },
    layers: [layer0],
  };

  const plan: ViewPlan = {
    level: 0,
    picked: [{ level: 0, groups: [0, 1] }],
    ranges: [],
    plannedRows: 150,
    estimatedRows: 150,
  };

  const fetchedRuns: { level: number; start: number; end: number }[] = [];
  const fetchRowGroup = async (run: { level: number; start: number; end: number }): Promise<FeatureBatch> => {
    fetchedRuns.push(run);
    // Simulate the fetched rows carrying a stray row at a DIFFERENT lod_level (as real
    // rows do carry a per-row lod_level column) that loadViewPlan must filter out.
    return {
      lodLevel: Uint8Array.from([0, 0, 1]),
      x: Float64Array.from([1, 2, 99]),
      y: Float64Array.from([1, 2, 99]),
      offsets: [],
    };
  };

  const batches = await loadViewPlan(manifest, plan, 0, fetchRowGroup);

  assert.equal(fetchedRuns.length, 1, "the two contiguous row groups were fetched as one run");
  assert.deepEqual(fetchedRuns[0], { level: 0, start: 0, end: 150 });

  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.level, 0);
  assert.equal(batches[0]!.batch.numRows, 2, "the stray level-1 row was filtered out by lod_level");
});

test("loadViewPlan: a level with no picked groups produces no batch", async () => {
  const layer0: ManifestLayer = {
    rowGroupCount: 1,
    hilbertStart: BigInt64Array.from([0n, 10n]),
    fields: new Map([
      ["row_start", numberField([0])],
      ["row_count", numberField([10])],
    ]),
  };
  const manifest = {
    magic: "GPQM3" as const,
    header: { fields: ["row_start", "row_count"] },
    layers: [layer0],
  };
  const plan: ViewPlan = {
    level: 0,
    picked: [{ level: 0, groups: [] }],
    ranges: [],
    plannedRows: 0,
    estimatedRows: 0,
  };
  const batches = await loadViewPlan(manifest, plan, 0, () => {
    throw new Error("should not be called for an empty group list");
  });
  assert.equal(batches.length, 0);
});
