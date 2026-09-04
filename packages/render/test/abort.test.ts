/**
 * Cancellation in `loadViewPlan`.
 *
 * The property under test is not "the result is discarded" -- the caller's generation check
 * already did that -- but that the WORK STOPS. A plan is hundreds of row-group reads, and a
 * superseded plan that keeps fetching holds connections and buffers until the tab dies.
 * So every test here asserts on how many times the fetcher was CALLED.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { loadViewPlan, isPlanAborted, PlanAbortedError } from "../src/view-plan.js";
import type { RowGroupFetcher } from "../src/view-plan.js";
import type { Manifest, ManifestLayer } from "../src/manifest.js";
import type { ViewPlan } from "../src/query.js";

/** A manifest layer with `n` ADJACENT row groups of `rows` rows each -- the shape a real
 *  statewide plan has. Adjacency no longer merges anything (`loadViewPlan` fetches one row
 *  group per call), so this is still `n` fetches to cancel. */
function layer(n: number, rows = 10): ManifestLayer {
  const rowStart = new Float64Array(n);
  const rowCount = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    rowStart[i] = i * rows;
    rowCount[i] = rows;
  }
  const hilbertStart = new BigInt64Array(n + 1);
  for (let i = 0; i <= n; i++) hilbertStart[i] = BigInt(i * 1000);
  return {
    rowGroupCount: n,
    hilbertStart,
    fields: new Map([
      ["row_start", { representation: "number", values: rowStart }],
      ["row_count", { representation: "number", values: rowCount }],
    ]),
  } as unknown as ManifestLayer;
}

function manifestOf(n: number): Manifest {
  return { magic: "GPQM3", header: { version: "0.1" }, layers: [layer(n)] } as unknown as Manifest;
}

function planOf(n: number): ViewPlan {
  return {
    level: 0,
    picked: [{ level: 0, groups: Array.from({ length: n }, (_, i) => i) }],
    ranges: [],
    plannedRows: n * 10,
    estimatedRows: n * 10,
  } as unknown as ViewPlan;
}

/** A fetcher returning a minimal point FeatureBatch, counting its calls. */
function countingFetcher(onCall?: (i: number) => void): { fetch: RowGroupFetcher; calls: () => number } {
  let calls = 0;
  const fetch: RowGroupFetcher = async ({ start, end }) => {
    const i = calls++;
    onCall?.(i);
    const n = end - start;
    return {
      lodLevel: new Uint8Array(n),
      x: Float64Array.from({ length: n }, () => 0),
      y: Float64Array.from({ length: n }, () => 0),
      offsets: [],
    } as never;
  };
  return { fetch, calls: () => calls };
}

test("aborting mid-plan stops fetching instead of running to completion", async () => {
  const ac = new AbortController();
  // Abort while the 3rd read is in flight.
  const f = countingFetcher((i) => { if (i === 2) ac.abort(); });

  await assert.rejects(
    () => loadViewPlan(manifestOf(40), planOf(40), 0, f.fetch, ac.signal),
    (e: unknown) => isPlanAborted(e),
  );
  // The whole point: it must NOT have fetched all 40.
  assert.ok(f.calls() < 40, `expected fewer than 40 fetches, got ${f.calls()}`);
  assert.ok(f.calls() <= 4, `expected to stop promptly, got ${f.calls()} fetches`);
});

test("an already-aborted signal fetches nothing at all", async () => {
  const ac = new AbortController();
  ac.abort();
  const f = countingFetcher();
  await assert.rejects(
    () => loadViewPlan(manifestOf(10), planOf(10), 0, f.fetch, ac.signal),
    (e: unknown) => isPlanAborted(e),
  );
  assert.equal(f.calls(), 0);
});

test("no signal means no behaviour change", async () => {
  const f = countingFetcher();
  const out = await loadViewPlan(manifestOf(5), planOf(5), 0, f.fetch);
  assert.equal(f.calls(), 5);
  assert.equal(out.length, 1);
});

test("the signal is forwarded to the fetcher so in-flight reads can be cancelled too", async () => {
  const ac = new AbortController();
  const seen: (AbortSignal | undefined)[] = [];
  const fetch: RowGroupFetcher = async ({ start, end, signal }) => {
    seen.push(signal);
    const n = end - start;
    return { lodLevel: new Uint8Array(n), x: new Float64Array(n), y: new Float64Array(n), offsets: [] } as never;
  };
  await loadViewPlan(manifestOf(3), planOf(3), 0, fetch, ac.signal);
  assert.equal(seen.length, 3);
  for (const s of seen) assert.equal(s, ac.signal);
});

test("isPlanAborted recognises both PlanAbortedError and a fetch AbortError", () => {
  assert.ok(isPlanAborted(new PlanAbortedError()));
  const abortErr = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
  assert.ok(isPlanAborted(abortErr));
  assert.ok(!isPlanAborted(new Error("network down")));
  assert.ok(!isPlanAborted(null));
});
