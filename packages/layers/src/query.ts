/**
 * Viewport -> row groups to fetch: Hilbert range decomposition, per-row-group dilation of
 * the query box, and the row budget that decides how many LOD levels a view gets.
 */

import { hilbertRanges } from './hilbert.js'
import { gridLevelLimit } from './line-grid.js'
import { levelCodes, requireField } from './manifest.js'
import { lonlatToXY, SCALE } from './mercator.js'

import type { HilbertRange, HilbertRangesOptions } from './hilbert.js'
import type { Manifest, ManifestLayer } from './manifest.js'

/** First index i in [0, arr.length) such that arr[i] > v (`"gt"`) or arr[i] >= v (`"ge"`);
 *  `arr` sorted ascending. */
function bisect(arr: BigInt64Array, v: bigint, bound: 'gt' | 'ge'): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    // Non-null: mid is always in [lo, hi) here, and hi <= arr.length.
    const below = bound === 'gt' ? arr[mid]! <= v : arr[mid]! < v
    if (below) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Fraction of row group `i`'s Hilbert span ([hilbertStart[i], hilbertStart[i+1])) that the
 * query `ranges` actually cover.
 *
 * Charging a row group's FULL row_count against the budget would exhaust the budget on row
 * groups only a handful of whose rows are on screen, so a deep-zoom plan would never climb
 * past the coarsest level and the map would show a sparse scatter. Hilbert preserves
 * locality, so the covered fraction of the span is a good proxy for the fraction of rows
 * in view. The number of rows FETCHED is unchanged — only the budget accounting is.
 */
export function coveredFraction(
  layer: ManifestLayer,
  i: number,
  ranges: readonly HilbertRange[]
): number {
  // Non-null: callers only pass i in [0, layer.rowGroupCount), and hilbertStart has
  // rowGroupCount + 1 entries, so both i and i+1 are always in bounds.
  const lo = layer.hilbertStart[i]!
  const hi = layer.hilbertStart[i + 1]!
  const span = hi - lo
  if (span <= 0n) return 1
  let overlap = 0n
  for (const [s, e] of ranges) {
    const a = s > lo ? s : lo
    const b = e < hi ? e : hi
    if (b > a) overlap += b - a
  }
  if (overlap <= 0n) return 0
  if (overlap >= span) return 1
  return Number(overlap) / Number(span)
}

/** Row group indices in `layer` whose Hilbert span intersects any of `ranges`, ascending. */
export function rowGroupsForRanges(
  layer: ManifestLayer,
  ranges: readonly HilbertRange[]
): number[] {
  const n = layer.rowGroupCount
  if (ranges.length === 0 || n <= 0) return []
  const hit = new Uint8Array(n)
  for (const [s, e] of ranges) {
    const lo = Math.max(0, bisect(layer.hilbertStart, s, 'gt') - 1)
    const hi = Math.min(n, bisect(layer.hilbertStart, e, 'ge'))
    for (let i = lo; i < hi; i++) hit[i] = 1
  }
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    if (hit[i]) out.push(i)
  }
  return out
}

/** One LOD level's contribution to a plan: which row groups within it were selected. */
export interface PlannedLevel {
  readonly level: number
  readonly groups: readonly number[]
}

export interface ViewPlan {
  /** Highest LOD level index included in the plan, or -1 if the manifest has no layers. */
  readonly level: number
  readonly picked: readonly PlannedLevel[]
  /**
   * The viewport's own Hilbert decomposition — **undilated**, i.e. not the ranges a
   * `max_extent` layer was actually planned with (see {@link dilationBucket}). This is the
   * viewport's footprint on the curve, which is what a caller visualising the query would
   * draw; the dilation is a fetch-side correction and would misrepresent it.
   */
  readonly ranges: readonly HilbertRange[]
  /** Rows actually read (sum of full row_count for every selected row group). */
  readonly plannedRows: number
  /** Rows expected on screen (row_count weighted by {@link coveredFraction}), rounded. */
  readonly estimatedRows: number
}

export type Bbox = readonly [
  west: number,
  south: number,
  east: number,
  north: number
]

/**
 * Default for {@link PlanViewOptions.maxDilation}: 2^25 grid units, 1/64 of the grid. It is
 * the same bound the reference writer applies on its side -- a feature wider than this is
 * placed on level 0 rather than allowed to inflate a finer level's `max_extent` -- so for
 * artifacts from that writer the cap is never reached, and for any other producer it bounds
 * what one enormous feature can cost a plan.
 */
export const DEFAULT_MAX_DILATION = 2 ** 25

