/**
 * `streamViewPlan`: the arrival-ordered half of `view-plan.ts`.
 *
 * `loadViewPlan` answers "what does this whole view draw", and nothing can be drawn until
 * its last row group lands (a statewide buildings view is ~100 row groups / 20 MB). This
 * generator answers a different question -- "what has arrived SO FAR" -- so a caller can
 * put each row group on screen the moment it decodes. The properties that makes worth
 * having, and that this file pins down, are:
 *
 *   1. ARRIVAL order, not plan order (the whole point), across ALL levels of the plan at
 *      once -- L1's reads must not queue behind L0's.
 *   2. Exactly-once: every selected group of every level is yielded once, and each fetched
 *      `FeatureBatch` is filtered and built into an Arrow batch once -- a caller keys GPU
 *      uploads off those objects, so a duplicate is a re-upload.
 *   3. Abort stops the WORK, not just the result (same property `abort.test.ts` pins down
 *      for `loadViewPlan`, and for the same reason: a superseded plan that keeps fetching
 *      holds connections until the tab dies).
 *
 * Synthetic `ViewPlan`s shaped exactly like `planView`'s output, same as
 * `view-plan.test.ts` -- this targets the streaming machinery, not Hilbert-range logic.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import type { ManifestFieldArray, ManifestLayer } from "../src/manifest.js";
import type { ViewPlan } from "../src/query.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import { familyForRecordBatch } from "../src/layer-support.js";
import { buildRowGroupBatch, ForeignAbortError, isPlanAborted, loadViewPlan, streamViewPlan } from "../src/view-plan.js";
import type { RowGroupBatch, RowGroupFetcher } from "../src/view-plan.js";

function numberField(values: number[]): ManifestFieldArray {
  return { representation: "number", values: Float64Array.from(values) };
}

/** A level of `n` adjacent row groups of `rows` rows each, as `planView` selects them. */
function levelLayer(n: number, rows: number): ManifestLayer {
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

/** A manifest whose level `i` has `groupCounts[i]` row groups of 10 rows each. */
function manifestOf(groupCounts: readonly number[]) {
  return {
    magic: "GPQM3" as const,
    header: { fields: ["row_start", "row_count"] },
    layers: groupCounts.map((n) => levelLayer(n, 10)),
  };
}

/** A plan picking every row group of every level of `manifestOf(groupCounts)`. */
function planOf(groupCounts: readonly number[]): ViewPlan {
  const picked = groupCounts.map((n, level) => ({
    level,
    groups: Array.from({ length: n }, (_, i) => i),
  }));
  const rows = groupCounts.reduce((a, n) => a + n * 10, 0);
  return { level: groupCounts.length - 1, picked, ranges: [], plannedRows: rows, estimatedRows: rows };
}

/** A point `FeatureBatch` whose single row sits at `level`, so `selectLevel` keeps it. */
function pointBatch(level: number): FeatureBatch {
  return {
    lodLevel: Uint8Array.from([level]),
    x: Float64Array.from([level]),
    y: Float64Array.from([level]),
    offsets: [],
  };
}

/** Collect a whole stream into `L{level}:{group}` keys, in the order they were yielded. */
async function keysOf(stream: AsyncIterable<RowGroupBatch>): Promise<string[]> {
  const keys: string[] = [];
  for await (const item of stream) keys.push(`L${item.level}:${item.group}`);
  return keys;
}

test("streamViewPlan: yields in ARRIVAL order, not plan order", async () => {
  // Four groups whose fetches are resolved by the test, last-first: a stream that yielded
  // in plan order would have to buffer group 0 until it arrived, which is exactly the
  // "nothing on screen until the last row group" behaviour being replaced.
  const resolvers: ((batch: FeatureBatch) => void)[] = [];
  const fetchRowGroup: RowGroupFetcher = ({ start }) =>
    new Promise<FeatureBatch>((resolve) => { resolvers[start / 10] = resolve; });

  const stream = streamViewPlan(manifestOf([4]), planOf([4]), undefined, fetchRowGroup);
  const collected = keysOf(stream);
  // All four fetches must be in flight before any of them resolves.
  await new Promise((r) => setImmediate(r));
  assert.equal(resolvers.filter(Boolean).length, 4, "every group's fetch is dispatched up front");
  for (const i of [3, 1, 2, 0]) resolvers[i]!(pointBatch(0));

  assert.deepEqual(await collected, ["L0:3", "L0:1", "L0:2", "L0:0"]);
});

test("streamViewPlan: all levels are fetched concurrently -- L1 does not wait for L0", async () => {
  let inFlight = 0;
  let peak = 0;
  const resolvers: (() => void)[] = [];
  const fetchRowGroup: RowGroupFetcher = async ({ level }) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise<void>((resolve) => { resolvers.push(resolve); });
    inFlight--;
    return pointBatch(level);
  };

  const collected = keysOf(streamViewPlan(manifestOf([3, 2]), planOf([3, 2]), undefined, fetchRowGroup));
  await new Promise((r) => setImmediate(r));
  // 5, not 3: awaiting each level in turn (as `loadViewPlan` did) would have dispatched
  // only L0's three and left L1 waiting behind them.
  assert.equal(peak, 5, `expected all 5 fetches across both levels concurrently, peak was ${peak}`);
  for (const resolve of resolvers) resolve();
  assert.equal((await collected).length, 5);
});

