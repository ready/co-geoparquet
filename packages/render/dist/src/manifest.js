/**
 * GPQM3 manifest decoder.
 *
 * Port of `viewer/gpq.js` (frozen reference, geoparquet-tiling repo) `readManifest`'s
 * decode half. Deliberately factored apart from fetching (see io.ts): `decodeManifest`
 * takes an already-decompressed ArrayBuffer and is synchronous and pure, so it can be unit
 * tested directly against fixture bytes without a network shim. `readManifest` in io.ts
 * layers the fetch + gzip decompression on top for real use.
 *
 * ## 64-bit fields: spec vs. reference implementation vs. this port
 *
 * docs/FORMAT.md's "Types" table declares `hilbert_start`, `row_start`, `byte_offset_x`,
 * `byte_offset_y`, `max_extent`, and `byte_offset_geom` as
 * int64 on the wire — i.e. capable of exceeding 2^53, where JS `number` starts losing
 * integer precision. `viewer/gpq.js`'s `decodeVarints(dv, pos, count, asBigInt)` is only
 * ever called with `asBigInt = true` for `hilbert_start`; every other field — including
 * the int64-width ones — is narrowed to a `Float64Array` with no bounds check, in both the
 * modern varint path and the legacy fixed-width path (`Number(dv.getBigInt64(...))`).
 *
 * TASK-8 followed the spec literally and kept every int64 field as `bigint`. Measured
 * against a real production manifest (`data/layout_A.gpqm`), that turned out to be
 * overcautious for all but one field: `hilbert_start` reaches 1,004,371,293,868,874,241 —
 * ~111x past 2^53, a genuine 62-bit curve index with no structural bound, so it must stay
 * `bigint`. Every other int64-declared field is structurally bounded by something other
 * than the wire width, and this port now narrows each to `number`:
 *
 *   - `row_start` — bounded by total row count (max observed 10,060,000).
 *   - `byte_offset_x`, `byte_offset_y`, `byte_offset_geom` — bounded by Parquet file size
 *     (max observed 218,981,502); a byte offset would need a >9 PB file to reach 2^53.
 *   - `max_extent` — a quantized extent on the order-31 Hilbert grid (`mercator.ts`'s
 *     `SCALE = 2^31 - 1`, ~2.1e9), not a byte offset; nowhere near 2^53 either way.
 *   - `num_values` (0.2) — a Parquet leaf chunk's value count, bounded by `row_count`
 *     times the vertices per feature; int32 on the wire in the first place.
 *
 * This narrowing follows FORMAT.md's reader-guidance paragraph in "Types" (added alongside
 * this change) — but unlike `gpq.js`, it *checks*: `toSafeNumber` below throws rather than
 * silently rounding if a value ever does exceed `Number.MAX_SAFE_INTEGER`. The wire format
 * is unchanged (every field above is still int64 on disk, per the Types table); only how a
 * reader is allowed to hold the decoded value differs. See TASK-8 (initial bigint port)
 * and TASK-10 (this narrowing pass) reports for the full history.
 */
/**
 * Assert that a decoded int64 value actually fits in a JS `number` without losing
 * precision, and return it narrowed. Used only at narrowing sites for fields FORMAT.md's
 * "Types" section documents as structurally bounded (`row_start`, byte offsets/lengths,
 * `num_values`, `max_extent`) — never for `hilbert_start`, which has no such bound and must
 * stay `bigint`.
 *
 * Throwing here (rather than silently rounding, as `viewer/gpq.js` does) is the whole
 * point: narrowing is safe *because* these fields are bounded by row count or file size,
 * not because JS numbers can hold any int64. If a manifest ever violates that bound, a
 * loud failure here is far preferable to a quietly-corrupted byte offset downstream.
 */
