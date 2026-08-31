/**
 * Cross-language conformance check: decode conformance/fixtures/small_points.gpqm and
 * compare against conformance/expected/small_points.json, the ground truth both the
 * Python (`~/cogp/packages/write`) and TypeScript implementations are checked against.
 *
 * hilbert_start values in the fixture can exceed 2^53 (see hilbert-precision.test.ts), so
 * this deliberately does NOT rely on `JSON.parse` for those — a plain `JSON.parse` of the
 * expected file would itself silently round the large hilbert_start values to the nearest
 * representable double, which would make this test pass even if the decoder truncated
 * precision the exact same (wrong) way. Instead hilbert_start digit strings are pulled
 * straight out of the raw file text with a regex and parsed with `BigInt`, so the
 * comparison is exact both ways.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { decodeManifest, requireField } from "../src/index.js";
import type { ManifestFieldArray } from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "../../../.."); // dist/test -> render -> packages -> cogp
const FIXTURE_PATH = path.join(REPO_ROOT, "conformance/fixtures/small_points.gpqm");
const EXPECTED_PATH = path.join(REPO_ROOT, "conformance/expected/small_points.json");

interface ExpectedLayer {
  readonly hilbert_start: number[];
  readonly [wireField: string]: number[];
}

interface ExpectedFixture {
  readonly header: Record<string, unknown>;
  readonly layers: readonly ExpectedLayer[];
}

/** Pull each layer's `hilbert_start` array out of the raw JSON text as exact BigInts,
 *  bypassing JSON.parse's double-precision rounding for values above 2^53. */
function extractHilbertStartExact(rawJsonText: string): bigint[][] {
  const out: bigint[][] = [];
  const re = /"hilbert_start"\s*:\s*\[([\s\S]*?)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawJsonText)) !== null) {
    const body = m[1] ?? "";
    const nums = body
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map((s) => BigInt(s));
    out.push(nums);
  }
  return out;
}

function fieldAsNumberArray(field: ManifestFieldArray): number[] {
  return field.representation === "bigint" ? Array.from(field.values, Number) : Array.from(field.values);
}

const fixtureBytes = gunzipSync(readFileSync(FIXTURE_PATH));
const manifest = decodeManifest(fixtureBytes.buffer.slice(fixtureBytes.byteOffset, fixtureBytes.byteOffset + fixtureBytes.byteLength));

const expectedRawText = readFileSync(EXPECTED_PATH, "utf8");
const expected = JSON.parse(expectedRawText) as ExpectedFixture;
const expectedHilbertStart = extractHilbertStartExact(expectedRawText);

test("conformance: magic and layer count match small_points fixture", () => {
  assert.equal(manifest.magic, "GPQM3");
  assert.equal(manifest.layers.length, expected.layers.length);
});

test("conformance: header matches expected/small_points.json exactly", () => {
  assert.deepStrictEqual(manifest.header, expected.header);
});

test("conformance: hilbert_start matches exactly (BigInt-precise) for every layer", () => {
  assert.equal(expectedHilbertStart.length, expected.layers.length, "test bug: regex extraction miscounted layers");
  for (let i = 0; i < manifest.layers.length; i++) {
    const layer = manifest.layers[i]!;
    const got = Array.from(layer.hilbertStart);
    const want = expectedHilbertStart[i]!;
    assert.deepStrictEqual(got, want, `layer ${i} hilbert_start`);
  }
});

test("conformance: every declared field matches expected/small_points.json exactly", () => {
  for (let i = 0; i < manifest.layers.length; i++) {
    const layer = manifest.layers[i]!;
    const expectedLayer = expected.layers[i]!;
    for (const wire of manifest.header.fields) {
      const field = layer.fields.get(wire);
      assert.ok(field, `layer ${i} missing decoded field "${wire}"`);
      const got = fieldAsNumberArray(field);
      const want = expectedLayer[wire];
      assert.ok(want, `expected fixture missing field "${wire}" for layer ${i}`);
      assert.deepStrictEqual(got, want, `layer ${i} field "${wire}"`);
    }
  }
});

test("conformance: row_count field is readable via requireField", () => {
  const layer = manifest.layers[0]!;
  const rowCount = requireField(layer, "row_count", "number");
  assert.deepStrictEqual(Array.from(rowCount), expected.layers[0]!["row_count"]);
});
