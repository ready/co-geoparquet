/**
 * GPQM3 manifest decoder.
 *
 * Deliberately factored apart from fetching (see io.ts): `decodeManifest` takes an
 * already-decompressed ArrayBuffer and is synchronous and pure, so it can be unit tested
 * directly against fixture bytes without a network shim. `readManifest` in io.ts layers the
 * fetch + gzip decompression on top for real use.
 *
 * ## 64-bit fields: what the wire declares vs. how this reader holds them
 *
 * docs/FORMAT.md's "Types" table declares `hilbert_start`, `row_start`, `max_extent` and
 * `byte_offset_geom` as int64 on the wire — i.e. capable of exceeding 2^53, where JS
 * `number` starts losing integer precision. Only one of them needs a `bigint` in memory.
 *
 * `hilbert_start` is a genuine 62-bit curve index with no structural bound — real values run
 * two orders of magnitude past 2^53 — so it must stay `bigint`. Every other int64-declared
 * field is structurally bounded by something other than the wire width, and this reader
 * narrows each to `number`:
 *
 *   - `row_start` — bounded by the artifact's total row count.
 *   - `byte_offset_geom` — bounded by Parquet file size; a byte offset would need a
 *     >9 PB file to reach 2^53.
 *   - `max_extent` — a quantized extent on the order-31 Hilbert grid (`mercator.ts`'s
 *     `SCALE = 2^31 - 1`, ~2.1e9), not a byte offset; nowhere near 2^53 either way.
 *   - `num_values` — a Parquet leaf chunk's value count, bounded by `row_count`
 *     times the vertices per feature; int32 on the wire in the first place.
 *
 * This narrowing follows FORMAT.md's reader-guidance paragraph in "Types" — and it *checks*:
 * `toSafeNumber` below throws rather than silently rounding if a value ever does exceed
 * `Number.MAX_SAFE_INTEGER`. The wire format is untouched (every field above is still int64
 * on disk, per the Types table); only how a reader is allowed to hold the decoded value
 * differs.
 */

/**
 * Assert that a decoded int64 value actually fits in a JS `number` without losing
 * precision, and return it narrowed. Used only at narrowing sites for fields FORMAT.md's
 * "Types" section documents as structurally bounded (`row_start`, byte offsets/lengths,
 * `num_values`, `max_extent`) — never for `hilbert_start`, which has no such bound and must
 * stay `bigint`.
 *
 * Throwing here, rather than silently rounding, is the whole point: narrowing is safe
 * *because* these fields are bounded by row count or file size,
 * not because JS numbers can hold any int64. If a manifest ever violates that bound, a
 * loud failure here is far preferable to a quietly-corrupted byte offset downstream.
 */
export function toSafeNumber(v: bigint, field: string): number {
  if (
    v > BigInt(Number.MAX_SAFE_INTEGER) ||
    v < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw new Error(
      `gpqm: field "${field}" value ${v} exceeds Number.MAX_SAFE_INTEGER (${Number.MAX_SAFE_INTEGER}); ` +
        'the format documents this field as structurally bounded, but this ' +
        'manifest violates that bound and cannot be safely narrowed to a JS number'
    )
  }
  return Number(v)
}

const MAGIC = 'GPQM3\0\0\0'

/**
 * Declared wire width of a manifest field, per docs/FORMAT.md's "Types" table. It says how
 * wide the value is once the varint stream is decoded and narrowed, and is deliberately
 * *not* what decides in-memory representation; see {@link FieldRepresentation} for that.
 */
type WireWidth = 'int32' | 'int64'

/**
 * How this reader holds a decoded field's values in memory: `"bigint"` for fields with no
 * practical bound (currently only `hilbert_start`, a 62-bit curve index), `"number"` for
 * fields FORMAT.md documents as structurally bounded — by row count, file size, or the
 * order-31 quantization grid — which this reader narrows, checking the bound at decode
 * time via {@link toSafeNumber} rather than trusting it silently.
 */
export type FieldRepresentation = 'bigint' | 'number'

/**
 * A decoded per-row-group array, tagged by its in-memory representation so consumers
 * narrow correctly: `representation: "bigint"` arrays hold exact values that may exceed
 * 2^53; `representation: "number"` arrays are values this reader has already checked fit.
 */
export type ManifestFieldArray =
  | { readonly representation: 'bigint'; readonly values: BigInt64Array }
  | { readonly representation: 'number'; readonly values: Float64Array }