export function toSafeNumber(v, field) {
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
        throw new Error(`gpqm: field "${field}" value ${v} exceeds Number.MAX_SAFE_INTEGER (${Number.MAX_SAFE_INTEGER}); ` +
            "this field is documented as structurally bounded (docs/FORMAT.md 'Types') but this " +
            "manifest violates that bound and cannot be safely narrowed to a JS number");
    }
    return Number(v);
}
const MAGIC = "GPQM3\0\0\0";
const LEGACY_MAGIC = "GPQM1\0\0\0";
// Every field named in docs/FORMAT.md's Types table, plus its camelCase JS name, its
// GPQM1 fixed-width wire size, and the in-memory representation this reader chooses for
// it. A field not in this table (future format extension) falls back to int64/bigint in
// `fieldSpecFor` below — bigint never loses precision, so that's the safe default when
// a field's structural bound is unknown.
//
// The first six entries are load-bearing IN THAT ORDER: `LEGACY_DEFAULT_FIELDS` below is
// their prefix, which is the field set a GPQM1 manifest with no `header.fields` implies.
//
// `byte_offset_x`/`byte_length_x`/`byte_offset_y`/`byte_length_y` are kept for legacy
// decode only. Manifest layout 0.2 writes ONE geometry range for both encodings
// (`byte_offset_geom`/`byte_length_geom`, previously WKB-only) plus `num_values`, the
// Parquet `num_values` of each geometry leaf chunk — see {@link geometrySpan}, which is how
// a reader consumes either layout without branching, and `hyparquet.ts`, which needs
// `num_values` to split the two GeoArrow leaves inside one range without the footer.
// `bbox_xmin`/`bbox_ymin`/`bbox_xmax`/`bbox_ymax` were declared here and by `format.py`
// and written by NOTHING, in any version; 0.2 drops them from both. A manifest that
// declares one anyway still decodes, at `fieldSpecFor`'s safe bigint default.
const KNOWN_FIELDS = [
    { wire: "row_start", camel: "rowStart", wireWidth: "int64", representation: "number" },
    { wire: "byte_offset_x", camel: "byteOffsetX", wireWidth: "int64", representation: "number" },
    { wire: "byte_length_x", camel: "byteLengthX", wireWidth: "int32", representation: "number" },
    { wire: "byte_offset_y", camel: "byteOffsetY", wireWidth: "int64", representation: "number" },
    { wire: "byte_length_y", camel: "byteLengthY", wireWidth: "int32", representation: "number" },
    { wire: "row_count", camel: "rowCount", wireWidth: "int32", representation: "number" },
    { wire: "byte_offset_geom", camel: "byteOffsetGeom", wireWidth: "int64", representation: "number" },
    { wire: "byte_length_geom", camel: "byteLengthGeom", wireWidth: "int32", representation: "number" },
    // Optional (written only with `vertex_err=True`): byte length of the `vertex_err` chunk that sits
    // immediately before the geometry span, so its offset is `byte_offset_geom - byte_length_verr`.
    { wire: "byte_length_verr", camel: "byteLengthVerr", wireWidth: "int32", representation: "number" },
    { wire: "num_values", camel: "numValues", wireWidth: "int32", representation: "number" },
    { wire: "max_extent", camel: "maxExtent", wireWidth: "int64", representation: "number" },
];
const FIELD_BY_WIRE = new Map(KNOWN_FIELDS.map((f) => [f.wire, f]));
// Field set written by cogp 0.1 when a manifest's header omits `fields` entirely — only
// legitimate for legacy (GPQM1) manifests; GPQM3 requires `header.fields` (FORMAT.md).
const LEGACY_DEFAULT_FIELDS = KNOWN_FIELDS.slice(0, 6).map((f) => f.wire);
function snakeToCamel(wire) {
    return wire.replace(/_([a-z0-9])/g, (_m, c) => c.toUpperCase());
}
function fieldSpecFor(wire) {
    return (FIELD_BY_WIRE.get(wire) ?? {
        wire,
        camel: snakeToCamel(wire),
        wireWidth: "int64",
        representation: "bigint",
    });
}
/** LEB128 of zigzagged first-order deltas, narrowed to bigint (exact for any int64 value). */
function decodeVarintsBigInt(view, pos, count) {
    const out = new BigInt64Array(count);
    let acc = 0n;
    let p = pos;
    for (let i = 0; i < count; i++) {
        let v = 0n;
        let shift = 0n;
        for (;;) {
            const b = view.getUint8(p);
            p += 1;
            v |= BigInt(b & 0x7f) << shift;
            if ((b & 0x80) === 0)
                break;
            shift += 7n;
        }
        acc += (v >> 1n) ^ -(v & 1n);
        out[i] = acc;
    }
    return out;
}
/**
 * Same decode as {@link decodeVarintsBigInt}, but each accumulated value is narrowed via
 * {@link toSafeNumber} rather than a bare `Number(...)` — safe for fields FORMAT.md
 * documents as structurally bounded, and loud (throws) rather than silently wrong if a
 * real manifest ever violates that bound.
 */
