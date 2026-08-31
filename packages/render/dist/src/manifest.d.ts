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
 * `byte_offset_y`, `max_extent`, `bbox_xmin/ymin/xmax/ymax`, and `byte_offset_geom` as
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
 *   - `bbox_xmin`/`bbox_ymin`/`bbox_xmax`/`bbox_ymax`, `max_extent` — these are quantized
 *     grid coordinates on the order-31 Hilbert grid (`mercator.ts`'s `SCALE = 2^31 - 1`,
 *     ~2.1e9), not byte offsets; nowhere near 2^53 either way.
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
 * `bbox_*`, `max_extent`) — never for `hilbert_start`, which has no such bound and must
 * stay `bigint`.
 *
 * Throwing here (rather than silently rounding, as `viewer/gpq.js` does) is the whole
 * point: narrowing is safe *because* these fields are bounded by row count or file size,
 * not because JS numbers can hold any int64. If a manifest ever violates that bound, a
 * loud failure here is far preferable to a quietly-corrupted byte offset downstream.
 */
export declare function toSafeNumber(v: bigint, field: string): number;
/**
 * How this reader holds a decoded field's values in memory: `"bigint"` for fields with no
 * practical bound (currently only `hilbert_start`, a 62-bit curve index), `"number"` for
 * fields FORMAT.md documents as structurally bounded — by row count, file size, or the
 * order-31 quantization grid — which this reader narrows, checking the bound at decode
 * time via {@link toSafeNumber} rather than trusting it silently.
 */
export type FieldRepresentation = "bigint" | "number";
/**
 * A decoded per-row-group array, tagged by its in-memory representation so consumers
 * narrow correctly: `representation: "bigint"` arrays hold exact values that may exceed
 * 2^53; `representation: "number"` arrays are values this reader has already checked fit.
 */
export type ManifestFieldArray = {
    readonly representation: "bigint";
    readonly values: BigInt64Array;
} | {
    readonly representation: "number";
    readonly values: Float64Array;
};
/**
 * Manifest header. `fields` is the one key GPQM3 requires (FORMAT.md); everything else is
 * producer metadata a reader must tolerate and ignore if unrecognized — including keys not
 * yet named in the spec (`layout`, `cell_order` are pre-cogp leftovers docs/FORMAT.md
 * calls out by name) — hence the index signature rather than a closed set of keys.
 */
export interface ManifestHeader {
    readonly fields: readonly string[];
    readonly order?: number;
    readonly version?: string;
    readonly row_group_size?: number;
    readonly rows?: number;
    readonly renderable_rows?: number;
    readonly parquet?: string;
    readonly kind?: "geometry";
    readonly encoding?: "geoarrow" | "wkb";
    readonly [key: string]: unknown;
}
/**
 * One LOD layer. `fields` is keyed by wire (snake_case) name because a manifest's field
 * set is declared by `header.fields` and is producer-chosen, not fixed by the format
 * (docs/FORMAT.md: "A reader must use `header.fields` rather than assuming a fixed set.")
 * — modeling it as a fixed struct would silently misrepresent that.
 */
export interface ManifestLayer {
    /** Row groups in this layer (n). */
    readonly rowGroupCount: number;
    /**
     * n+1 monotone non-decreasing 62-bit Hilbert indices, one per row group plus a
     * sentinel. Per FORMAT.md, entry `n` bounds the last row group (this layer's largest
     * Hilbert value + 1) — it is NOT the next layer's first value, since layers restart at
     * low Hilbert.
     */
    readonly hilbertStart: BigInt64Array;
    /** Per-row-group arrays named in `header.fields`, each of length n. */
    readonly fields: ReadonlyMap<string, ManifestFieldArray>;
}
export type ManifestMagic = "GPQM3" | "GPQM1";
export interface Manifest {
    readonly magic: ManifestMagic;
    readonly header: ManifestHeader;
    readonly layers: readonly ManifestLayer[];
}
/**
 * Decode an already-decompressed GPQM3 (or legacy GPQM1) manifest buffer. Pure and
 * synchronous — does no I/O. See {@link "./io.js"}'s `readManifest` for the fetch +
 * gunzip wrapper used against a URL.
 */
export declare function decodeManifest(buffer: ArrayBuffer): Manifest;
/** Look up a field by wire name, asserting it decoded at the given representation. Throws
 *  with a descriptive message if the field is absent from `header.fields` or decoded at
 *  the other representation — both indicate the manifest doesn't carry what the caller
 *  assumed. */
export declare function requireField(layer: ManifestLayer, wire: string, representation: "bigint"): BigInt64Array;
export declare function requireField(layer: ManifestLayer, wire: string, representation: "number"): Float64Array;
//# sourceMappingURL=manifest.d.ts.map