interface FieldSpec {
  readonly wire: string
  readonly wireWidth: WireWidth
  readonly representation: FieldRepresentation
}

// Every field named in the format's Types table, with its wire width and the in-memory
// representation this reader chooses for it. A
// field not in this table (a future format extension) falls back to int64/bigint in
// `fieldSpecFor` below — bigint never loses precision, so that is the safe default when a
// field's structural bound is unknown.
//
// One geometry range serves both encodings (`byte_offset_geom`/`byte_length_geom`) plus
// `num_values`, the Parquet `num_values` of each geometry leaf chunk — see
// {@link geometrySpan}. Readers that read through a Parquet footer (this package's do)
// address row groups by index and need neither.
const KNOWN_FIELDS: readonly FieldSpec[] = [
  { wire: 'row_start', wireWidth: 'int64', representation: 'number' },
  { wire: 'row_count', wireWidth: 'int32', representation: 'number' },
  { wire: 'byte_offset_geom', wireWidth: 'int64', representation: 'number' },
  { wire: 'byte_length_geom', wireWidth: 'int32', representation: 'number' },
  // Optional (written only with `vertex_err=True`): byte length of the `vertex_err` chunk that sits
  // immediately before the geometry span, so its offset is `byte_offset_geom - byte_length_verr`.
  { wire: 'byte_length_verr', wireWidth: 'int32', representation: 'number' },
  { wire: 'num_values', wireWidth: 'int32', representation: 'number' },
  { wire: 'max_extent', wireWidth: 'int64', representation: 'number' }
]
const FIELD_BY_WIRE = new Map(KNOWN_FIELDS.map((f) => [f.wire, f] as const))

function fieldSpecFor(wire: string): FieldSpec {
  const known = FIELD_BY_WIRE.get(wire)
  if (known !== undefined) return known
  // The indexed attribute fields cannot be enumerated in `KNOWN_FIELDS` -- there is one pair
  // per addressed column and the count is per artifact -- so their widths are matched rather
  // than looked up. Offsets are int64 and lengths int32, per docs/FORMAT.md's Types table.
  if (/^byte_offset_attr\d+$/.test(wire)) {
    return { wire, wireWidth: 'int64', representation: 'number' }
  }
  if (/^byte_length_attr\d+$/.test(wire)) {
    return { wire, wireWidth: 'int32', representation: 'number' }
  }
  return { wire, wireWidth: 'int64', representation: 'bigint' }
}

/**
 * One element of a Parquet schema, in Parquet thrift field naming, as manifest layout
 * 0.2's `header.parquet_schema` carries them: the geometry column's schema subtree in
 * depth-first order, copied verbatim out of the written file's footer (NOT reconstructed,
 * so nullability matches the writer's exactly). Absent keys are omitted.
 *
 * Every field is optional except `name` because this is JSON a producer wrote, not a value
 * this reader constructed: it is validated where it is USED (`layer-support.ts` reads the
 * geometry column's encoding from it when the header has no `encoding` key, and refuses a
 * subtree not shaped like a GeoArrow one).
 */
export interface ParquetSchemaElement {
  readonly name: string
  /** Physical type — set on leaf elements only, which is how a leaf is recognised. */
  readonly type?: string
  readonly type_length?: number
  readonly repetition_type?: string
  /** Set on group elements only; the number of immediate children that follow. */
  readonly num_children?: number
  readonly converted_type?: string
  readonly logical_type?: unknown
}

/**
 * Manifest header. `fields` is the one key GPQM3 requires (FORMAT.md); everything else is
 * producer metadata a reader must tolerate and ignore if unrecognized — including keys not
 * yet named in the spec, and the keys docs/FORMAT.md names explicitly as ignorable
 * (`layout`, `cell_order`) — hence the index signature rather than a closed set of keys.
 *
 * The keys named below are the ones this reader actually reads. `footer` and
 * `parquet_bytes` are what let it skip the Parquet file's own footer (see
 * `parquetReader.ts`); they are declared, not required: a manifest carrying neither still
 * decodes, and the reader falls back to the file's footer for it.
 */
