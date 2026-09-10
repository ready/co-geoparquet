/**
 * Web Mercator quantization to the 31-bit integer grid GPQM3 indexes on.
 *
 * Port of `viewer/gpq.js` (frozen reference, geoparquet-tiling repo) `lonlatToXY` /
 * `xyToLonLat`. See docs/FORMAT.md Appendix A for why order 31 (18.7mm cells) is load
 * bearing: a coarser grid can't discriminate row groups at deep zoom.
 */

/** Max value on one axis of the quantized grid: 2^31 - 1. */
export const SCALE = 2 ** 31 - 1;

/** Web Mercator's standard latitude clamp (where x == y in projected space). */
export const MAX_LAT = 85.051129;

/** Hilbert curve order. Fixed by the format; see docs/FORMAT.md Appendix A.1. */
export const ORDER = 31;

/** Quantized grid coordinate, each axis in [0, SCALE]. */
export type GridXY = readonly [x: number, y: number];

/** Longitude/latitude in degrees. */
export type LonLat = readonly [lon: number, lat: number];

/**
 * Project lon/lat (degrees) to the quantized Web Mercator grid used by the Hilbert index.
 * Latitude is clamped to +/-MAX_LAT before projecting, matching standard Web Mercator.
 */
export function lonlatToXY(lon: number, lat: number): GridXY {
  const clampedLat = Math.min(MAX_LAT, Math.max(-MAX_LAT, lat));
  const xn = lon / 360 + 0.5;
  const yn =
    0.5 - Math.log(Math.tan(Math.PI / 4 + (clampedLat * Math.PI) / 360)) / (2 * Math.PI);
  return [
    Math.round(Math.min(1, Math.max(0, xn)) * SCALE),
    Math.round(Math.min(1, Math.max(0, yn)) * SCALE),
  ];
}

/** Inverse of {@link lonlatToXY}. Exact up to the ~18.7mm quantization step. */
export function xyToLonLat(x: number, y: number): LonLat {
  const lon = (x / SCALE - 0.5) * 360;
  const yn = y / SCALE;
  const lat = ((2 * Math.atan(Math.exp((0.5 - yn) * 2 * Math.PI)) - Math.PI / 2) * 180) / Math.PI;
  return [lon, lat];
}
