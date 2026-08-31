/**
 * lonlatToXY / xyToLonLat round-trip, checked against the ~18.7mm quantization tolerance
 * docs/FORMAT.md Appendix A.1 documents for order-31 (ORDER=31, SCALE=2^31-1).
 *
 * The check uses an independent haversine great-circle distance (not derived from the
 * mercator.ts code under test) between the original point and its round-tripped
 * reprojection, so it validates the physical claim rather than just the code's internal
 * self-consistency.
 */
export {};
//# sourceMappingURL=mercator.test.d.ts.map