function decodeVarintsNumber(view, pos, count, field) {
    const out = new Float64Array(count);
    let acc = 0n;
    let p = pos;
    for (let i = 0; i < count; i++) {
        let v = 0n;
        let shift = 0n;
        for (;;) {
            const b = view.getUint8(p);
            p += 1;
            v |= BigInt(b & 0x7f) << shift;
            if ((b & 0x80) === 0)
                break;
            shift += 7n;
        }
        acc += (v >> 1n) ^ -(v & 1n);
        out[i] = toSafeNumber(acc, field);
    }
    return out;
}
function decodeField(view, pos, count, spec) {
    return spec.representation === "bigint"
        ? { representation: "bigint", values: decodeVarintsBigInt(view, pos, count) }
        : { representation: "number", values: decodeVarintsNumber(view, pos, count, spec.wire) };
}
function readMagic(bytes) {
    let s = "";
    for (let i = 0; i < 8; i++) {
        // Non-null: loop bound is fixed at 8 and callers guarantee byteLength >= 8.
        s += String.fromCharCode(bytes[i]);
    }
    return s;
}
function isStringArray(v) {
    return Array.isArray(v) && v.every((x) => typeof x === "string");
}
/**
 * Decode an already-decompressed GPQM3 (or legacy GPQM1) manifest buffer. Pure and
 * synchronous — does no I/O. See {@link "./io.js"}'s `readManifest` for the fetch +
 * gunzip wrapper used against a URL.
 */
export function decodeManifest(buffer) {
    if (buffer.byteLength < 12) {
        throw new Error("gpqm: buffer too short to contain a magic + header length");
    }
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const magicStr = readMagic(bytes);
    if (magicStr !== MAGIC && magicStr !== LEGACY_MAGIC) {
        throw new Error(`gpqm: not a gpqm manifest (bad magic ${JSON.stringify(magicStr)})`);
    }
    const legacy = magicStr === LEGACY_MAGIC;
    const magic = legacy ? "GPQM1" : "GPQM3";
    const hdrLen = view.getUint32(8, true);
    const headerJson = new TextDecoder().decode(bytes.subarray(12, 12 + hdrLen));
    const parsedHeader = JSON.parse(headerJson);
    if (typeof parsedHeader !== "object" || parsedHeader === null) {
        throw new Error("gpqm: header is not a JSON object");
    }
    const headerRecord = parsedHeader;
    const declaredFields = headerRecord["fields"];
    const fieldNames = isStringArray(declaredFields)
        ? declaredFields
        : legacy
            ? LEGACY_DEFAULT_FIELDS
            : (() => {
                throw new Error("gpqm: header.fields is required and must be a string array");
            })();
    const header = { ...headerRecord, fields: fieldNames };
    let pos = 12 + hdrLen;
    const layers = [];
    while (pos < buffer.byteLength) {
        const n = view.getUint32(pos, true);
        pos += 4;
        let hilbertStart;
        const fields = new Map();
        if (legacy) {
            hilbertStart = new BigInt64Array(n + 1);
            for (let i = 0; i <= n; i++) {
                hilbertStart[i] = view.getBigInt64(pos, true);
                pos += 8;
            }
            for (const wire of fieldNames) {
                const spec = fieldSpecFor(wire);
                if (spec.wireWidth === "int64") {
                    if (spec.representation === "bigint") {
                        const values = new BigInt64Array(n);
                        for (let i = 0; i < n; i++) {
                            values[i] = view.getBigInt64(pos, true);
                            pos += 8;
                        }
                        fields.set(wire, { representation: "bigint", values });
                    }
                    else {
                        const values = new Float64Array(n);
                        for (let i = 0; i < n; i++) {
                            values[i] = toSafeNumber(view.getBigInt64(pos, true), wire);
                            pos += 8;
                        }
                        fields.set(wire, { representation: "number", values });
                    }
                }
                else {
                    // wireWidth "int32": a true 32-bit value always fits `number` exactly, so no
                    // narrowing check is needed (and no known int32 field asks for "bigint").
                    const values = new Float64Array(n);
                    for (let i = 0; i < n; i++) {
                        values[i] = view.getInt32(pos, true);
                        pos += 4;
                    }
                    fields.set(wire, { representation: "number", values });
                }
            }
        }
        else {
            let blen = view.getUint32(pos, true);
            pos += 4;
            const arrayStart = pos;
            hilbertStart = decodeVarintsBigInt(view, arrayStart, n + 1);
            // Advance by the declared byte length, not the decode loop's own bookkeeping — blen
            // is the wire contract (FORMAT.md); trusting it (rather than recomputing) is also
            // what lets a reader skip an array whose contents it doesn't need to decode.
            pos = arrayStart + blen;
            for (const wire of fieldNames) {
                blen = view.getUint32(pos, true);
                pos += 4;
                const spec = fieldSpecFor(wire);
                const fieldStart = pos;
                fields.set(wire, decodeField(view, fieldStart, n, spec));
                pos = fieldStart + blen;
            }
        }
        layers.push({ rowGroupCount: n, hilbertStart, fields });
    }
    return { magic, header, layers };
}
export function requireField(layer, wire, representation) {
    const field = layer.fields.get(wire);
    if (!field) {
        throw new Error(`gpqm: layer has no field "${wire}" (header.fields did not declare it)`);
    }
    if (field.representation !== representation) {
        throw new Error(`gpqm: field "${wire}" is ${field.representation}, not ${representation}`);
    }
    return field.values;
}
/** Read one number out of a declared field, or `undefined` if the manifest does not
 *  declare it. Unlike {@link requireField} this is a probe, not an assertion: the two
 *  geometry layouts are alternatives, so "absent" is an expected answer. */
