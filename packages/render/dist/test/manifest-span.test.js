/**
 * `manifest.ts`'s 0.2 field set and the one function that hides the difference between the
 * two layouts from every caller: {@link geometrySpan}.
 *
 * The point of the 0.2 change is that a reader stops caring which layout it is looking at.
 * A 0.1 GeoArrow manifest models the geometry column as two adjacent leaf chunks
 * (`byte_offset_x`/`byte_length_x` + `byte_offset_y`/`byte_length_y`), a 0.1 WKB manifest as
 * one (`byte_offset_geom`/`byte_length_geom`), and 0.2 writes the WKB shape for both. All
 * three describe ONE contiguous byte range, which is what every fetch has always used, so
 * these tests pin down that the three decode to the same `[start, end)` and that a manifest
 * carrying neither field set fails loudly rather than fetching byte 0.
 *
 * Layers are constructed as plain objects (same as view-plan.test.ts) rather than encoded to
 * GPQM3 bytes: `geometrySpan` reads decoded fields, and the byte-level decode of a declared
 * field is conformance.test.ts's and narrowing.test.ts's job.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { geometrySpan } from "../src/manifest.js";
import { decodeManifest } from "../src/index.js";
function numberField(values) {
    return { representation: "number", values: Float64Array.from(values) };
}
function layerOf(fields, rowGroupCount) {
    return {
        rowGroupCount,
        hilbertStart: BigInt64Array.from(Array.from({ length: rowGroupCount + 1 }, (_, i) => BigInt(i))),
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
test("geometrySpan: a 0.1 GeoArrow layer spans x's first byte to y's last", () => {
    // The real first two row groups of viewer/data/tx.gpqm (0.1): x then y, adjacent.
    const layer = layerOf({
        byte_offset_x: [74, 113553],
        byte_length_x: [55431, 57050],
        byte_offset_y: [55505, 170603],
        byte_length_y: [57978, 60519],
    }, 2);
    assert.deepEqual(geometrySpan(layer, 0), [74, 113483]);
    assert.deepEqual(geometrySpan(layer, 1), [113553, 231122]);
});
test("geometrySpan: the 0.2 span of a rebuilt artifact equals the 0.1 span of the same bytes", () => {
    // The whole compatibility claim, stated as a test: 0.2 records the span the 0.1 fields
    // already implied, so a reader that only knows `geometrySpan` cannot tell them apart.
    const v01 = layerOf({
        byte_offset_x: [74], byte_length_x: [55431],
        byte_offset_y: [55505], byte_length_y: [57978],
    }, 1);
    const v02 = layerOf({ byte_offset_geom: [74], byte_length_geom: [113409] }, 1);
    assert.deepEqual(geometrySpan(v01, 0), geometrySpan(v02, 0));
});
test("geometrySpan: 0.2 fields win when a manifest carries both field sets", () => {
    // Not a shape any writer produces, but a reader must be deterministic about it: the
    // single-range fields are the normative ones from 0.2 on.
    const layer = layerOf({
        byte_offset_geom: [1000], byte_length_geom: [500],
        byte_offset_x: [74], byte_length_x: [10],
        byte_offset_y: [84], byte_length_y: [10],
    }, 1);
    assert.deepEqual(geometrySpan(layer, 0), [1000, 1500]);
});
test("geometrySpan: a layer with neither field set throws, naming both", () => {
    const layer = layerOf({ row_start: [0], row_count: [10] }, 1);
    assert.throws(() => geometrySpan(layer, 0), (e) => {
        assert.ok(e instanceof Error);
        assert.match(e.message, /byte_offset_geom/);
        assert.match(e.message, /byte_offset_x/);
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
function buildManifestBytes(fields, values) {
    const zigzag = (d) => (d >= 0n ? d << 1n : (-d << 1n) - 1n);
    const leb128 = (v) => {
        const out = [];
        let rest = v;
        for (;;) {
            const byte = Number(rest & 0x7fn);
            rest >>= 7n;
            if (rest !== 0n)
                out.push(byte | 0x80);
            else {
                out.push(byte);
                break;
            }
        }
        return out;
    };
    const array = (vals) => {
        const bytes = [];
        let prev = 0n;
        for (const v of vals) {
            bytes.push(...leb128(zigzag(v - prev)));
            prev = v;
        }
        return Uint8Array.from(bytes);
    };
    const headerBytes = new TextEncoder().encode(JSON.stringify({ version: "0.2", fields }));
    const parts = [new TextEncoder().encode("GPQM3\0\0\0")];
    const pushU32 = (n) => {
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
    for (const p of parts) {
        out.set(p, at);
        at += p.byteLength;
    }
    return out.buffer;
}
test("decodeManifest: `num_values` is a known field and decodes as a number", () => {
    const manifest = decodeManifest(buildManifestBytes(["num_values"], [10000n]));
    const field = manifest.layers[0].fields.get("num_values");
    assert.equal(field.representation, "number");
    assert.equal(field.values[0], 10_000);
});
test("decodeManifest: the full 0.2 geometry field set decodes as numbers", () => {
    const fields = ["row_start", "row_count", "byte_offset_geom", "byte_length_geom", "num_values", "max_extent"];
    const manifest = decodeManifest(buildManifestBytes(fields, [0n, 10000n, 74n, 113409n, 10000n, 4096n]));
    const layer = manifest.layers[0];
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
    const manifest = decodeManifest(buildManifestBytes(["bbox_xmin"], [-13000000n]));
    const field = manifest.layers[0].fields.get("bbox_xmin");
    assert.equal(field.representation, "bigint");
    assert.equal(field.values[0], -13000000n);
});
//# sourceMappingURL=manifest-span.test.js.map