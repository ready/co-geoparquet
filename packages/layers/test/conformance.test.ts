/**
 * Cross-language conformance check: decode every `conformance/fixtures/*.gpqm` and compare
 * against its `conformance/expected/<name>.json`, the ground truth both the Python
 * (`~/co-geoparquet/packages/write`) and TypeScript implementations are checked against.
 *
 * The fixture set is enumerated, not listed: `conformance/generate.py` adds a fixture per
 * artifact kind co-geoparquet can write (default-encoding points, WKB points,
 * points carrying the opt-in `lod_level` column, `kind: "geometry"` polygons with
 * `max_extent`), and each declares its own `header.fields`. Nothing here may assume a field set
 * — the arrays compared per layer come from that fixture's own `header.fields`, exactly as
 * docs/FORMAT.md requires of any reader.
 *
 * hilbert_start values in a fixture can exceed 2^53 (see hilbert-precision.test.ts), so
 * this deliberately does NOT rely on `JSON.parse` for those — a plain `JSON.parse` of the
 * expected file would itself silently round the large hilbert_start values to the nearest
 * representable double, which would make this test pass even if the decoder truncated
 * precision the exact same (wrong) way. Instead hilbert_start digit strings are pulled
 * straight out of the raw file text with a regex and parsed with `BigInt`, so the
 * comparison is exact both ways.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { decodeManifest, requireField, planView } from "../src/index.js";
import type { Manifest, ManifestFieldArray } from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "../../../.."); // dist/test -> render -> packages -> co-geoparquet
const FIXTURE_DIR = path.join(REPO_ROOT, "conformance/fixtures");
const EXPECTED_DIR = path.join(REPO_ROOT, "conformance/expected");

interface ExpectedLayer {
  readonly hilbert_start: number[];
  readonly [wireField: string]: number[];
}

interface ExpectedFixture {
  readonly views?: readonly { bbox: readonly [number, number, number, number]; budget: number; level: number }[];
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

interface Case {
  readonly name: string;
  readonly manifest: Manifest;
  readonly expected: ExpectedFixture;
  readonly expectedHilbertStart: readonly bigint[][];
}

function loadCase(name: string): Case {
  const bytes = gunzipSync(readFileSync(path.join(FIXTURE_DIR, `${name}.gpqm`)));
  const manifest = decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const rawText = readFileSync(path.join(EXPECTED_DIR, `${name}.json`), "utf8");
  return {
    name,
    manifest,
    expected: JSON.parse(rawText) as ExpectedFixture,
    expectedHilbertStart: extractHilbertStartExact(rawText),
  };
}

const NAMES = readdirSync(FIXTURE_DIR)
  .filter((f) => f.endsWith(".gpqm"))
  .map((f) => f.slice(0, -".gpqm".length))
  .sort();
const CASES = NAMES.map(loadCase);

test("conformance: the fixture directory is not empty", () => {
  assert.ok(CASES.length > 0, `no .gpqm fixtures found in ${FIXTURE_DIR}`);
});

for (const { name, manifest, expected, expectedHilbertStart } of CASES) {
  for (const view of expected.views ?? []) {
    test(`conformance [${name}]: viewport ${view.bbox} at row budget ${view.budget}`, () => {
      assert.equal(planView(manifest, view.bbox, view.budget).level, view.level);
    });
  }

  test(`conformance [${name}]: magic and layer count match the fixture`, () => {
    assert.equal(manifest.magic, "GPQM3");
    assert.equal(manifest.layers.length, expected.layers.length);
  });

  test(`conformance [${name}]: header matches expected/${name}.json exactly`, () => {
    assert.deepStrictEqual(manifest.header, expected.header);
  });

  test(`conformance [${name}]: hilbert_start matches exactly (BigInt-precise) for every layer`, () => {
    assert.equal(expectedHilbertStart.length, expected.layers.length, "test bug: regex extraction miscounted layers");
    for (let i = 0; i < manifest.layers.length; i++) {
      const layer = manifest.layers[i]!;
      const got = Array.from(layer.hilbertStart);
      const want = expectedHilbertStart[i]!;
      assert.deepStrictEqual(got, want, `layer ${i} hilbert_start`);
    }
  });

  test(`conformance [${name}]: every declared field matches expected/${name}.json exactly`, () => {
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

  test(`conformance [${name}]: row_count field is readable via requireField`, () => {
    const layer = manifest.layers[0]!;
    const rowCount = requireField(layer, "row_count", "number");
    assert.deepStrictEqual(Array.from(rowCount), expected.layers[0]!["row_count"]);
  });
}