export interface PlanViewOptions extends HilbertRangesOptions {
  /**
   * Largest `max_extent` (in order-31 grid units) a row group may dilate the query box by.
   * A row group whose `max_extent` exceeds it is selected UNCONDITIONALLY instead of
   * dilating the whole level's query by it: its features may reach anywhere, so fetching
   * it is the only correct answer, and doing so costs one row group rather than every row
   * group the dilated box would sweep in. Default {@link DEFAULT_MAX_DILATION}.
   */
  readonly maxDilation?: number
  /**
   * The view's `vertex_err` threshold (`geoarrow.ts`'s `qMinForZoom`), or omitted/`0` when
   * not thinning. On an artifact whose header carries `level_codes` (see `manifest.ts`'s
   * {@link levelCodes}) it caps the climb: layer `L > 0` is planned only if its most
   * important feature reaches the threshold, `level_codes[L][1] >= qMin` -- a finer layer
   * whose every feature is below it would be fetched only to be hidden. The row budget can
   * still stop the climb earlier, never later. Without `level_codes` this is ignored.
   */
  readonly qMin?: number
}

/**
 * Grid units to dilate the query box by before testing whether row group `i` of `layer`
 * is in view: that row group's own `max_extent`, rounded UP to a power of two, or 0 for a
 * layer carrying no `max_extent` — every point artifact, where a feature has no extent to
 * stick out by.
 *
 * `max_extent` is a row group's largest feature extent in order-31 grid units, and a
 * feature is indexed by the CENTRE of its bbox, with the extent taken as the larger of the
 * two axis spans, so it is a full extent, not a half-extent: a feature reaches at most
 * `ext / 2` past its own index point.
 * This dilates by the full extent anyway, deliberately — an exact bound would be
 * `ceil(ext / 2)` plus a unit for the floored centre, and since `ext` is a max over both
 * axes there is nothing to gain from that arithmetic being tight: a miss is a visible bug
 * (a polygon crossing the screen edge never arrives), an over-fetch is a few extra row
 * groups, which is the trade the field exists to make: expand the query box instead of
 * storing each row group's bounding box, at the price of slight over-fetch. How bad that
 * can get is bounded by {@link PlanViewOptions.maxDilation}, not by trusting the producer.
 *
 * Why PER ROW GROUP and not the layer-wide maximum: one long feature on a fine level would
 * otherwise dilate every query against that whole level by its own extent, and at a deep
 * zoom that extent can be orders of magnitude wider than the viewport — wide enough to
 * sweep in most of the level's row groups and, with them, a row charge that stops the plan
 * a level or more short at every zoom. Dilating each row group by its own bound confines a
 * long feature's reach to the row groups that actually hold one, which is usually a small
 * fraction of the level.
 *
 * Rounding up to a power of two keeps the number of distinct Hilbert decompositions per
 * plan small (at most ~31 per layer, ~10 in practice) instead of one per row group; the
 * over-dilation it costs is under 2x on a bound that is already deliberately loose.
 */
function dilationBucket(layer: ManifestLayer, i: number): number {
  const field = layer.fields.get('max_extent')
  if (!field) return 0
  // Non-null: callers only pass i in [0, layer.rowGroupCount), and every field array has
  // rowGroupCount entries.
  const raw =
    field.representation === 'bigint'
      ? Number(field.values[i]!)
      : field.values[i]!
  if (!(raw > 0)) return 0
  return 2 ** Math.ceil(Math.log2(raw))
}

