/**
 * hilbertRanges: bbox -> at most maxRanges Hilbert index ranges, sorted and non-overlapping.
 * This is the property rowGroupsForRanges' binary search (query.ts) depends on.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { hilbertRanges, SCALE } from "../src/index.js";
import type { HilbertRange } from "../src/index.js";

function assertSortedNonOverlapping(ranges: readonly HilbertRange[]) {
  for (let i = 0; i < ranges.length; i++) {
    const [s, e] = ranges[i]!;
    assert.ok(s < e, `range ${i} is not a valid half-open interval: [${s}, ${e})`);
    if (i > 0) {
      const prevEnd = ranges[i - 1]![1];
      assert.ok(s >= prevEnd, `range ${i} starts (${s}) before previous range ends (${prevEnd})`);
    }
  }
}

const BOXES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, SCALE, SCALE], // full extent
  [0, 0, SCALE >> 1, SCALE >> 1], // quarter, aligned
  [1000, 2000, 5_000_000, 3_000_000], // arbitrary offset box
  [SCALE >> 2, SCALE >> 2, (SCALE >> 2) + 100, (SCALE >> 2) + 100], // tiny box, deep zoom
];

test("hilbertRanges: respects maxRanges, sorted and non-overlapping", () => {
  for (const [x0, y0, x1, y1] of BOXES) {
    for (const maxRanges of [1, 4, 8, 32]) {
      const ranges = hilbertRanges(x0, y0, x1, y1, { maxRanges });
      assert.ok(ranges.length <= maxRanges, `box [${x0},${y0},${x1},${y1}] maxRanges=${maxRanges} got ${ranges.length}`);
      assertSortedNonOverlapping(ranges);
    }
  }
});

test("hilbertRanges: default maxRanges is 32", () => {
  const ranges = hilbertRanges(0, 0, SCALE, SCALE);
  assert.ok(ranges.length <= 32);
  assertSortedNonOverlapping(ranges);
});

test("hilbertRanges: empty/invalid boxes return no ranges", () => {
  assert.deepStrictEqual(hilbertRanges(10, 10, 5, 5), []); // x1 < x0
  assert.deepStrictEqual(hilbertRanges(-100, -100, -50, -50), []); // fully out of range
  assert.deepStrictEqual(hilbertRanges(SCALE + 100, SCALE + 100, SCALE + 200, SCALE + 200), []);
});

test("hilbertRanges: a tiny box at explicit maxDepth stays inside the full curve's range", () => {
  const full = 1n << BigInt(2 * 31);
  const ranges = hilbertRanges(1234, 5678, 1234, 5678, { maxDepth: 31 });
  assertSortedNonOverlapping(ranges);
  for (const [s, e] of ranges) {
    assert.ok(s >= 0n && e <= full, `range [${s}, ${e}) outside [0, 4^31)`);
  }
});

test("hilbertRanges: covers self-similarity — depth-0 range spans the whole curve", () => {
  const ranges = hilbertRanges(0, 0, SCALE, SCALE, { maxDepth: 0 });
  assert.equal(ranges.length, 1);
  const [s, e] = ranges[0]!;
  assert.equal(s, 0n);
  assert.equal(e, 1n << BigInt(2 * 31));
});
