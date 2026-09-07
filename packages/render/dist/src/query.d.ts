/**
 * Viewport -> row groups to fetch.
 *
 * Port of `viewer/gpq.js` (frozen reference) `upperBound` / `lowerBound` /
 * `coveredFraction` / `rowGroupsForRanges` / `planView`.
 */
import type { HilbertRange, HilbertRangesOptions } from "./hilbert.js";
import type { Manifest, ManifestLayer } from "./manifest.js";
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
export declare function coveredFraction(layer: ManifestLayer, i: number, ranges: readonly HilbertRange[]): number;
/** Row group indices in `layer` whose Hilbert span intersects any of `ranges`, ascending. */
export declare function rowGroupsForRanges(layer: ManifestLayer, ranges: readonly HilbertRange[]): number[];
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
 * Turn a viewport bbox into the row groups to fetch, exact budget arithmetic on the
 * manifest alone — no network, no heuristic. Requires every layer to carry a `row_count`
 * field (all known cogp producers include it; see docs/FORMAT.md's BASE_FIELDS).
 */
export declare function planView(manifest: Manifest, bbox: Bbox, budget?: number, opts?: HilbertRangesOptions): ViewPlan;
//# sourceMappingURL=query.d.ts.map