function lineLevelLimit(
  manifest: Manifest,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): number {
  const { line_lod: policy, bbox } = manifest.header
  const last = manifest.layers.length - 1
  if (
    !policy ||
    !Array.isArray(bbox) ||
    bbox.length !== 4 ||
    !bbox.every(Number.isFinite)
  )
    return last
  const { overview_level: overview, cumulative_vertices: counts } = policy
  if (
    !Number.isInteger(overview) ||
    overview < 0 ||
    overview > last ||
    !Array.isArray(counts) ||
    counts.length !== last + 1 ||
    !counts.every(
      (n, i) => Number.isSafeInteger(n) && n > (i ? counts[i - 1]! : 0)
    )
  )
    return last

  const [west, south] = lonlatToXY(bbox[0]!, bbox[1]!)
  const [east, north] = lonlatToXY(bbox[2]!, bbox[3]!)
  const width = Math.abs(east - west) + 1,
    height = Math.abs(south - north) + 1
  const gridLimit = gridLevelLimit(
    policy,
    (x0 - west) / width,
    (y0 - north) / height,
    (x1 + 1 - west) / width,
    (y1 + 1 - north) / height
  )
  if (gridLimit !== undefined) return gridLimit
  const fraction =
    Math.min(1, (x1 - x0 + 1) / width) * Math.min(1, (y1 - y0 + 1) / height)
  const limit = counts[overview]! / fraction
  const next = counts.findIndex((count) => count > limit)
  return next < 0 ? last : next - 1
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
  opts: PlanViewOptions = {}
): ViewPlan {
  const { maxDilation = DEFAULT_MAX_DILATION, qMin = 0, ...rangeOpts } = opts
  // The code plan: a prefix of the ladder, since `levelCodes` only validates maxima that
  // never rise from one layer to the next. `undefined` leaves the budget as the only limit.
  const codes = qMin > 0 ? levelCodes(manifest) : undefined
  const [w, s, e, n] = bbox
  const [x0, y1] = lonlatToXY(w, s)
  const [x1, y0] = lonlatToXY(e, n)
  const bx0 = Math.min(x0, x1)
  const by0 = Math.min(y0, y1)
  const bx1 = Math.max(x0, x1)
  const by1 = Math.max(y0, y1)
  const ranges = hilbertRanges(bx0, by0, bx1, by1, rangeOpts)

  // Layers of the same artifact usually share one dilation (a level's `max_extent` maxima
  // are often equal, and points dilate by 0), so decompose each distinct one once.
  const byDilation = new Map<number, readonly HilbertRange[]>([[0, ranges]])
  const rangesDilatedBy = (d: number): readonly HilbertRange[] => {
    let cached = byDilation.get(d)
    if (cached === undefined) {
      cached = hilbertRanges(
        Math.max(0, bx0 - d),
        Math.max(0, by0 - d),
        Math.min(SCALE, bx1 + d),
        Math.min(SCALE, by1 + d),
        rangeOpts
      )
      byDilation.set(d, cached)
    }
    return cached
  }

  let level = -1
  let cumEst = 0
  let cumRows = 0
  const picked: PlannedLevel[] = []

  const lastLevel = lineLevelLimit(manifest, bx0, by0, bx1, by1)
  for (let L = 0; L <= lastLevel; L++) {
    // Non-null: L is bounded by manifest.layers.length in the loop condition.
    const layer = manifest.layers[L]!
    // Non-null: `levelCodes` guarantees one pair per layer.
    if (L > 0 && codes !== undefined && codes[L]![1] < qMin) break
    // A geometry row group is SELECTED against the ranges of the query box dilated by its
    // own `max_extent` (see `dilationBucket`) — a row group reached only by the dilation
    // still has to be fetched, or the features that cross in from outside never arrive —
    // but it is BUDGETED against the undilated ranges: the budget is rows expected on
    // screen, and a row group the viewport's own footprint barely touches puts few rows
    // there however far its longest feature reaches. Charging the dilated coverage
    // instead would keep line artifacts pinned to the coarsest level at every zoom (see
    // `dilationBucket`).
    const rowCount = requireField(layer, 'row_count', 'number')
    let idx: number[]
    if (!layer.fields.has('max_extent')) {
      // Points: nothing to dilate by, so this is one binary-search pass over the layer,
      // which stays sub-millisecond even for a manifest with tens of thousands of groups.
      idx = rowGroupsForRanges(layer, ranges)
    } else {
      const byBucket = new Map<number, number[]>()
      idx = []
      for (let i = 0; i < layer.rowGroupCount; i++) {
        const d = dilationBucket(layer, i)
        // Past the cap, the row group is taken outright -- see `PlanViewOptions.maxDilation`.
        if (d > maxDilation) {
          idx.push(i)
          continue
        }
        const members = byBucket.get(d)
        if (members === undefined) byBucket.set(d, [i])
        else members.push(i)
      }
      for (const [d, members] of byBucket) {
        const hit = new Set(rowGroupsForRanges(layer, rangesDilatedBy(d)))
        for (const i of members) {
          if (hit.has(i)) idx.push(i)
        }
      }
      idx.sort((p, q) => p - q)
    }
    let est = 0
    let rows = 0
    for (const i of idx) {
      // Non-null: idx entries are in [0, rowGroupCount), the length of every field array.
      const count = rowCount[i]!
      rows += count
      est += count * coveredFraction(layer, i, ranges)
    }
    // Budget against rows expected ON SCREEN, not rows fetched.
    if (cumEst + est > budget && L > 0) break
    cumEst += est
    cumRows += rows
    picked.push({ level: L, groups: idx })
    level = L
  }

  return {
    level,
    picked,
    ranges,
    plannedRows: cumRows,
    estimatedRows: Math.round(cumEst)
  }
}