test("streamViewPlan: every selected group of every level is yielded exactly once", async () => {
  const fetchRowGroup: RowGroupFetcher = async ({ level }) => pointBatch(level);
  const keys = await keysOf(streamViewPlan(manifestOf([3, 2, 1]), planOf([3, 2, 1]), undefined, fetchRowGroup));
  assert.deepEqual(
    [...keys].sort(),
    ["L0:0", "L0:1", "L0:2", "L1:0", "L1:1", "L2:0"],
    "one item per (level, group) selected by the plan",
  );
  assert.equal(new Set(keys).size, keys.length, "no key yielded twice");
});

test("streamViewPlan: a level with no picked groups contributes nothing and is not fetched", async () => {
  const plan: ViewPlan = {
    level: 1,
    picked: [{ level: 0, groups: [] }, { level: 1, groups: [0] }],
    ranges: [],
    plannedRows: 10,
    estimatedRows: 10,
  };
  const fetched: number[] = [];
  const keys = await keysOf(streamViewPlan(manifestOf([2, 1]), plan, undefined, async ({ level }) => {
    fetched.push(level);
    return pointBatch(level);
  }));
  assert.deepEqual(keys, ["L1:0"]);
  assert.deepEqual(fetched, [1]);
});

test("streamViewPlan: each item's batch holds that ONE group's rows, filtered to its level", async () => {
  // Every group's fetch returns three rows, only two of which sit at the level that asked
  // for them -- `selectLevel`'s job, per row group rather than per level now.
  const fetchRowGroup: RowGroupFetcher = async ({ level }) => ({
    lodLevel: Uint8Array.from([level, 9, level]),
    x: Float64Array.from([1, 99, 2]),
    y: Float64Array.from([1, 99, 2]),
    offsets: [],
  });
  const items: RowGroupBatch[] = [];
  for await (const item of streamViewPlan(manifestOf([2, 1]), planOf([2, 1]), undefined, fetchRowGroup)) {
    items.push(item);
  }
  assert.equal(items.length, 3);
  for (const item of items) {
    assert.equal(item.rows, 2, "the stray row at another lod_level was filtered out");
    assert.equal(item.batch.numRows, 2, "`rows` reports the built batch's own row count");
  }
});

test("streamViewPlan: depth is inferred per batch, from what the fetcher returned", async () => {
  // No `depth` argument: a LineString-shaped FeatureBatch (one offsets level) must come
  // back tagged `geoarrow.linestring`, the same inference `loadViewPlan` does per level.
  const fetchRowGroup: RowGroupFetcher = async () => ({
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1]),
    y: Float64Array.from([0, 1]),
    offsets: [Int32Array.from([0, 2])],
  });
  for await (const item of streamViewPlan(manifestOf([2]), planOf([2]), undefined, fetchRowGroup)) {
    assert.equal(familyForRecordBatch(item.batch), "LineString");
  }
});

test("streamViewPlan: each fetched FeatureBatch is filtered and built exactly once", async () => {
  // A caller keys its GPU uploads off the yielded `batch` object, so building one twice
  // from the same fetched batch is a duplicate upload, not just wasted CPU. Counted at the
  // source: `selectLevel` reads a depth-0 batch's `offsets` exactly once (it returns as
  // soon as it sees the empty chain), so one read == one pass through the pipeline.
  const reads: number[] = [0, 0, 0];
  const fetchRowGroup: RowGroupFetcher = async ({ start }) => {
    const group = start / 10;
    const batch = { lodLevel: Uint8Array.from([0]), x: Float64Array.from([0]), y: Float64Array.from([0]) };
    Object.defineProperty(batch, "offsets", {
      get() {
        reads[group] = (reads[group] ?? 0) + 1;
        return [];
      },
    });
    return batch as unknown as FeatureBatch;
  };
  const keys = await keysOf(streamViewPlan(manifestOf([3]), planOf([3]), undefined, fetchRowGroup));
  assert.equal(keys.length, 3);
  assert.deepEqual(reads, [1, 1, 1]);
});

