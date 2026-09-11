/**
 * Guards the narrowing introduced in TASK-10: `hilbert_start` stays `bigint` (no bound
 * exists), but the other int64-declared fields (`row_start`, `byte_offset_*`, `bbox_*`,
 * `max_extent`) are structurally bounded (by row count, file size, or the order-31
 * quantization grid — see manifest.ts's module docstring) and are narrowed to `number` via
 * {@link toSafeNumber}. That narrowing must be loud, not silent, if a manifest ever
 * violates the bound it relies on.
 *
 * No real manifest carries a value this large -- a byte offset is bounded by the Parquet
 * file's own size -- so this constructs one synthetically: a minimal hand-encoded GPQM3
 * buffer whose one declared field (`byte_offset_geom`) carries a value one past
 * `Number.MAX_SAFE_INTEGER`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { decodeManifest, toSafeNumber } from "../src/index.js";

test("toSafeNumber: values within Number.MAX_SAFE_INTEGER narrow exactly", () => {
  assert.equal(toSafeNumber(0n, "x"), 0);
  assert.equal(toSafeNumber(BigInt(Number.MAX_SAFE_INTEGER), "x"), Number.MAX_SAFE_INTEGER);
  assert.equal(toSafeNumber(BigInt(Number.MIN_SAFE_INTEGER), "x"), Number.MIN_SAFE_INTEGER);
});

test("toSafeNumber: one past Number.MAX_SAFE_INTEGER throws, naming the field", () => {
  const tooBig = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
  assert.throws(
    () => toSafeNumber(tooBig, "byte_offset_geom"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /byte_offset_geom/);
      assert.match(err.message, /MAX_SAFE_INTEGER/);
      assert.match(err.message, new RegExp(String(tooBig)));
      return true;
    },
  );
});

test("toSafeNumber: one past -Number.MAX_SAFE_INTEGER also throws", () => {
  const tooNegative = BigInt(Number.MIN_SAFE_INTEGER) - 1n;
  assert.throws(() => toSafeNumber(tooNegative, "row_start"), /row_start/);
});

// --- Minimal hand-encoded GPQM3 buffer, to prove the guard fires through the real decode
// path (decodeManifest), not just at the toSafeNumber unit level. ---

/** zigzag-encode a signed delta, matching FORMAT.md's `(d << 1) ^ (d >> 63)` for values
 *  well within the 64-bit range (all synthetic values here are). */
function zigzagEncode(d: bigint): bigint {
  return d >= 0n ? d << 1n : (-d << 1n) - 1n;
}

/** LEB128-encode one unsigned varint (low 7 bits per byte, high bit set while more follow). */
function leb128Encode(v: bigint): number[] {
  const bytes: number[] = [];
  let rest = v;
  for (;;) {
    const byte = Number(rest & 0x7fn);
    rest >>= 7n;
    if (rest !== 0n) {
      bytes.push(byte | 0x80);
    } else {
      bytes.push(byte);
      break;
    }
  }
  return bytes;
}

/** Encode a full array per FORMAT.md's "Array encoding": delta, then zigzag, then LEB128. */
function encodeVarintArray(values: readonly bigint[]): Uint8Array {
  const bytes: number[] = [];
  let prev = 0n;
  for (const val of values) {
    const delta = val - prev;
    prev = val;
    bytes.push(...leb128Encode(zigzagEncode(delta)));
  }
  return Uint8Array.from(bytes);
}

/**
 * Build a minimal valid GPQM3 buffer (uncompressed — `decodeManifest` takes
 * already-decompressed bytes, same as every other test in this package) with a single
 * layer, one row group, declaring only `byte_offset_geom`, whose one value is
 * `rowStartValue`.
 */
function buildSyntheticManifest(byteOffsetGeomValue: bigint): ArrayBuffer {
  const header = { fields: ["byte_offset_geom"] };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));

  const hilbertBytes = encodeVarintArray([0n, 1n]); // n+1 = 2 values for n = 1 row group
  const fieldBytes = encodeVarintArray([byteOffsetGeomValue]); // n = 1 value

  const parts: Uint8Array[] = [];
  const pushU32 = (n: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, true);
    parts.push(b);
  };

  parts.push(new TextEncoder().encode("GPQM3\0\0\0"));
  pushU32(headerBytes.byteLength);
  parts.push(headerBytes);
  pushU32(1); // n = 1 row group
  pushU32(hilbertBytes.byteLength);
  parts.push(hilbertBytes);
  pushU32(fieldBytes.byteLength);
  parts.push(fieldBytes);

  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out.buffer;
}

test("decodeManifest: a byte_offset_geom value within Number.MAX_SAFE_INTEGER decodes fine", () => {
  const manifest = decodeManifest(buildSyntheticManifest(218_981_502n));
  const field = manifest.layers[0]!.fields.get("byte_offset_geom")!;
  assert.equal(field.representation, "number");
  assert.equal(field.values[0], 218_981_502);
});

test("decodeManifest: a byte_offset_geom value above Number.MAX_SAFE_INTEGER throws, not silently rounds", () => {
  const tooBig = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
  assert.throws(
    () => decodeManifest(buildSyntheticManifest(tooBig)),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /byte_offset_geom/);
      assert.match(err.message, /MAX_SAFE_INTEGER/);
      return true;
    },
  );
});