export interface ManifestHeader {
  readonly fields: readonly string[]
  readonly order?: number
  /** Manifest layout version — `"0.2"` for the single-geometry-range layout every current
   *  producer writes. A reader keys off `fields` and the 0.2 header keys rather than off
   *  this string, which is why nothing branches on it; it is here to be reported. */
  readonly version?: string
  readonly row_group_size?: number
  readonly rows?: number
  readonly renderable_rows?: number
  readonly parquet?: string
  readonly kind?: 'geometry'
  readonly encoding?: 'geoarrow' | 'wkb'
  /** `[west, south, east, north]` in lon/lat that the whole artifact covers — 0.2's
   *  replacement for reading the Parquet footer's GeoParquet `geo` bbox just to frame a
   *  camera. */
  readonly bbox?: readonly number[]
  /** GeoJSON-style geometry type names present in the artifact, e.g. `["Point"]` — 0.2's
   *  replacement for reading `geo`'s `encoding` just to learn the GeoArrow nesting depth. */
  readonly geometry_types?: readonly string[]
  /** Parquet compression codec of the geometry column chunks, e.g. `"zstd"`. Recorded
   *  rather than assumed, since the reader has to hand it to the page decoder. */
  readonly codec?: string
  /** The geometry column's Parquet schema subtree — see {@link ParquetSchemaElement}. */
  readonly parquet_schema?: readonly ParquetSchemaElement[]
  /** The companion Parquet's exact size in bytes. With {@link ManifestHeader.footer}, what
   *  lets a reader open the file without probing it. */
  readonly parquet_bytes?: number
  /**
   * Base64 of the companion Parquet's thrift `FileMetaData` (no length or `PAR1` trailer),
   * trimmed to the geometry column, `vertex_err` and the {@link ManifestHeader.attributes}
   * columns, with statistics and page-index offsets removed and only the `geo` key-value
   * metadata kept. A reader hands it to its Parquet reader in place of the file's own footer
   * (see docs/FORMAT.md, "Supplied footer").
   */
  readonly footer?: string
  /**
   * Passthrough attribute columns this manifest addresses, in the order their
   * `byte_offset_attrN` / `byte_length_attrN` field pairs appear in `fields`. Absent when
   * none are addressed, which is every manifest written before the feature existed.
   *
   * Each entry's `parquet_schema` is that column's own subtree, in the same form as the
   * geometry's. A trimmed `footer` describes exactly these columns (plus the geometry and
   * `vertex_err`); a column outside them makes the reader read the file's own footer. See docs/FORMAT.md, "Attribute columns".
   */
  readonly attributes?: readonly {
    readonly name: string
    readonly parquet_schema?: readonly ParquetSchemaElement[]
  }[]
  /**
   * Present only on an artifact whose companion Parquet carries the optional
   * `vertex_err: list<uint8>` column (`co-geoparquet build --vertex-err`); absent otherwise, and
   * never `false`. The value describes the QUANTISATION, so a reader can decode the column
   * without knowing which co-geoparquet version wrote it — `{"encoding": "log2x8", "units": "grid"}`
   * is the only quantisation currently defined, and docs/FORMAT.md is explicit that a reader
   * which does not recognise the `encoding` string must not interpret the column.
   *
   * When this is present, every layer's `fields` also carries `byte_length_verr` — see
   * {@link vertexErrSpan}.
   *
   * `feature_cap: true` (a `--selector stroke` build) says every feature's codes are capped
   * at that feature's own importance code, endpoints included -- so a feature's MAX code is
   * its importance, and a threshold above it leaves none of its vertices standing. That is
   * what licenses hiding a whole line rather than flooring it at its two ends (see
   * `geoarrow.ts`'s `simplifyBatch`) and, with {@link ManifestHeader.level_codes}, choosing
   * levels by code (`query.ts`'s `planView`). Read it through {@link featureCapGuard}.
   */
  readonly vertex_err?: {
    readonly encoding?: string
    readonly units?: string
    readonly feature_cap?: boolean
  }
  /**
   * One `[min, max]` pair per manifest layer, in layer order: the range of feature
   * importance codes in that layer, descending (layer 0 holds the highest). Written beside
   * `vertex_err.feature_cap`. Untrusted shape: read it through {@link levelCodes}, which
   * answers `undefined` for anything malformed rather than failing the decode.
   */
  readonly level_codes?: readonly (readonly [number, number])[]
  readonly level_bytes?: number | null
  readonly level_ratio?: number | null
  /** Adaptive line ladder. Vertex counts are cumulative in stroke-priority order. */
  readonly line_lod?: {
    readonly overview_level: number
    readonly cumulative_vertices: readonly number[]
    readonly vertex_grid?: {
      readonly size: number
      readonly counts: readonly (readonly number[])[]
    }
  }
  readonly [key: string]: unknown
}

