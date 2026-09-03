/**
 * `view-plan.ts`: the seam between `query.ts`'s `planView` (already ported/tested
 * against the real `layout_A.gpqm` fixture in query.test.ts) and `geoarrow.ts`'s Arrow
 * adapter. Builds a synthetic `ViewPlan` shaped exactly like a real one -- `picked`
 * entries naming levels and row-group indices, as `planView` produces -- so this test
 * targets `loadViewPlan` itself without re-testing `planView`'s Hilbert-range logic
 * (query.test.ts's job).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import type { ManifestFieldArray, ManifestLayer } from "../src/manifest.js";
import type { ViewPlan } from "../src/query.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import { loadViewPlan } from "../src/view-plan.js";

function numberField(values: number[]): ManifestFieldArray {
  return { representation: "number", values: Float64Array.from(values) };
}

test("loadViewPlan: a ViewPlan feeds through to one correctly-filtered RecordBatch per level", async () => {
  // Layer 0: two contiguous row groups (rows [0,100) and [100,150)), row-grouped as
  // planView would leave them -- adjacency must NOT merge them into one fetch: one call
  // per row group is what makes the caller's decode cache hit across viewport changes.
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

  const fetched: { level: number; start: number; end: number }[] = [];
  const fetchRowGroup = async (run: { level: number; start: number; end: number }): Promise<FeatureBatch> => {
    fetched.push({ level: run.level, start: run.start, end: run.end });
    // Simulate the fetched rows carrying a stray row at a DIFFERENT level -- what a read of
    // an artifact that does carry the `lod_level` column can produce -- which loadViewPlan
    // must filter out. (A read that took the level from the layer instead cannot: every
    // row of the batch is at that level by construction, and `selectLevel` is an identity.)
    return {
      lodLevel: Uint8Array.from([0, 0, 1]),
      x: Float64Array.from([1, 2, 99]),
      y: Float64Array.from([1, 2, 99]),
      offsets: [],
    };
  };

  const batches = await loadViewPlan(manifest, plan, 0, fetchRowGroup);

  assert.equal(fetched.length, 2, "one fetch per row group, adjacency notwithstanding");
  assert.deepEqual(fetched, [
    { level: 0, start: 0, end: 100 },
    { level: 0, start: 100, end: 150 },
  ]);

  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.level, 0);
  assert.equal(batches[0]!.batch.numRows, 4, "the stray level-1 row of each group was filtered out by lod_level");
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

/** A layer of `n` ADJACENT row groups of `rows` rows each -- the shape a statewide plan
 *  actually has (`planView` selects a contiguous span of the level's groups). */
function adjacentLayer(n: number, rows: number): ManifestLayer {
  const starts = Array.from({ length: n }, (_, i) => i * rows);
  return {
    rowGroupCount: n,
    hilbertStart: BigInt64Array.from(Array.from({ length: n + 1 }, (_, i) => BigInt(i * 1000))),
    fields: new Map([
      ["row_start", numberField(starts)],
      ["row_count", numberField(starts.map(() => rows))],
    ]),
  };
}

function planOfGroups(n: number, rows: number): ViewPlan {
  return {
    level: 0,
    picked: [{ level: 0, groups: Array.from({ length: n }, (_, i) => i) }],
    ranges: [],
    plannedRows: n * rows,
    estimatedRows: n * rows,
  };
}

test("loadViewPlan: N adjacent selected groups mean exactly N fetches, one per group", async () => {
  const manifest = {
    magic: "GPQM3" as const,
    header: { fields: ["row_start", "row_count"] },
    layers: [adjacentLayer(6, 10)],
  };
  const fetched: { start: number; end: number }[] = [];
  await loadViewPlan(manifest, planOfGroups(6, 10), 0, async ({ start, end }) => {
    fetched.push({ start, end });
    return { lodLevel: new Uint8Array(1), x: new Float64Array(1), y: new Float64Array(1), offsets: [] };
  });

  // The bounds are per row group, so the caller can memoise on them: the same group keeps
  // the same `level:start:end` key however the viewport moves around it.
  assert.deepEqual(fetched, [
    { start: 0, end: 10 }, { start: 10, end: 20 }, { start: 20, end: 30 },
    { start: 30, end: 40 }, { start: 40, end: 50 }, { start: 50, end: 60 },
  ]);
});

test("loadViewPlan: fetches run concurrently, and concatenate in group order regardless", async () => {
  const manifest = {
    magic: "GPQM3" as const,
    header: { fields: ["row_start", "row_count"] },
    layers: [adjacentLayer(4, 1)],
  };

  let inFlight = 0;
  let peak = 0;
  const resolvers: (() => void)[] = [];
  const fetchRowGroup = async ({ start }: { start: number }): Promise<FeatureBatch> => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    // Resolve in REVERSE group order: the last group's fetch finishes first, so a
    // concatenation that followed completion order would come out backwards.
    await new Promise<void>((resolve) => { resolvers[start] = resolve; });
    inFlight--;
    return {
      lodLevel: new Uint8Array(1),
      x: Float64Array.from([start]),
      y: Float64Array.from([start]),
      offsets: [],
    };
  };

  const loaded = loadViewPlan(manifest, planOfGroups(4, 1), 0, fetchRowGroup);
  // All four are in flight before any resolves -- a sequential loop would have called one.
  await new Promise((r) => setImmediate(r));
  assert.equal(peak, 4, `expected all 4 fetches concurrently, peak was ${peak}`);
  for (let i = resolvers.length - 1; i >= 0; i--) resolvers[i]!();

  const batches = await loaded;
  assert.equal(batches.length, 1);
  // Depth 0's geometry column is `struct<x,y>` (see `geoarrow.ts#buildPointGeometry`), and
  // each group's fetch returned its own start row as x -- so x IS the group order.
  const geometry = batches[0]!.batch.getChildAt(1) as unknown as
    { getChild(name: string): { toArray(): ArrayLike<number> } };
  assert.deepEqual(
    Array.from(geometry.getChild("x").toArray()),
    [0, 1, 2, 3],
    "concatenated in plan.picked group order, not in completion order",
  );
});