test("streamViewPlan: aborting mid-stream stops fetching and ends the stream as an abort", async () => {
  const ac = new AbortController();
  let calls = 0;
  const fetchRowGroup: RowGroupFetcher = async () => {
    // Abort while the 3rd read is in flight, exactly as `abort.test.ts` does.
    if (calls++ === 2) ac.abort();
    return pointBatch(0);
  };

  await assert.rejects(
    () => keysOf(streamViewPlan(manifestOf([40]), planOf([40]), undefined, fetchRowGroup, ac.signal)),
    (e: unknown) => isPlanAborted(e),
  );
  // The point is the work stopping, not the result being dropped.
  assert.ok(calls <= 4, `expected to stop promptly, got ${calls} fetches`);
});

test("streamViewPlan: an already-aborted signal fetches nothing at all", async () => {
  const ac = new AbortController();
  ac.abort();
  let calls = 0;
  await assert.rejects(
    () => keysOf(streamViewPlan(manifestOf([10]), planOf([10]), undefined, async () => {
      calls++;
      return pointBatch(0);
    }, ac.signal)),
    (e: unknown) => isPlanAborted(e),
  );
  assert.equal(calls, 0);
});

test("streamViewPlan: a read that rejects after abort surfaces as an abort, not a failure", async () => {
  // A torn-off range read can reject with anything the reader felt like throwing (see
  // `loadViewPlan`'s own catch block); a superseded plan must still be droppable silently.
  const ac = new AbortController();
  const fetchRowGroup: RowGroupFetcher = async () => {
    ac.abort();
    throw new Error("range read torn off mid-flight");
  };
  await assert.rejects(
    () => keysOf(streamViewPlan(manifestOf([4]), planOf([4]), undefined, fetchRowGroup, ac.signal)),
    (e: unknown) => isPlanAborted(e),
  );
});

test("streamViewPlan: a genuine fetch failure propagates to the consumer", async () => {
  const fetchRowGroup: RowGroupFetcher = async () => {
    throw new Error("network down");
  };
  await assert.rejects(
    () => keysOf(streamViewPlan(manifestOf([4]), planOf([4]), undefined, fetchRowGroup)),
    /network down/,
  );
});

test("streamViewPlan: the signal is forwarded to the fetcher so in-flight reads are cancellable", async () => {
  const ac = new AbortController();
  const seen: (AbortSignal | undefined)[] = [];
  await keysOf(streamViewPlan(manifestOf([3]), planOf([3]), undefined, async ({ signal }) => {
    seen.push(signal);
    return pointBatch(0);
  }, ac.signal));
  assert.equal(seen.length, 3);
  for (const s of seen) assert.equal(s, ac.signal);
});

test("loadViewPlan: still concatenates per level in GROUP order, over the same streaming core", async () => {
  // The regression this guards: `loadViewPlan` is now implemented on top of the
  // arrival-ordered stream, so its own per-level ordering can no longer come from
  // `Promise.all`'s argument order -- it has to be re-imposed. Resolving last-group-first
  // across two levels would come out backwards if it were not.
  const resolvers: (() => void)[] = [];
  const fetchRowGroup: RowGroupFetcher = async ({ level, start }) => {
    await new Promise<void>((resolve) => { resolvers.push(resolve); });
    return {
      lodLevel: Uint8Array.from([level]),
      x: Float64Array.from([start / 10]),
      y: Float64Array.from([start / 10]),
      offsets: [],
    };
  };

  const loaded = loadViewPlan(manifestOf([3, 3]), planOf([3, 3]), undefined, fetchRowGroup);
  await new Promise((r) => setImmediate(r));
  for (let i = resolvers.length - 1; i >= 0; i--) resolvers[i]!();

  const batches = await loaded;
  assert.equal(batches.length, 2);
  const xs = (b: (typeof batches)[number]) => {
    const geometry = b.batch.getChildAt(1) as unknown as
      { getChild(name: string): { toArray(): ArrayLike<number> } };
    return Array.from(geometry.getChild("x").toArray());
  };
  assert.deepEqual(batches.map((b) => b.level), [0, 1]);
  assert.deepEqual(xs(batches[0]!), [0, 1, 2], "level 0 concatenated in group order");
  assert.deepEqual(xs(batches[1]!), [0, 1, 2], "level 1 concatenated in group order");
});

