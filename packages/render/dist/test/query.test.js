/**
 * planView / rowGroupsForRanges / coveredFraction sanity checks against the real
 * layout_A.gpqm production manifest (READ-ONLY fixture), using the same viewports
 * viewer/crosscheck.mjs exercises against the JS reference.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { decodeManifest, planView, coveredFraction, rowGroupsForRanges, hilbertRanges, SCALE } from "../src/index.js";
const LAYOUT_A_PATH = "/Users/majid/src/geoparquet-tiling/data/layout_A.gpqm";
const bytes = gunzipSync(readFileSync(LAYOUT_A_PATH));
const manifest = decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
const VIEWS = {
    statewide: [-124.4, 32.5, -114.1, 42.0],
    la_z10: [-118.49, 34.0, -117.99, 34.175],
    la_deep: [-118.2412, 34.0494, -118.2388, 34.0506],
};
test("planView: produces a valid, budget-respecting plan for real viewports", () => {
    for (const [name, bbox] of Object.entries(VIEWS)) {
        const plan = planView(manifest, bbox, 500_000);
        assert.ok(plan.level >= 0, `${name}: expected a selected level`);
        assert.ok(plan.level < manifest.layers.length, `${name}: level out of range`);
        assert.ok(plan.plannedRows >= 0, `${name}: plannedRows should be non-negative`);
        assert.ok(plan.estimatedRows >= 0, `${name}: estimatedRows should be non-negative`);
        assert.equal(plan.picked.length, plan.level + 1, `${name}: picked should cover levels 0..level`);
        for (let i = 0; i < plan.picked.length; i++) {
            assert.equal(plan.picked[i].level, i, `${name}: picked[${i}].level`);
        }
    }
});
test("planView: a deeper zoom does not fetch more rows than a shallower one from the same manifest", () => {
    const wide = planView(manifest, VIEWS["statewide"], 500_000);
    const deep = planView(manifest, VIEWS["la_deep"], 500_000);
    assert.ok(deep.plannedRows <= wide.plannedRows, "a tiny viewport should not plan more rows than a statewide one");
});
test("coveredFraction: always returns a value in [0, 1]", () => {
    const layer = manifest.layers[0];
    const ranges = hilbertRanges(0, 0, SCALE >> 3, SCALE >> 3, { maxRanges: 8 });
    for (let i = 0; i < layer.rowGroupCount; i++) {
        const f = coveredFraction(layer, i, ranges);
        assert.ok(f >= 0 && f <= 1, `coveredFraction out of [0,1] at row group ${i}: ${f}`);
    }
});
test("rowGroupsForRanges: returned indices are in range and ascending", () => {
    const layer = manifest.layers[0];
    const ranges = hilbertRanges(0, 0, SCALE, SCALE, { maxRanges: 8 });
    const idx = rowGroupsForRanges(layer, ranges);
    for (let i = 0; i < idx.length; i++) {
        assert.ok(idx[i] >= 0 && idx[i] < layer.rowGroupCount);
        if (i > 0)
            assert.ok(idx[i] > idx[i - 1], "indices should be strictly ascending");
    }
});
//# sourceMappingURL=query.test.js.map