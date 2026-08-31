/**
 * Web Mercator quantization to the 31-bit integer grid GPQM3 indexes on.
 *
 * Port of `viewer/gpq.js` (frozen reference, geoparquet-tiling repo) `lonlatToXY` /
 * `xyToLonLat`. See docs/FORMAT.md Appendix A for why order 31 (18.7mm cells) is load
 * bearing: a coarser grid can't discriminate row groups at deep zoom.
 */
/** Max value on one axis of the quantized grid: 2^31 - 1. */
export declare const SCALE: number;
/** Web Mercator's standard latitude clamp (where x == y in projected space). */
export declare const MAX_LAT = 85.051129;
/** Hilbert curve order. Fixed by the format; see docs/FORMAT.md Appendix A.1. */
export declare const ORDER = 31;
/** Quantized grid coordinate, each axis in [0, SCALE]. */
export type GridXY = readonly [x: number, y: number];
/** Longitude/latitude in degrees. */
export type LonLat = readonly [lon: number, lat: number];
/**
 * Project lon/lat (degrees) to the quantized Web Mercator grid used by the Hilbert index.
 * Latitude is clamped to +/-MAX_LAT before projecting, matching standard Web Mercator.
 */
export declare function lonlatToXY(lon: number, lat: number): GridXY;
/** Inverse of {@link lonlatToXY}. Exact up to the ~18.7mm quantization step. */
export declare function xyToLonLat(x: number, y: number): LonLat;
//# sourceMappingURL=mercator.d.ts.map