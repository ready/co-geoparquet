/**
 * Viewport -> row groups to fetch.
 *
 * Port of `viewer/gpq.js` (frozen reference) `upperBound` / `lowerBound` /
 * `coveredFraction` / `rowGroupsForRanges` / `planView`.
 */

import type { HilbertRange, HilbertRangesOptions } from "./hilbert.js";
import { hilbertRanges } from "./hilbert.js";
import { lonlatToXY, SCALE } from "./mercator.js";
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
  /**
   * The viewport's own Hilbert decomposition — **undilated**, i.e. not the ranges a
   * `max_extent` layer was actually planned with (see {@link dilationBucket}). This is the
   * viewport's footprint on the curve, which is what `viewer/hilbert-overlay.js` draws;
   * the dilation is a fetch-side correction and would misrepresent it.
   */
  readonly ranges: readonly HilbertRange[];
  /** Rows actually read (sum of full row_count for every selected row group). */
  readonly plannedRows: number;
  /** Rows expected on screen (row_count weighted by {@link coveredFraction}), rounded. */
  readonly estimatedRows: number;
}

export type Bbox = readonly [west: number, south: number, east: number, north: number];

/**
 * Grid units to dilate the query box by before testing whether row group `i` of `layer`
 * is in view: that row group's own `max_extent`, rounded UP to a power of two, or 0 for a
 * layer carrying no `max_extent` — every point artifact, where a feature has no extent to
 * stick out by.
 *
 * `max_extent` is a row group's largest feature extent in order-31 grid units, and a
 * feature is indexed by the CENTRE of its bbox (`build/vertex.py`'s `_feature_stats`:
 * `cx, cy = (x0 + x1) // 2, ...` and `ext = max(x1 - x0, y1 - y0)`), so it is a full
 * extent, not a half-extent: a feature reaches at most `ext / 2` past its own index point.
 * This dilates by the full extent anyway, deliberately — an exact bound would be
 * `ceil(ext / 2)` plus a unit for the floored centre, and since `ext` is a max over both
 * axes there is nothing to gain from that arithmetic being tight: a miss is a visible bug
 * (a polygon crossing the screen edge never arrives), an over-fetch is a few extra row
 * groups, which is the trade the field exists to make ("expand the query box instead of
 * storing the index box... at the price of slight over-fetch",
 * `co-geoparquet/manifest/format.py`). The writer also caps how bad that gets: any feature wider
 * than `oversize_span` (2^31 / 64) is forced down to level 0.
 *
 * Why PER ROW GROUP and not the layer-wide maximum this used to take: one long feature
 * then dilated every query against the whole level by its extent. Measured on the 0.2
 * artifacts, LA road segments' L3 holds a ~47 km LineString and California's L4 a ~200 km
 * one, so at zoom 16 (a 128k-unit viewport) California's L4 was planned against a
 * 28M-unit box — 425 row groups, 463k rows charged — and the plan stopped one level short
 * at EVERY zoom; LA never left L0. Dilating each row group by its own bound confines a long
 * feature's reach to the row groups that actually hold one. The same measurement with
 * per-row-group dilation: 12 row groups for California's L4 at zoom 14 instead of 425.
 *
 * Rounding up to a power of two keeps the number of distinct Hilbert decompositions per
 * plan small (at most ~31 per layer, ~10 in practice) instead of one per row group; the
 * over-dilation it costs is under 2x on a bound that is already deliberately loose.
 */
function dilationBucket(layer: ManifestLayer, i: number): number {
  const field = layer.fields.get("max_extent");
  if (!field) return 0;
  // Non-null: callers only pass i in [0, layer.rowGroupCount), and every field array has
  // rowGroupCount entries.
  const raw = field.representation === "bigint" ? Number(field.values[i]!) : field.values[i]!;
  if (!(raw > 0)) return 0;
  return Math.min(2 ** Math.ceil(Math.log2(raw)), SCALE);
}

/**
 * Turn a viewport bbox into the row groups to fetch, exact budget arithmetic on the
 * manifest alone — no network, no heuristic. Requires every layer to carry a `row_count`
 * field (all known co-geoparquet producers include it; see docs/FORMAT.md's BASE_FIELDS).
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
  const bx0 = Math.min(x0, x1);
  const by0 = Math.min(y0, y1);
  const bx1 = Math.max(x0, x1);
  const by1 = Math.max(y0, y1);
  const ranges = hilbertRanges(bx0, by0, bx1, by1, opts);

  // Layers of the same artifact usually share one dilation (a level's `max_extent` maxima
  // are often equal, and points dilate by 0), so decompose each distinct one once.
  const byDilation = new Map<number, readonly HilbertRange[]>([[0, ranges]]);
  const rangesDilatedBy = (d: number): readonly HilbertRange[] => {
    let cached = byDilation.get(d);
    if (cached === undefined) {
      cached = hilbertRanges(
        Math.max(0, bx0 - d),
        Math.max(0, by0 - d),
        Math.min(SCALE, bx1 + d),
        Math.min(SCALE, by1 + d),
        opts,
      );
      byDilation.set(d, cached);
    }
    return cached;
  };

  let level = -1;
  let cumEst = 0;
  let cumRows = 0;
  const picked: PlannedLevel[] = [];

  for (let L = 0; L < manifest.layers.length; L++) {
    // Non-null: L is bounded by manifest.layers.length in the loop condition.
    const layer = manifest.layers[L]!;
    // A geometry row group is SELECTED against the ranges of the query box dilated by its
    // own `max_extent` (see `dilationBucket`) — a row group reached only by the dilation
    // still has to be fetched, or the features that cross in from outside never arrive —
    // but it is BUDGETED against the undilated ranges: the budget is rows expected on
    // screen, and a row group the viewport's own footprint barely touches puts few rows
    // there however far its longest feature reaches. Charging the dilated coverage
    // instead was what kept line artifacts on L0 at every zoom (see `dilationBucket`).
    const rowCount = requireField(layer, "row_count", "number");
    let idx: number[];
    if (!layer.fields.has("max_extent")) {
      // Points: nothing to dilate by, so this is one binary-search pass over the layer —
      // the 12,546-row-group Overture manifest plans in the same ~0.05 ms it always did.
      idx = rowGroupsForRanges(layer, ranges);
    } else {
      const byBucket = new Map<number, number[]>();
      for (let i = 0; i < layer.rowGroupCount; i++) {
        const d = dilationBucket(layer, i);
        const members = byBucket.get(d);
        if (members === undefined) byBucket.set(d, [i]);
        else members.push(i);
      }
      idx = [];
      for (const [d, members] of byBucket) {
        const hit = new Set(rowGroupsForRanges(layer, rangesDilatedBy(d)));
        for (const i of members) {
          if (hit.has(i)) idx.push(i);
        }
      }
      idx.sort((p, q) => p - q);
    }
    let est = 0;
    let rows = 0;
    for (const i of idx) {
      // Non-null: idx entries are in [0, rowGroupCount), the length of every field array.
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
