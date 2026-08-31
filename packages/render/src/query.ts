/**
 * Viewport -> row groups to fetch.
 *
 * Port of `viewer/gpq.js` (frozen reference) `upperBound` / `lowerBound` /
 * `coveredFraction` / `rowGroupsForRanges` / `planView`.
 */

import type { HilbertRange, HilbertRangesOptions } from "./hilbert.js";
import { hilbertRanges } from "./hilbert.js";
import { lonlatToXY } from "./mercator.js";
import type { Manifest, ManifestLayer } from "./manifest.js";
import { requireField } from "./manifest.js";

/** First index i in [0, arr.length) such that arr[i] > v (arr assumed sorted ascending). */
function upperBound(arr: BigInt64Array, v: bigint): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    // Non-null: mid is always in [lo, hi) here, and hi <= arr.length.
    if (arr[mid]! <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index i in [0, arr.length) such that arr[i] >= v (arr assumed sorted ascending). */
function lowerBound(arr: BigInt64Array, v: bigint): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid]! < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Fraction of row group `i`'s Hilbert span ([hilbertStart[i], hilbertStart[i+1])) that the
 * query `ranges` actually cover.
 *
 * Charging a row group's FULL row_count against the budget is what broke deep zoom: one
 * 10,000-row group exhausted a 20,000 budget even when ~50 of its rows were on screen, so
 * the plan never climbed past L0 and the map showed a sparse scatter. Hilbert preserves
 * locality, so the covered fraction of the span is a good proxy for the fraction of rows
 * in view. The number of rows FETCHED is unchanged — only the budget accounting is.
 */
export function coveredFraction(
  layer: ManifestLayer,
  i: number,
  ranges: readonly HilbertRange[],
): number {
  // Non-null: callers only pass i in [0, layer.rowGroupCount), and hilbertStart has
  // rowGroupCount + 1 entries, so both i and i+1 are always in bounds.
  const lo = layer.hilbertStart[i]!;
  const hi = layer.hilbertStart[i + 1]!;
  const span = hi - lo;
  if (span <= 0n) return 1;
  let overlap = 0n;
  for (const [s, e] of ranges) {
    const a = s > lo ? s : lo;
    const b = e < hi ? e : hi;
    if (b > a) overlap += b - a;
  }
  if (overlap <= 0n) return 0;
  if (overlap >= span) return 1;
  return Number(overlap) / Number(span);
}

/** Row group indices in `layer` whose Hilbert span intersects any of `ranges`, ascending. */
export function rowGroupsForRanges(layer: ManifestLayer, ranges: readonly HilbertRange[]): number[] {
  const n = layer.rowGroupCount;
  if (ranges.length === 0 || n <= 0) return [];
  const hit = new Uint8Array(n);
  for (const [s, e] of ranges) {
    const lo = Math.max(0, upperBound(layer.hilbertStart, s) - 1);
    const hi = Math.min(n, lowerBound(layer.hilbertStart, e));
    for (let i = lo; i < hi; i++) hit[i] = 1;
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    if (hit[i]) out.push(i);
  }
  return out;
}

/** One LOD level's contribution to a plan: which row groups within it were selected. */
export interface PlannedLevel {
  readonly level: number;
  readonly groups: readonly number[];
}

export interface ViewPlan {
  /** Highest LOD level index included in the plan, or -1 if the manifest has no layers. */
  readonly level: number;
  readonly picked: readonly PlannedLevel[];
  readonly ranges: readonly HilbertRange[];
  /** Rows actually read (sum of full row_count for every selected row group). */
  readonly plannedRows: number;
  /** Rows expected on screen (row_count weighted by {@link coveredFraction}), rounded. */
  readonly estimatedRows: number;
}

export type Bbox = readonly [west: number, south: number, east: number, north: number];

/**
 * Turn a viewport bbox into the row groups to fetch, exact budget arithmetic on the
 * manifest alone — no network, no heuristic. Requires every layer to carry a `row_count`
 * field (all known cogp producers include it; see docs/FORMAT.md's BASE_FIELDS).
 */
export function planView(
  manifest: Manifest,
  bbox: Bbox,
  budget = 500_000,
  opts: HilbertRangesOptions = {},
): ViewPlan {
  const [w, s, e, n] = bbox;
  const [x0, y1] = lonlatToXY(w, s);
  const [x1, y0] = lonlatToXY(e, n);
  const ranges = hilbertRanges(Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1), opts);

  let level = -1;
  let cumEst = 0;
  let cumRows = 0;
  const picked: PlannedLevel[] = [];

  for (let L = 0; L < manifest.layers.length; L++) {
    // Non-null: L is bounded by manifest.layers.length in the loop condition.
    const layer = manifest.layers[L]!;
    const idx = rowGroupsForRanges(layer, ranges);
    const rowCount = requireField(layer, "row_count", "number");
    let est = 0;
    let rows = 0;
    for (const i of idx) {
      // Non-null: idx entries come from rowGroupsForRanges, always in [0, rowGroupCount).
      const count = rowCount[i]!;
      rows += count;
      est += count * coveredFraction(layer, i, ranges);
    }
    // Budget against rows expected ON SCREEN, not rows fetched.
    if (cumEst + est > budget && L > 0) break;
    cumEst += est;
    cumRows += rows;
    picked.push({ level: L, groups: idx });
    level = L;
  }

  return {
    level,
    picked,
    ranges,
    plannedRows: cumRows,
    estimatedRows: Math.round(cumEst),
  };
}
