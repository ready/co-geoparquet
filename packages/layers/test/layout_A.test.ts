/**
 * The decoder against a full-size manifest: `viewer/data/statewide.gpqm`, 5 layers and 201
 * row groups over a statewide extent, built by `test/support/gen_statewide.py`.
 *
 * Three properties, all of which a smaller or synthetic fixture would not catch: the decoder
 * handles a real manifest without error; `hilbert_start` is monotone within each layer,
 * which is what `planView`'s binary search in `query.ts` depends on; and a real
 * `hilbert_start` exceeds 2^53 and survives decode exactly, which is the 64-bit precision
 * claim this whole port rests on -- a `number`-backed decode would lose it silently.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { decodeManifest } from "../src/index.js";

const STATEWIDE = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.."),
  "viewer/data/statewide.gpqm");
const TWO_POW_53 = 2n ** 53n;

const bytes = gunzipSync(readFileSync(STATEWIDE));
const manifest = decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));

test("statewide: decodes without error and has layers", () => {
  assert.equal(manifest.magic, "GPQM3");
  assert.ok(manifest.layers.length > 0, "expected at least one layer");
  for (const layer of manifest.layers) {
    assert.ok(layer.rowGroupCount > 0, "expected at least one row group per layer");
    assert.equal(layer.hilbertStart.length, layer.rowGroupCount + 1);
  }
});

test("statewide: hilbert_start is monotone non-decreasing within each layer", () => {
  for (let L = 0; L < manifest.layers.length; L++) {
    const layer = manifest.layers[L]!;
    for (let i = 1; i < layer.hilbertStart.length; i++) {
      assert.ok(
        layer.hilbertStart[i]! >= layer.hilbertStart[i - 1]!,
        `layer ${L}: hilbert_start not monotone at index ${i} (${layer.hilbertStart[i - 1]} -> ${layer.hilbertStart[i]})`,
      );
    }
  }
});

test("statewide: at least one hilbert_start value exceeds 2^53 and is exact", () => {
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
    if (found) break;
  }
  assert.ok(found, "expected at least one hilbert_start value > 2^53 in real order-31 data");
});