test("streamViewPlan: a read cancelled by something OTHER than this plan is a failure, not an abort", async () => {
  // The inverse of the test above, and the one that was wrong: the memo layers in
  // `buffer.ts` share an in-flight read between plans, so a live plan can be handed the
  // `AbortError` of a plan that has just been superseded. Dropping that silently -- which
  // is what `isPlanAborted` licenses -- left the view partly drawn, nothing in flight, and
  // nothing said. It has to reach the consumer as a failure it can SHOW.
  const ac = new AbortController();
  const fetchRowGroup: RowGroupFetcher = async () => {
    throw Object.assign(new Error("The user aborted a request."), { name: "AbortError" });
  };
  const e = await keysOf(
    streamViewPlan(manifestOf([4]), planOf([4]), undefined, fetchRowGroup, ac.signal))
    .then(() => null, (err: unknown) => err);
  assert.ok(e instanceof ForeignAbortError, `expected ForeignAbortError, got ${String(e)}`);
  assert.ok(!isPlanAborted(e), "a foreign abort must not be droppable as this plan's own");
  assert.match(e.message, /cancelled by something other than this view plan/);
  assert.equal((e.cause as Error).name, "AbortError", "the original abort is kept as `cause`");
  assert.ok(!ac.signal.aborted, "this plan's own signal was never aborted");
});

// ---- geometry thinning through the stream ---------------------------------------------
//
// The seam `COGeoParquetLayer` rebuilds through: `part` survives on every yielded item, so a
// camera move that changes the threshold is an Arrow rebuild rather than a refetch.

/** A one-feature polygon row group whose ring thins from 6 vertices to 4 at `qMin >= 40`. */
function thinnableBatch(level: number): FeatureBatch {
  return {
    lodLevel: Uint8Array.from([level]),
    x: Float64Array.from([0, 1, 4, 4, 1, 0]),
    y: Float64Array.from([0, 1, 1, 4, 4, 0]),
    offsets: [Int32Array.from([0, 1]), Int32Array.from([0, 6])],
    vertexErr: Uint8Array.from([255, 3, 90, 90, 3, 255]),
  };
}

test("streamViewPlan: with no qMin, every decoded vertex is drawn and `part` is the batch's own", async () => {
  const items: RowGroupBatch[] = [];
  for await (const item of streamViewPlan(
    manifestOf([1]), planOf([1]), undefined, async () => thinnableBatch(0))) {
    items.push(item);
  }
  assert.equal(items.length, 1);
  const only = items[0]!;
  assert.equal(only.verticesDecoded, 6);
  assert.equal(only.verticesDrawn, 6, "no threshold means no thinning");
  assert.equal(only.part.x.length, 6, "the UNSIMPLIFIED columns ride along");
});

test("streamViewPlan: a qMin thins each row group's batch and reports both counts", async () => {
  const items: RowGroupBatch[] = [];
  for await (const item of streamViewPlan(
    manifestOf([1]), planOf([1]), undefined, async () => thinnableBatch(0), undefined, { qMin: 40 })) {
    items.push(item);
  }
  const only = items[0]!;
  assert.equal(only.verticesDecoded, 6, "decoded is what came off the wire");
  assert.equal(only.verticesDrawn, 4, "drawn is what survived the threshold");
  assert.equal(only.rows, 1, "the feature survives -- its outer ring still has 4 vertices");
  assert.equal(only.part.x.length, 6, "`part` is untouched, so a coarser view can rebuild from it");
});

test("buildRowGroupBatch: rebuilding a held item at a new qMin needs no fetch at all", async () => {
  // The layer's zoom path in miniature: stream once, then re-derive from `part`.
  let fetches = 0;
  const items: RowGroupBatch[] = [];
  for await (const item of streamViewPlan(
    manifestOf([1]), planOf([1]), undefined, async () => { fetches += 1; return thinnableBatch(0); })) {
    items.push(item);
  }
  assert.equal(fetches, 1);
  const held = items[0]!;
  const coarser = buildRowGroupBatch(held.level, held.group, held.part, undefined, { qMin: 40 });
  assert.equal(fetches, 1, "no refetch");
  assert.equal(coarser.verticesDrawn, 4);
  assert.equal(coarser.batch.numRows, 1);
  // Rebuilding at the SAME threshold the item already had produces an equal batch -- and a
  // new object, which is why the layer only rebuilds when the threshold actually moved.
  const same = buildRowGroupBatch(held.level, held.group, held.part, undefined, { qMin: 0 });
  assert.equal(same.verticesDrawn, held.verticesDrawn);
  assert.notEqual(same.batch, held.batch);
});

test("loadViewPlan: a qMin thins the CONCATENATED level batch, once", async () => {
  const batches = await loadViewPlan(
    manifestOf([2]), planOf([2]), undefined, async () => thinnableBatch(0), undefined, { qMin: 40 });
  assert.equal(batches.length, 1);
  // Two row groups of one 6-vertex ring each, thinned to 4 apiece: thinning after the
  // concat must give the same answer as thinning each part would.
  const geometry = batches[0]!.batch.getChild("geometry")!;
  assert.equal(geometry.length, 2, "two features");
  assert.equal(batches[0]!.batch.numRows, 2);
});
