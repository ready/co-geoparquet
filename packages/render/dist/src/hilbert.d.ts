/**
 * Bbox -> Hilbert index range decomposition.
 *
 * Port of `viewer/gpq.js` (frozen reference) `hilbertSmall` / `depthForBox` /
 * `hilbertRanges` / `mergeRanges`. Ranges are always BigInt: hilbert_start is a 62-bit
 * index (order 31, 2 bits per level), and a range's `end` for a shallow cell can already
 * exceed 2^53 (e.g. depth 0 spans the whole 4^31 curve), so this never touches `number`.
 */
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
 * Quadtree depth at which a cell is comfortably smaller than the query box.
 *
 * A fixed maxDepth of 12 makes a cell 2^19 units - about 9.8 km - which is fine for a
 * statewide view and absurd for a city block: the ranges then over-cover the viewport by
 * ~100x in area, so we fetch row groups we do not need AND the budget estimate is inflated
 * by the same factor, which stopped deep zoom from ever reaching the finest levels.
 */
export declare function depthForBox(x0: number, y0: number, x1: number, y1: number, cellsAcross?: number): number;
/**
 * Decompose a bbox on the quantized grid into at most `maxRanges` Hilbert index ranges.
 *
 * Self-similarity: cell (cx, cy) at depth d is the k-th cell the curve visits, where k is
 * its order-d Hilbert index, and it owns exactly [k * 4^(31-d), (k+1) * 4^(31-d)) of the
 * full order-31 curve. Returned ranges are sorted by start and non-overlapping.
 */
export declare function hilbertRanges(x0: number, y0: number, x1: number, y1: number, options?: HilbertRangesOptions): HilbertRange[];
//# sourceMappingURL=hilbert.d.ts.map