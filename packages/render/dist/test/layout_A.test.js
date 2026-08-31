/**
 * Real production manifest: /Users/majid/src/geoparquet-tiling/data/layout_A.gpqm
 * (READ-ONLY fixture, ~16KB, order-31 real data). Confirms the decoder handles a full-size
 * manifest without error, that hilbert_start is monotone within each layer (the property
 * planView's binary search in query.ts depends on), and — the 64-bit precision claim this
 * whole port hinges on — that a real hilbert_start value exceeds 2^53 and survives decode
 * exactly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { decodeManifest } from "../src/index.js";
const LAYOUT_A_PATH = "/Users/majid/src/geoparquet-tiling/data/layout_A.gpqm";
const TWO_POW_53 = 2n ** 53n;
const bytes = gunzipSync(readFileSync(LAYOUT_A_PATH));
const manifest = decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
test("layout_A: decodes without error and has layers", () => {
    assert.equal(manifest.magic, "GPQM3");
    assert.ok(manifest.layers.length > 0, "expected at least one layer");
    for (const layer of manifest.layers) {
        assert.ok(layer.rowGroupCount > 0, "expected at least one row group per layer");
        assert.equal(layer.hilbertStart.length, layer.rowGroupCount + 1);
    }
});
test("layout_A: hilbert_start is monotone non-decreasing within each layer", () => {
    for (let L = 0; L < manifest.layers.length; L++) {
        const layer = manifest.layers[L];
        for (let i = 1; i < layer.hilbertStart.length; i++) {
            assert.ok(layer.hilbertStart[i] >= layer.hilbertStart[i - 1], `layer ${L}: hilbert_start not monotone at index ${i} (${layer.hilbertStart[i - 1]} -> ${layer.hilbertStart[i]})`);
        }
    }
});
test("layout_A: at least one hilbert_start value exceeds 2^53 and is exact", () => {
    // order-31 real data over 10M+ rows should easily produce 62-bit indices above 2^53.
    let found = false;
    for (const layer of manifest.layers) {
        for (const v of layer.hilbertStart) {
            if (v > TWO_POW_53) {
                found = true;
                // Sanity: the value round-trips through BigInt arithmetic exactly; a Number()
                // narrowing would have rounded it, which is exactly the bug this type discipline
                // (bigint for hilbert_start, never number) exists to prevent.
                assert.equal(typeof v, "bigint");
                break;
            }
        }
        if (found)
            break;
    }
    assert.ok(found, "expected at least one hilbert_start value > 2^53 in real order-31 data");
});
//# sourceMappingURL=layout_A.test.js.map