/**
 * One LOD layer. `fields` is keyed by wire (snake_case) name because a manifest's field
 * set is declared by `header.fields` and is producer-chosen, not fixed by the format
 * (docs/FORMAT.md: "A reader must use `header.fields` rather than assuming a fixed set.")
 * — modeling it as a fixed struct would silently misrepresent that.
 */
export interface ManifestLayer {
  /** Row groups in this layer (n). */
  readonly rowGroupCount: number
  /**
   * n+1 monotone non-decreasing 62-bit Hilbert indices, one per row group plus a
   * sentinel. Per FORMAT.md, entry `n` bounds the last row group (this layer's largest
   * Hilbert value + 1) — it is NOT the next layer's first value, since layers restart at
   * low Hilbert.
   */
  readonly hilbertStart: BigInt64Array
  /** Per-row-group arrays named in `header.fields`, each of length n. */
  readonly fields: ReadonlyMap<string, ManifestFieldArray>
}

export type ManifestMagic = 'GPQM3'

export interface Manifest {
  readonly magic: ManifestMagic
  readonly header: ManifestHeader
  readonly layers: readonly ManifestLayer[]
}

/** LEB128 of zigzagged first-order deltas, narrowed to bigint (exact for any int64 value). */
function decodeVarints(
  view: DataView,
  pos: number,
  count: number,
  sink: (i: number, value: bigint) => void
): void {
  let acc = 0n
  let p = pos
  for (let i = 0; i < count; i++) {
    let v = 0n
    let shift = 0n
    for (;;) {
      const b = view.getUint8(p)
      p += 1
      v |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) break
      shift += 7n
    }
    acc += (v >> 1n) ^ -(v & 1n)
    sink(i, acc)
  }
}

function decodeVarintsBigInt(
  view: DataView,
  pos: number,
  count: number
): BigInt64Array {
  const out = new BigInt64Array(count)
  decodeVarints(view, pos, count, (i, value) => {
    out[i] = value
  })
  return out
}

/**
 * Same decode as {@link decodeVarintsBigInt}, but each accumulated value is narrowed via
 * {@link toSafeNumber} rather than a bare `Number(...)` — safe for fields FORMAT.md
 * documents as structurally bounded, and loud (throws) rather than silently wrong if a
 * real manifest ever violates that bound.
 */
function decodeVarintsNumber(
  view: DataView,
  pos: number,
  count: number,
  field: string
): Float64Array {
  const out = new Float64Array(count)
  decodeVarints(view, pos, count, (i, value) => {
    out[i] = toSafeNumber(value, field)
  })
  return out
}

function decodeField(
  view: DataView,
  pos: number,
  count: number,
  spec: FieldSpec
): ManifestFieldArray {
  return spec.representation === 'bigint'
    ? {
        representation: 'bigint',
        values: decodeVarintsBigInt(view, pos, count)
      }
    : {
        representation: 'number',
        values: decodeVarintsNumber(view, pos, count, spec.wire)
      }
}

function readMagic(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < 8; i++) {
    // Non-null: loop bound is fixed at 8 and callers guarantee byteLength >= 8.
    s += String.fromCharCode(bytes[i]!)
  }
  return s
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

/**
 * Decode an already-decompressed GPQM3 manifest buffer. Pure and
 * synchronous — does no I/O. See {@link "./io.js"}'s `readManifest` for the fetch +
 * gunzip wrapper used against a URL.
 */
