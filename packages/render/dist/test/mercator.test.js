/**
 * lonlatToXY / xyToLonLat round-trip, checked against the ~18.7mm quantization tolerance
 * docs/FORMAT.md Appendix A.1 documents for order-31 (ORDER=31, SCALE=2^31-1).
 *
 * The check uses an independent haversine great-circle distance (not derived from the
 * mercator.ts code under test) between the original point and its round-tripped
 * reprojection, so it validates the physical claim rather than just the code's internal
 * self-consistency.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { lonlatToXY, xyToLonLat, MAX_LAT, SCALE } from "../src/index.js";
const EARTH_RADIUS_M = 6_378_137; // WGS84 equatorial radius, matches the spherical Web Mercator model.
function haversineMeters(lon1, lat1, lon2, lat2) {
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return EARTH_RADIUS_M * c;
}
// One quantization step's ground distance at the equator, per docs/FORMAT.md Appendix A.1
// ("this format, ORDER = 31 | cell size at the equator | 18.7 mm"). Round-trip error from
// rounding to the nearest grid point is at most half a step; conformality means the error
// only shrinks (never grows) away from the equator. 25mm gives headroom over the ~9.35mm
// theoretical worst case for floating-point noise in the trig round trip.
const MAX_ROUNDTRIP_ERROR_M = 0.025;
const TEST_POINTS = [
    [0, 0],
    [-122.4194, 37.7749], // San Francisco
    [151.2093, -33.8688], // Sydney
    [-73.9857, 40.7484], // New York
    [37.6173, 55.7558], // Moscow
    [-0.1276, 51.5074], // London
    [0, 80],
    [0, -80],
    [179.9999, 0],
    [-179.9999, 0],
    [45, MAX_LAT - 0.001],
    [45, -(MAX_LAT - 0.001)],
];
test("mercator: round trip stays within the documented ~18.7mm quantization tolerance", () => {
    for (const [lon, lat] of TEST_POINTS) {
        const [x, y] = lonlatToXY(lon, lat);
        assert.ok(x >= 0 && x <= SCALE, `x out of range for (${lon}, ${lat})`);
        assert.ok(y >= 0 && y <= SCALE, `y out of range for (${lon}, ${lat})`);
        const [lon2, lat2] = xyToLonLat(x, y);
        const errorM = haversineMeters(lon, lat, lon2, lat2);
        assert.ok(errorM <= MAX_ROUNDTRIP_ERROR_M, `round trip error ${errorM.toFixed(6)}m exceeds tolerance for (${lon}, ${lat}) -> (${lon2}, ${lat2})`);
    }
});
test("mercator: latitude is clamped to +/-MAX_LAT before projecting", () => {
    const [, yNorth] = lonlatToXY(0, 89);
    const [, yClampedNorth] = lonlatToXY(0, MAX_LAT);
    assert.equal(yNorth, yClampedNorth);
    const [, ySouth] = lonlatToXY(0, -89);
    const [, yClampedSouth] = lonlatToXY(0, -MAX_LAT);
    assert.equal(ySouth, yClampedSouth);
});
test("mercator: grid-space round trip is stable (xy -> lonlat -> xy is idempotent)", () => {
    // Every reachable integer grid coordinate must map back to itself once dequantized and
    // requantized: dequantizing to lon/lat and requantizing should not drift by even one
    // quantization unit, or the manifest's byte ranges (indexed by these same integers)
    // would not line up with what the query planner computed.
    const samples = [0, 1, SCALE >> 2, SCALE >> 1, SCALE - 1, SCALE];
    for (const x of samples) {
        for (const y of samples) {
            const [lon, lat] = xyToLonLat(x, y);
            const [x2, y2] = lonlatToXY(lon, lat);
            assert.equal(x2, x, `x drift at (${x}, ${y})`);
            assert.equal(y2, y, `y drift at (${x}, ${y})`);
        }
    }
});
//# sourceMappingURL=mercator.test.js.map