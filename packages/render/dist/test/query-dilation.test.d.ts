/**
 * `planView` must dilate the viewport by a layer's `max_extent` before deriving Hilbert
 * ranges (docs/FORMAT.md "Types"): a `kind: "geometry"` manifest indexes each feature by
 * its CENTROID, so a line or polygon whose centroid sits just outside the viewport can
 * still cross into it, by at most that row group's `max_extent`. Without the dilation
 * those row groups are never fetched and features pop in at the screen edge.
 *
 * Rather than a real artifact, this builds a synthetic 1-layer manifest whose single row
 * group occupies exactly one quadtree cell's Hilbert range (obtained from `hilbertRanges`
 * itself at a fixed depth, so the index arithmetic here is the library's, not a
 * hand-computed duplicate of it), placed just outside the viewport box in grid space —
 * near enough to be reached by `max_extent`, far enough that the undilated ranges miss it.
 */
export {};
//# sourceMappingURL=query-dilation.test.d.ts.map