export function decodeManifest(buffer: ArrayBuffer): Manifest {
  if (buffer.byteLength < 12) {
    throw new Error('gpqm: buffer too short to contain a magic + header length')
  }
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const magicStr = readMagic(bytes)
  if (magicStr !== MAGIC) {
    throw new Error(
      `gpqm: not a gpqm manifest (bad magic ${JSON.stringify(magicStr)})`
    )
  }
  const magic: ManifestMagic = 'GPQM3'

  const hdrLen = view.getUint32(8, true)
  const headerJson = new TextDecoder().decode(bytes.subarray(12, 12 + hdrLen))
  const parsedHeader: unknown = JSON.parse(headerJson)
  if (typeof parsedHeader !== 'object' || parsedHeader === null) {
    throw new Error('gpqm: header is not a JSON object')
  }
  const headerRecord = parsedHeader as Record<string, unknown>
  const declaredFields = headerRecord['fields']
  if (!isStringArray(declaredFields)) {
    throw new Error(
      'gpqm: header.fields is required and must be a string array'
    )
  }
  const fieldNames: readonly string[] = declaredFields
  const header = { ...headerRecord, fields: fieldNames } as ManifestHeader

  let pos = 12 + hdrLen
  const layers: ManifestLayer[] = []

  while (pos < buffer.byteLength) {
    const n = view.getUint32(pos, true)
    pos += 4

    const fields = new Map<string, ManifestFieldArray>()

    let blen = view.getUint32(pos, true)
    pos += 4
    const arrayStart = pos
    const hilbertStart = decodeVarintsBigInt(view, arrayStart, n + 1)
    // Advance by the declared byte length, not the decode loop's own bookkeeping — blen
    // is the wire contract (FORMAT.md); trusting it (rather than recomputing) is also
    // what lets a reader skip an array whose contents it doesn't need to decode.
    pos = arrayStart + blen

    for (const wire of fieldNames) {
      blen = view.getUint32(pos, true)
      pos += 4
      const spec = fieldSpecFor(wire)
      const fieldStart = pos
      fields.set(wire, decodeField(view, fieldStart, n, spec))
      pos = fieldStart + blen
    }

    layers.push({ rowGroupCount: n, hilbertStart, fields })
  }

  return { magic, header, layers }
}

/** Look up a field by wire name, asserting it decoded at the given representation. Throws
 *  with a descriptive message if the field is absent from `header.fields` or decoded at
 *  the other representation — both indicate the manifest doesn't carry what the caller
 *  assumed. */
export function requireField(
  layer: ManifestLayer,
  wire: string,
  representation: 'bigint'
): BigInt64Array
export function requireField(
  layer: ManifestLayer,
  wire: string,
  representation: 'number'
): Float64Array
export function requireField(
  layer: ManifestLayer,
  wire: string,
  representation: FieldRepresentation
): BigInt64Array | Float64Array {
  const field = layer.fields.get(wire)
  if (!field) {
    throw new Error(
      `gpqm: layer has no field "${wire}" (header.fields did not declare it)`
    )
  }
  if (field.representation !== representation) {
    throw new Error(
      `gpqm: field "${wire}" is ${field.representation}, not ${representation}`
    )
  }
  return field.values
}

/** Half-open byte range `[start, end)` of one row group's geometry column group. */
export type GeometrySpan = readonly [start: number, end: number]

/** Read one number out of a declared field, or `undefined` if the manifest does not
 *  declare it. Unlike {@link requireField} this is a probe, not an assertion: the two
 *  geometry layouts are alternatives, so "absent" is an expected answer. */
function optionalNumberAt(
  layer: ManifestLayer,
  wire: string,
  i: number
): number | undefined {
  const field = layer.fields.get(wire)
  if (!field) return undefined
  const value = field.values[i]
  if (value === undefined) {
    throw new Error(
      `gpqm: row group ${i} is out of range for field "${wire}" (this layer has ` +
        `${layer.rowGroupCount} row groups)`
    )
  }
  return typeof value === 'bigint' ? toSafeNumber(value, wire) : value
}

/**
 * The `[start, end)` byte range of row group `i`'s GEOMETRY column group, from whichever
 * field set this manifest happens to declare.
 *
 * One range for both encodings. The writer places the GeoArrow `x` and `y` leaf chunks
 * ADJACENTLY inside every row group, so one span addresses both, and a WKB artifact's single
 * binary leaf is one span by construction.
 *
 * Throws rather than returning a sentinel when neither field set is declared. A manifest
 * with no addressable geometry cannot be read at all, and the alternative — `NaN`, or a
 * `[0, 0)` span — turns into a range request for the wrong bytes and a decode failure whose
 * message says nothing about the manifest.
 */
export function geometrySpan(layer: ManifestLayer, i: number): GeometrySpan {
  const geomOffset = optionalNumberAt(layer, 'byte_offset_geom', i)
  const geomLength = optionalNumberAt(layer, 'byte_length_geom', i)
  if (geomOffset !== undefined && geomLength !== undefined) {
    return [geomOffset, geomOffset + geomLength]
  }
  throw new Error(
    'gpqm: this layer declares no geometry byte range — expected ' +
      '"byte_offset_geom" + "byte_length_geom". Declared: ' +
      `[${[...layer.fields.keys()].join(', ')}]`
  )
}

