/**
 * Bbox -> Hilbert index range decomposition.
 *
 * Port of `viewer/gpq.js` (frozen reference) `hilbertSmall` / `depthForBox` /
 * `hilbertRanges` / `mergeRanges`. Ranges are always BigInt: hilbert_start is a 62-bit
 * index (order 31, 2 bits per level), and a range's `end` for a shallow cell can already
 * exceed 2^53 (e.g. depth 0 spans the whole 4^31 curve), so this never touches `number`.
 */

import { ORDER } from "./mercator.js";

/** Half-open Hilbert index range [start, end). Always exact 64-bit-plus integers. */
export type HilbertRange = readonly [start: bigint, end: bigint];

export interface HilbertRangesOptions {
  /** Cap on the number of ranges returned; smallest gaps between adjacent ranges are
   *  merged away first when over the cap. Default 32. */
  readonly maxRanges?: number;
  /** Quadtree depth to stop subdividing at. Defaults to {@link depthForBox}'s estimate
   *  for the given box. */
  readonly maxDepth?: number;
}

/**
 * Hilbert index of grid cell (cx, cy) at the given quadtree order. Order is expected to
 * stay small (<= ~20) so the accumulated index fits safely in `number`; callers needing
 * order-31 precision multiply by BigInt spans afterward (see {@link hilbertRanges}), they
 * never call this at full order.
 */
function hilbertSmall(cx: number, cy: number, order: number): number {
  let x = cx;
  let y = cy;
  let d = 0;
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

/**
 * Quadtree depth at which a cell is comfortably smaller than the query box.
 *
 * A fixed maxDepth of 12 makes a cell 2^19 units - about 9.8 km - which is fine for a
 * statewide view and absurd for a city block: the ranges then over-cover the viewport by
 * ~100x in area, so we fetch row groups we do not need AND the budget estimate is inflated
 * by the same factor, which stopped deep zoom from ever reaching the finest levels.
 */
export function depthForBox(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  cellsAcross = 8,
): number {
  const extent = Math.max(1, Math.min(x1 - x0, y1 - y0));
  const target = extent / cellsAcross;
  const d = Math.ceil(Math.log2(2 ** ORDER / target));
  return Math.max(1, Math.min(ORDER - 1, d));
}

interface StackFrame {
  readonly cx: number;
  readonly cy: number;
  readonly depth: number;
}

/**
 * Decompose a bbox on the quantized grid into at most `maxRanges` Hilbert index ranges.
 *
 * Self-similarity: cell (cx, cy) at depth d is the k-th cell the curve visits, where k is
 * its order-d Hilbert index, and it owns exactly [k * 4^(31-d), (k+1) * 4^(31-d)) of the
 * full order-31 curve. Returned ranges are sorted by start and non-overlapping.
 */
export function hilbertRanges(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  options: HilbertRangesOptions = {},
): HilbertRange[] {
  const maxRanges = options.maxRanges ?? 32;
  const maxDepth = options.maxDepth ?? depthForBox(x0, y0, x1, y1);

  const limit = 2 ** ORDER - 1;
  if (x1 < x0 || y1 < y0 || x1 < 0 || y1 < 0 || x0 > limit || y0 > limit) return [];
  const cx0 = Math.max(0, x0);
  const cy0 = Math.max(0, y0);
  const cx1 = Math.min(limit, x1);
  const cy1 = Math.min(limit, y1);

  const out: HilbertRange[] = [];
  const stack: StackFrame[] = [{ cx: 0, cy: 0, depth: 0 }];
  while (stack.length > 0) {
    // Non-null: the while guard just checked stack.length > 0.
    const frame = stack.pop()!;
    const { cx, cy, depth } = frame;
    const size = 2 ** (ORDER - depth);
    const a = cx * size;
    const b = cy * size;
    const a1 = a + size - 1;
    const b1 = b + size - 1;
    if (a1 < cx0 || a > cx1 || b1 < cy0 || b > cy1) continue;
    if ((a >= cx0 && a1 <= cx1 && b >= cy0 && b1 <= cy1) || depth >= maxDepth) {
      const k = depth === 0 ? 0 : hilbertSmall(cx, cy, depth);
      const span = 1n << BigInt(2 * (ORDER - depth));
      const base = BigInt(k) * span;
      out.push([base, base + span]);
      continue;
    }
    for (const dx of [0, 1]) {
      for (const dy of [0, 1]) {
        stack.push({ cx: cx * 2 + dx, cy: cy * 2 + dy, depth: depth + 1 });
      }
    }
  }
  return mergeRanges(out, maxRanges);
}

/** Sort, coalesce overlapping/adjacent ranges, then merge smallest gaps until <= maxRanges. */
function mergeRanges(ranges: readonly HilbertRange[], maxRanges: number): HilbertRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : 0));

  const merged: [bigint, bigint][] = [];
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && s <= last[1]) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }

  while (merged.length > maxRanges) {
    let bestIndex = 0;
    // Non-null: merged.length > maxRanges >= 0 guarantees at least 2 entries here.
    let bestGap = merged[1]![0] - merged[0]![1];
    for (let i = 1; i < merged.length - 1; i++) {
      const gap = merged[i + 1]![0] - merged[i]![1];
      if (gap < bestGap) {
        bestGap = gap;
        bestIndex = i;
      }
    }
    merged[bestIndex]![1] = merged[bestIndex + 1]![1];
    merged.splice(bestIndex + 1, 1);
  }
  return merged;
}
