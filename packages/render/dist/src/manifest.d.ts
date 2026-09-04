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
 * One element of a Parquet schema, in hyparquet's own field naming, as manifest layout
 * 0.2's `header.parquet_schema` carries them: the geometry column's schema subtree in
 * depth-first order, copied verbatim out of the written file's footer (NOT reconstructed,
 * so nullability matches the writer's exactly). Absent keys are omitted.
 *
 * Every field is optional except `name` because this is JSON a producer wrote, not a value
 * this reader constructed: it is validated where it is USED (`hyparquet.ts`'s
 * `planManifestGeometry`, which is the only consumer and which falls back to the Parquet
 * footer rather than trusting a malformed subtree).
 */
export interface ParquetSchemaElement {
    readonly name: string;
    /** Physical type — set on leaf elements only, which is how a leaf is recognised. */
    readonly type?: string;
    readonly type_length?: number;
    readonly repetition_type?: string;
    /** Set on group elements only; the number of immediate children that follow. */
    readonly num_children?: number;
    readonly converted_type?: string;
    readonly logical_type?: unknown;
}
/**
 * Manifest header. `fields` is the one key GPQM3 requires (FORMAT.md); everything else is
 * producer metadata a reader must tolerate and ignore if unrecognized — including keys not
 * yet named in the spec (`layout`, `cell_order` are pre-cogp leftovers docs/FORMAT.md
 * calls out by name) — hence the index signature rather than a closed set of keys.
 *
 * The keys named below are the ones this reader actually reads; the four added by manifest
 * layout 0.2 (`bbox`, `geometry_types`, `codec`, `parquet_schema`) are exactly what lets it
 * synthesize the Parquet column metadata hyparquet needs and skip the footer entirely (see
 * `hyparquet.ts`). They are declared, not required: a 0.1 manifest has none of them and
 * still decodes, and the fetcher falls back to the footer for it.
 */
export interface ManifestHeader {
    readonly fields: readonly string[];
    readonly order?: number;
    /** Manifest layout version — `"0.2"` for the single-geometry-range layout, `"0.1"` (or
     *  absent) for the two-leaf one. A reader keys off `fields` and the 0.2 header keys
     *  rather than off this string, which is why nothing branches on it; it is here to be
     *  reported. */
    readonly version?: string;
    readonly row_group_size?: number;
    readonly rows?: number;
    readonly renderable_rows?: number;
    readonly parquet?: string;
    readonly kind?: "geometry";
    readonly encoding?: "geoarrow" | "wkb";
    /** `[west, south, east, north]` in lon/lat that the whole artifact covers — 0.2's
     *  replacement for reading the Parquet footer's GeoParquet `geo` bbox just to frame a
     *  camera. */
    readonly bbox?: readonly number[];
    /** GeoJSON-style geometry type names present in the artifact, e.g. `["Point"]` — 0.2's
     *  replacement for reading `geo`'s `encoding` just to learn the GeoArrow nesting depth. */
    readonly geometry_types?: readonly string[];
    /** Parquet compression codec of the geometry column chunks, e.g. `"zstd"`. Recorded
     *  rather than assumed, since the reader has to hand it to the page decoder. */
    readonly codec?: string;
    /** The geometry column's Parquet schema subtree — see {@link ParquetSchemaElement}. */
    readonly parquet_schema?: readonly ParquetSchemaElement[];
    /**
     * Present only on an artifact whose companion Parquet carries the optional
     * `vertex_err: list<uint8>` column (`cogp build --vertex-err`); absent otherwise, and
     * never `false`. The value describes the QUANTISATION, so a reader can decode the column
     * without knowing which cogp version wrote it — `{"encoding": "log2x8", "units": "grid"}`
     * is the only form written so far, and docs/FORMAT.md is explicit that a reader which
     * does not recognise the `encoding` string must not interpret the column.
     *
     * When this is present, every layer's `fields` also carries `byte_length_verr` — see
     * {@link vertexErrSpan}.
     */
    readonly vertex_err?: {
        readonly encoding?: string;
        readonly units?: string;
    };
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
/** Half-open byte range `[start, end)` of one row group's geometry column group. */
export type GeometrySpan = readonly [start: number, end: number];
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
export declare function geometrySpan(layer: ManifestLayer, i: number): GeometrySpan;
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
export declare function vertexErrSpan(layer: ManifestLayer, i: number): GeometrySpan | undefined;
//# sourceMappingURL=manifest.d.ts.map