/**
 * The `[start, end)` byte range of row group `i`'s `vertex_err` column chunk, or
 * `undefined` when this layer does not declare one -- which is the normal case: the column
 * is opt-in (`co-geoparquet build --vertex-err`) and most artifacts have none.
 *
 * The manifest stores only a LENGTH, because the column is written immediately before
 * `geometry` and so its chunk ends exactly where the geometry span begins
 * (docs/FORMAT.md's "`vertex_err`"). That adjacency is the whole point: one range
 *
 *     [byte_offset_geom - byte_length_verr, byte_offset_geom + byte_length_geom)
 *
 * fetches the geometry and its per-vertex errors together, so asking for the column costs a
 * WIDER request rather than a second one.
 *
 * Derived from {@link geometrySpan}'s start rather than from `byte_offset_geom` directly, so
 * it stays right for whichever field set the manifest declares, including field sets a later
 * layout may add.
 */
export function vertexErrSpan(
  layer: ManifestLayer,
  i: number
): GeometrySpan | undefined {
  const length = optionalNumberAt(layer, 'byte_length_verr', i)
  if (length === undefined || !(length > 0)) return undefined
  const [geomStart] = geometrySpan(layer, i)
  return [geomStart - length, geomStart]
}

/** The one `vertex_err` quantisation this reader understands (docs/FORMAT.md: "A reader
 *  that does not recognise the `encoding` string must not interpret the column"). */
export const VERTEX_ERR_ENCODING = 'log2x8'

/**
 * Whether a manifest header declares a `vertex_err` column THIS reader can decode.
 *
 * Two ways to say no, and they are not the same: an artifact built without the column has
 * no key at all (the common case, and a plain no-op), while an artifact written by a later
 * co-geoparquet with a different quantisation has a key naming an `encoding` string this build has
 * never heard of -- and thresholding those values against a `log2x8` code would drop real
 * geometry at a scale nobody chose. Both answer `false`; only the second is worth a
 * reader's attention, and neither is worth failing over, since un-thinned geometry is
 * always a correct answer.
 */
export function readableVertexErr(header: ManifestHeader): boolean {
  const declared = header.vertex_err
  if (declared === null || typeof declared !== 'object') return false
  return (declared as { encoding?: unknown }).encoding === VERTEX_ERR_ENCODING
}

/**
 * The manifest's `level_codes`, validated, or `undefined` where they cannot be used: absent,
 * on an artifact whose `vertex_err` this reader cannot decode (the codes are on that
 * column's scale), or malformed in any way -- not one pair per layer, a pair that is not
 * two integers in `[0, 255]` with `min <= max`, or maxima that RISE from one layer to the
 * next (the ladder is coarse-to-fine, so importance only falls). Malformed is ignored, never
 * fatal, exactly as an unknown `vertex_err` encoding is: without these the planner falls
 * back to the row budget alone, which is what every artifact without them gets anyway.
 */
export function levelCodes(
  manifest: Manifest
): readonly (readonly [number, number])[] | undefined {
  const raw: unknown = manifest.header.level_codes
  if (!readableVertexErr(manifest.header) || !Array.isArray(raw))
    return undefined
  if (raw.length !== manifest.layers.length || raw.length === 0)
    return undefined
  const code = (v: unknown): v is number =>
    Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 255
  let prevMax = Infinity
  for (const pair of raw) {
    if (!Array.isArray(pair) || pair.length !== 2) return undefined
    const [lo, hi] = pair as unknown[]
    if (!code(lo) || !code(hi) || lo > hi || hi > prevMax) return undefined
    prevMax = hi
  }
  return raw as readonly (readonly [number, number])[]
}

/**
 * The code below which a feature-capped LINE may be hidden outright, as a ceiling on the
 * view's threshold: `qHide = min(qMin, featureCapGuard)`. It is layer 0's lowest importance
 * code, so no level-0 feature can ever be hidden and the coarsest view can never go blank.
 *
 * `undefined` -- never hide, every line floors at its two ends as before -- unless the
 * header declares a readable `vertex_err` with `feature_cap: true` AND valid
 * {@link levelCodes}. A `feature_cap` without `level_codes` is deliberately not enough:
 * without layer 0's range there is no guard, and an unguarded hide can empty the map.
 */
export function featureCapGuard(manifest: Manifest): number | undefined {
  const declared = manifest.header.vertex_err
  if (
    declared === null ||
    typeof declared !== 'object' ||
    declared.feature_cap !== true
  )
    return undefined
  return levelCodes(manifest)?.[0]?.[0]
}
