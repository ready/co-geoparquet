/**
 * `manifest.ts`'s field set and the one function every caller goes through to get a row
 * group's bytes: {@link geometrySpan}.
 *
 * One contiguous range per row group serves both encodings: the writer places a GeoArrow
 * column's `x` and `y` leaf chunks adjacently, and a WKB column is a single binary leaf. So
 * these tests pin that the range is derived correctly and that a manifest declaring none
 * fails loudly rather than fetching byte 0.
 *
 * Layers are constructed as plain objects (same as view-plan.test.ts) rather than encoded to
 * GPQM3 bytes: `geometrySpan` reads decoded fields, and the byte-level decode of a declared
 * field is conformance.test.ts's and narrowing.test.ts's job.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { geometrySpan } from "../src/manifest.js";
import type { ManifestFieldArray, ManifestLayer } from "../src/manifest.js";
import { decodeManifest } from "../src/index.js";

function numberField(values: readonly number[]): ManifestFieldArray {
  return { representation: "number", values: Float64Array.from(values) };
}

function layerOf(fields: Record<string, readonly number[]>, rowGroupCount: number): ManifestLayer {
  return {
    rowGroupCount,
    hilbertStart: BigInt64Array.from(
      Array.from({ length: rowGroupCount + 1 }, (_, i) => BigInt(i)),
    ),
    fields: new Map(Object.entries(fields).map(([k, v]) => [k, numberField(v)])),
  };
}

test("geometrySpan: a 0.2 layer reads byte_offset_geom .. +byte_length_geom", () => {
  const layer = layerOf({
    byte_offset_geom: [74, 113553],
    byte_length_geom: [113409, 117569],
  }, 2);
  assert.deepEqual(geometrySpan(layer, 0), [74, 113483]);
  assert.deepEqual(geometrySpan(layer, 1), [113553, 231122]);
});

test("geometrySpan: a layer declaring no geometry range throws, naming what it wanted", () => {
  const layer = layerOf({ row_start: [0], row_count: [10] }, 1);
  assert.throws(() => geometrySpan(layer, 0), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /byte_offset_geom/);
    // The declared field list is in the message, so a caller can see what it did carry.
    assert.match(e.message, /row_start/);
    return true;
  });
});

test("geometrySpan: an out-of-range row group index throws rather than returning NaN", () => {
  const layer = layerOf({ byte_offset_geom: [74], byte_length_geom: [100] }, 1);
  assert.throws(() => geometrySpan(layer, 1), /row group 1/);
});

// ---- the field table ------------------------------------------------------------------

/** Hand-encode a GPQM3 buffer declaring `fields`, one row group, one value per field.
 *  Same encoding helpers as narrowing.test.ts, kept local for the same reason. */
function buildManifestBytes(fields: readonly string[], values: readonly bigint[]): ArrayBuffer {
  const zigzag = (d: bigint): bigint => (d >= 0n ? d << 1n : (-d << 1n) - 1n);
  const leb128 = (v: bigint): number[] => {
    const out: number[] = [];
    let rest = v;
    for (;;) {
      const byte = Number(rest & 0x7fn);
      rest >>= 7n;
      if (rest !== 0n) out.push(byte | 0x80);
      else { out.push(byte); break; }
    }
    return out;
  };
  const array = (vals: readonly bigint[]): Uint8Array => {
    const bytes: number[] = [];
    let prev = 0n;
    for (const v of vals) { bytes.push(...leb128(zigzag(v - prev))); prev = v; }
    return Uint8Array.from(bytes);
  };

  const headerBytes = new TextEncoder().encode(JSON.stringify({ version: "0.2", fields }));
  const parts: Uint8Array[] = [new TextEncoder().encode("GPQM3\0\0\0")];
  const pushU32 = (n: number): void => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, true);
    parts.push(b);
  };
  pushU32(headerBytes.byteLength);
  parts.push(headerBytes);
  pushU32(1);
  const hilbert = array([0n, 1n]);
  pushU32(hilbert.byteLength);
  parts.push(hilbert);
  for (const value of values) {
    const encoded = array([value]);
    pushU32(encoded.byteLength);
    parts.push(encoded);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out.buffer;
}

test("decodeManifest: `num_values` is a known field and decodes as a number", () => {
  const manifest = decodeManifest(buildManifestBytes(["num_values"], [10_000n]));
  const field = manifest.layers[0]!.fields.get("num_values")!;
  assert.equal(field.representation, "number");
  assert.equal(field.values[0], 10_000);
});

test("decodeManifest: the full 0.2 geometry field set decodes as numbers", () => {
  const fields = ["row_start", "row_count", "byte_offset_geom", "byte_length_geom", "num_values", "max_extent"];
  const manifest = decodeManifest(buildManifestBytes(fields, [0n, 10_000n, 74n, 113_409n, 10_000n, 4_096n]));
  const layer = manifest.layers[0]!;
  for (const wire of fields) {
    const field = layer.fields.get(wire);
    assert.ok(field, `missing ${wire}`);
    assert.equal(field.representation, "number", wire);
  }
  assert.equal(manifest.header.version, "0.2");
});

test("decodeManifest: `bbox_*` is no longer a known field, so it falls back to bigint", () => {
  // Removed from the table because nothing ever wrote it (see the 0.2 design). A manifest
  // that declares it anyway must still decode -- an unknown field is not an error, it is
  // read at the safe default representation.
  const manifest = decodeManifest(buildManifestBytes(["bbox_xmin"], [-13_000_000n]));
  const field = manifest.layers[0]!.fields.get("bbox_xmin")!;
  assert.equal(field.representation, "bigint");
  assert.equal(field.values[0], -13_000_000n);
});