function optionalNumberAt(layer, wire, i) {
    const field = layer.fields.get(wire);
    if (!field)
        return undefined;
    const value = field.values[i];
    if (value === undefined) {
        throw new Error(`gpqm: row group ${i} is out of range for field "${wire}" (this layer has ` +
            `${layer.rowGroupCount} row groups)`);
    }
    return typeof value === "bigint" ? toSafeNumber(value, wire) : value;
}
/**
 * The `[start, end)` byte range of row group `i`'s GEOMETRY column group, from whichever
 * field set this manifest happens to declare.
 *
 * One function rather than two code paths because there was never more than one fetch. A
 * 0.1 GeoArrow manifest describes the geometry column as two leaf chunks and a 0.1 WKB
 * manifest as one, but cogp writes the GeoArrow `x` and `y` leaves ADJACENTLY inside every
 * row group, so a reader has always fetched `[byte_offset_x, byte_offset_y + byte_length_y)`
 * as a single range — the two-field layout described a range it never used separately.
 * Manifest layout 0.2 therefore writes the single-range form
 * (`byte_offset_geom`/`byte_length_geom`) for both encodings, and this function returns the
 * same answer for all three shapes.
 *
 * Preference order is 0.2 first: if a manifest somehow carries both field sets, the
 * single-range fields are the normative ones from 0.2 on.
 *
 * Throws rather than returning a sentinel when neither field set is declared. A manifest
 * with no addressable geometry cannot be read at all, and the alternative — `NaN`, or a
 * `[0, 0)` span — turns into a range request for the wrong bytes and a decode failure whose
 * message says nothing about the manifest.
 */
export function geometrySpan(layer, i) {
    const geomOffset = optionalNumberAt(layer, "byte_offset_geom", i);
    const geomLength = optionalNumberAt(layer, "byte_length_geom", i);
    if (geomOffset !== undefined && geomLength !== undefined) {
        return [geomOffset, geomOffset + geomLength];
    }
    const xOffset = optionalNumberAt(layer, "byte_offset_x", i);
    const yOffset = optionalNumberAt(layer, "byte_offset_y", i);
    const yLength = optionalNumberAt(layer, "byte_length_y", i);
    if (xOffset !== undefined && yOffset !== undefined && yLength !== undefined) {
        return [xOffset, yOffset + yLength];
    }
    throw new Error("gpqm: this layer declares no geometry byte range — expected either " +
        '"byte_offset_geom" + "byte_length_geom" (manifest layout 0.2, and 0.1 WKB) or ' +
        '"byte_offset_x" + "byte_offset_y" + "byte_length_y" (0.1 GeoArrow). Declared: ' +
        `[${[...layer.fields.keys()].join(", ")}]`);
}
/**
 * The `[start, end)` byte range of row group `i`'s `vertex_err` column chunk, or
 * `undefined` when this layer does not declare one -- which is the normal case: the column
 * is opt-in (`cogp build --vertex-err`) and most artifacts have none.
 *
 * The manifest stores only a LENGTH, because the column is written immediately before
 * `geometry` and so its chunk ends exactly where the geometry span begins
 * (docs/FORMAT.md's "`vertex_err`", which the writer asserts per row group rather than
 * assuming). That adjacency is the whole point: one range
 *
 *     [byte_offset_geom - byte_length_verr, byte_offset_geom + byte_length_geom)
 *
 * fetches the geometry and its per-vertex errors together, so asking for the column costs a
 * WIDER request rather than a second one.
 *
 * Derived from {@link geometrySpan}'s start rather than from `byte_offset_geom` directly, so
 * it is right for whichever field set the manifest declares -- including the 0.1 GeoArrow
 * two-leaf layout, in the (currently impossible) case a producer combined the two.
 */
export function vertexErrSpan(layer, i) {
    const length = optionalNumberAt(layer, "byte_length_verr", i);
    if (length === undefined || !(length > 0))
        return undefined;
    const [geomStart] = geometrySpan(layer, i);
    return [geomStart - length, geomStart];
}
//# sourceMappingURL=manifest.js.map