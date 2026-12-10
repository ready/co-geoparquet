/**
 * The row-group reader behind both read paths, on hyparquet.
 *
 * Upstream co-geoparquet 0.3 reads through loaders.gl 5's `ParquetSource`, which has no
 * loaders.gl 4 counterpart. This reader keeps that module's contract (`ready`,
 * `fetchRowGroup`, `schema()`, `stats()`, `dispose()`) and does the HTTP itself:
 *
 *   - Opening sends one `Range: bytes=0-0` GET to learn the object's length and `ETag`
 *     (never HEAD: a presigned GET URL refuses it), then reads the footer, unless one was
 *     supplied or the manifest carries one (header `footer` + `parquet_bytes`).
 *   - Each row group is one range request covering its selected column chunks, decoded by
 *     hyparquet and flattened into a {@link FeatureBatch}.
 *   - Every response is checked against the length and `ETag` the object was opened at; a
 *     mismatch is {@link ObjectChangedError}.
 *
 * With `manifest: null` this is the plain-GeoParquet path: the file's own `geo` metadata
 * names the geometry, every scalar column is carried as an attribute, and nothing is
 * thinned.
 */
import {
  parquetMetadata,
  parquetMetadataAsync,
  parquetRead,
  parquetSchema
} from 'hyparquet'

import { CACHE_BYTE_BUDGET, createDecodeCache } from './decodeCache.js'
import { bboxFrom, geoBbox, geoColumn, geoEncoding, parseGeo } from './geo.js'
import {
  EXTENSION_NAME_BY_DEPTH,
  depthForGeometryTypes,
  geoArrowType
} from './geometryTypes.js'
import { UnsupportedGeoParquetError } from './layerSupport.js'
import { readableVertexErr } from './manifest.js'
import {
  DEFAULT_CONCURRENCY,
  ObjectChangedError,
  abortError,
  createFetchStats,
  isAbort,
  limiter
} from './net.js'

import type { GeoMetadata } from './geo.js'
import type { AttributeColumn, FeatureBatch, GeometryDepth } from './geoarrow.js'
import type {
  COGeoParquetColumn,
  COGeoParquetFetchStats,
  COGeoParquetFetcher,
  GeometrySource
} from './layerSupport.js'
import type { Manifest } from './manifest.js'
import type { FetchLike, FetchStats } from './net.js'
import type { Bbox } from './query.js'
import type { RowGroupFetcher } from './viewPlan.js'
import type {
  AsyncBuffer,
  Compressors,
  FileMetaData,
  SchemaElement
} from 'hyparquet'

const VERTEX_ERR_COLUMN = 'vertex_err'

/** Column chunks this close together are fetched in one request. */
const COALESCE_GAP_BYTES = 1 << 20

/** Serialized Parquet `FileMetaData` thrift bytes, or a URL to fetch them from. */
export type FooterInput = ArrayBuffer | Uint8Array | string

export interface ParquetFetcherOptions {
  readonly parquetUrl: string
  /** The artifact's manifest, or `null` to read the file as plain GeoParquet. */
  readonly manifest: Manifest | null
  readonly manifestUrl?: string | null
  /** Attribute columns to carry with every row group (manifest path; the plain path
   *  carries every scalar column). */
  readonly columns?: readonly string[] | 'all'
  readonly concurrency?: number
  /** Decode-cache budget in bytes; `0` caches nothing. */
  readonly cacheBytes?: number
  /** Also read `vertex_err` where the manifest declares a readable one. */
  readonly vertexErr?: boolean
  /** A footer to open from instead of the file's own; wins over the manifest's. */
  readonly footer?: FooterInput
  readonly fileByteLength?: number
  readonly etag?: string
  readonly fetchImpl?: FetchLike
}

export interface ParquetReady {
  readonly depth: GeometryDepth
  readonly bbox: Bbox | null
  readonly byteLength: number
  /** The `ETag` reads are checked against, or `null` when the host exposed none. */
  readonly etag: string | null
  readonly rowGroupRows: readonly number[]
  readonly source: GeometrySource
  readonly footerReason: string | null
  readonly metadata: null
  /** The file's own geometry column. */
  readonly geometryColumn: string
  /** The geometry's GeoArrow encoding (`point`, `polygon`, ...). */
  readonly encoding: string
  /** Its `geoarrow.*` tag, which depth alone cannot give for multipoint/multilinestring. */
  readonly extensionName: string
}

export interface ParquetFetcher extends COGeoParquetFetcher {
  readonly ready: Promise<ParquetReady>
  projectRowGroups(columns: readonly string[] | 'all'): RowGroupFetcher
}

interface Projection {
  readonly metadata: FileMetaData
  readonly attributes: readonly string[]
  readonly compressors: Compressors
}

interface Opened {
  readonly ready: ParquetReady
  readonly metadata: FileMetaData
  readonly file: RangeFile
  /** Row offset of each row group -> its index. */
  readonly byRowOffset: ReadonlyMap<number, number>
  readonly attributes: readonly string[]
  readonly vertexErrColumn: string | null
  readonly unknown: readonly string[]
  readonly compressors: Compressors
}

export function createParquetFetcher(
  options: ParquetFetcherOptions
): ParquetFetcher {
  const {
    parquetUrl,
    manifest,
    manifestUrl = null,
    columns: attributeColumns = [],
    concurrency = DEFAULT_CONCURRENCY,
    cacheBytes = CACHE_BYTE_BUDGET,
    vertexErr: wantVertexErr = false,
    footer,
    fileByteLength,
    etag,
    fetchImpl
  } = options
  const plain = manifest === null

  const stats: FetchStats = createFetchStats(null)
  const cache = createDecodeCache({ cacheBytes })
  const gate = limiter(concurrency)
  /** Aborted by `dispose`; linked into every read's signal. */
  const own = new AbortController()
  const fetchFn: FetchLike = fetchImpl ?? defaultFetch
  let footerBytes = 0
  let footerSource: GeometrySource = plain ? 'plain' : 'footer'
  let fullMetadata: Promise<FileMetaData> | undefined
  let fullCompressors: Promise<Compressors> | undefined

  const opened = (async (): Promise<Opened> => {
    const choice: FooterChoice = plain
      ? {
          fromManifest: false,
          reason: 'no companion manifest: the file is read as plain GeoParquet'
        }
      : chooseFooter(manifest, attributeColumns, footer !== undefined)
    let footerBuffer: ArrayBuffer | undefined
    if (footer !== undefined) {
      footerBuffer = await resolveFooter(footer, fetchFn, own.signal)
      if (typeof footer === 'string') footerBytes += footerBuffer.byteLength
    } else if (choice.fromManifest && manifest !== null) {
      footerBuffer = decodeBase64(manifest.header.footer!)
    }

    const knownLength = fileByteLength ?? manifest?.header.parquet_bytes
    // With a footer, a length and an ETag all in hand, opening sends no request at all.
    const identity =
      footerBuffer !== undefined &&
      knownLength !== undefined &&
      etag !== undefined
        ? { byteLength: knownLength, etag }
        : await probeObject(parquetUrl, fetchFn, stats, own.signal)
    if (knownLength !== undefined && identity.byteLength !== knownLength) {
      throw new ObjectChangedError(parquetUrl, etag ?? identity.etag, null)
    }
    if (
      etag !== undefined &&
      identity.etag !== null &&
      identity.etag !== etag
    ) {
      throw new ObjectChangedError(parquetUrl, etag, identity.etag)
    }
    const pinned = etag ?? identity.etag
    stats.etag = pinned
    stats.etagEnforcement = pinned === null ? 'unpinned' : 'response-etag'
    const file = new RangeFile(
      parquetUrl,
      identity.byteLength,
      pinned,
      fetchFn,
      stats
    )

    let metadata: FileMetaData
    if (footerBuffer !== undefined) {
      metadata = parquetMetadata(wrapFooter(footerBuffer))
    } else {
      const before = stats.bytes
      metadata = await parquetMetadataAsync(file.withSignal(own.signal))
      footerBytes += stats.bytes - before
    }

    const geo = parseGeo(keyValue(metadata, 'geo'))
    const geometryColumn = geo === null ? 'geometry' : geoColumn(geo)
    const { depth, encoding, extensionName } = plain
      ? plainGeometry(geo, parquetUrl)
      : manifestGeometry(manifest, geo, parquetUrl)
    const topLevel = parquetSchema(metadata).children.map((c) => c.element)
    const fileColumns = new Set(topLevel.map((e) => e.name))
    if (!fileColumns.has(geometryColumn)) {
      throw new Error(
        `co-geoparquet reader: ${parquetUrl} has no geometry column ${JSON.stringify(geometryColumn)}`
      )
    }
    const vertexErrColumn =
      !plain &&
      wantVertexErr &&
      readableVertexErr(manifest.header) &&
      fileColumns.has(VERTEX_ERR_COLUMN)
        ? VERTEX_ERR_COLUMN
        : null
    // `lod_level` is the level the row group was found in, so it is never read; the plain
    // path's synthetic batches add their own.
    const attributes = resolveAttributes(
      topLevel,
      geometryColumn,
      plain ? 'all' : attributeColumns
    )
    const unknown = attributes.filter((name) => !fileColumns.has(name))

    const rowGroupRows = metadata.row_groups.map((g) => Number(g.num_rows))
    const byRowOffset = new Map<number, number>()
    let offset = 0
    rowGroupRows.forEach((rows, index) => {
      byRowOffset.set(offset, index)
      offset += rows
    })
    footerSource = plain ? 'plain' : choice.fromManifest ? 'manifest' : 'footer'

    return {
      ready: {
        depth,
        bbox:
          (manifest === null ? null : bboxFrom(manifest.header.bbox)) ??
          geoBbox(geo, geometryColumn),
        byteLength: identity.byteLength,
        etag: pinned,
        rowGroupRows,
        source: footerSource,
        footerReason: choice.reason,
        metadata: null,
        geometryColumn,
        encoding,
        extensionName
      },
      metadata,
      file,
      byRowOffset,
      attributes,
      vertexErrColumn,
      unknown,
      compressors: await compressorsFor(metadata)
    }
  })()
  opened.catch(() => {
    /* reported to whoever awaits `ready` or reads */
  })

  const fetchRowGroup = async (
    { level, start, end, signal }: Parameters<RowGroupFetcher>[0],
    projection?: Projection
  ): Promise<FeatureBatch> => {
    const open = await opened
    if (projection === undefined && open.unknown.length > 0) {
      throw new Error(
        `co-geoparquet reader: column${open.unknown.length === 1 ? '' : 's'} ` +
          `${open.unknown.map((n) => JSON.stringify(n)).join(', ')} not in ${parquetUrl}`
      )
    }
    const metadata = projection?.metadata ?? open.metadata
    const geometry = open.ready.geometryColumn
    const vertexErr = open.vertexErrColumn
    const attributes = projection?.attributes ?? open.attributes
    const key = `${level}:${start}:${end}`
    const cached = cache.get(key)
    if (cached && missingAttributes(cached, attributes).length === 0) {
      return projectBatch(cached, attributes)
    }
    const index = open.byRowOffset.get(start)
    if (index === undefined || open.ready.rowGroupRows[index] !== end - start) {
      throw new Error(
        `co-geoparquet reader: the manifest's level ${level} rows [${start}, ${end}) match no row ` +
          `group of ${parquetUrl}; the manifest does not describe this file`
      )
    }
    const link = linkAbort(signal, own.signal)
    try {
      return await gate(async () => {
        // Checked at ISSUE time: a read whose plan was superseded while queued is never issued.
        if (link.signal.aborted) throw abortError()
        const existing = cache.get(key) ?? cached
        const columns = existing
          ? missingAttributes(existing, attributes)
          : [geometry, ...(vertexErr === null ? [] : [vertexErr]), ...attributes]
        if (existing && columns.length === 0) return projectBatch(existing, attributes)
        stats.inflight += 1
        stats.peakInflight = Math.max(stats.peakInflight, stats.inflight)
        try {
          // On a cache hit, avoid fetching geometry in a gap between attribute chunks.
          const spans = chunkSpans(metadata, index, columns, existing ? 0 : undefined)
          const file = await open.file.prefetch(spans, link.signal)
          let rows: unknown[][] | undefined
          await parquetRead({
            file,
            metadata,
            columns,
            rowStart: start,
            rowEnd: end,
            compressors: projection?.compressors ?? open.compressors,
            onComplete: (decoded: unknown[][]) => {
              rows = decoded
            }
          })
          if (link.signal.aborted) throw abortError()
          const decodedRows = rows
          if (decodedRows === undefined || decodedRows.length !== end - start) {
            throw new Error(
              `co-geoparquet reader: expected ${end - start} rows, decoded ${decodedRows?.length ?? 0} for level ${level} rows [${start}, ${end})`
            )
          }
          const decoded = existing === undefined
            ? rowsToFeatureBatch(decodedRows, open.ready.depth, {
                columns,
                level,
                geometryColumn: geometry,
                vertexErrColumn: vertexErr
              })
            : {
                ...existing,
                attributes: new Map(
                  columns.map((name, i) => [name, decodedRows.map((row) => row[i])])
                )
              }
          const latest = cache.get(key) ?? existing
          const batch = latest === undefined
            ? decoded
            : {
                ...latest,
                attributes: new Map([
                  ...(latest.attributes ?? []),
                  ...(decoded.attributes ?? [])
                ])
              }
          stats.completed += 1
          cache.put(key, batch)
          return projectBatch(batch, attributes)
        } catch (e) {
          if (link.signal.aborted || isAbort(e)) {
            stats.aborted += 1
            throw link.signal.aborted && !isAbort(e) ? abortError() : e
          }
          stats.failed += 1
          throw e
        } finally {
          stats.inflight -= 1
        }
      })
    } finally {
      link.unlink()
    }
  }

  const readFullFooter = (file: RangeFile): Promise<FileMetaData> =>
    (fullMetadata ??= parquetMetadataAsync({
      byteLength: file.byteLength,
      slice: async (start, end) => {
        const bytes = await file.read(start, end ?? file.byteLength, own.signal)
        footerBytes += bytes.byteLength
        return bytes
      }
    }).catch((error: unknown) => {
      fullMetadata = undefined
      throw error
    }))

  const resolveProjection = async (
    columns: readonly string[] | 'all'
  ): Promise<Projection> => {
    const open = await opened
    const geometry = open.ready.geometryColumn
    const needsFullFooter =
      open.ready.source === 'manifest' &&
      manifest !== null &&
      !chooseFooter(manifest, columns, false).fromManifest
    const metadata = needsFullFooter ? await readFullFooter(open.file) : open.metadata
    const schema = parquetSchema(metadata).children.map(({ element }) => element)
    const attributes = resolveAttributes(schema, geometry, columns)
    for (const name of attributes) {
      const field = schema.find((column) => column.name === name)
      if (!field || !isScalarColumn(field)) {
        throw new Error(
          `co-geoparquet reader: ${JSON.stringify(name)} is not a scalar attribute column`
        )
      }
    }
    // A column absent from the embedded footer can use a different codec.
    const compressors = needsFullFooter
      ? await (fullCompressors ??= compressorsFor(metadata).catch((error: unknown) => {
          fullCompressors = undefined
          throw error
        }))
      : open.compressors
    return { metadata, attributes, compressors }
  }

  return {
    fetchRowGroup,
    projectRowGroups(columns) {
      let projection: Promise<Projection> | undefined
      return async (run) => {
        projection ??= resolveProjection(columns)
        return fetchRowGroup(run, await projection)
      }
    },
    ready: opened.then((o) => o.ready),
    async schema() {
      const open = await opened
      const metadata = open.ready.source === 'manifest'
        ? await readFullFooter(open.file)
        : open.metadata
      return parquetColumns(metadata)
    },
    stats: (): COGeoParquetFetchStats => ({
      ...stats,
      cachedRowGroups: cache.size,
      cacheBytes: cache.bytes,
      cacheEvicted: cache.evicted,
      coalescedSpans: 0,
      source: footerSource,
      manifestUrl,
      footerBytes
    }),
    dispose() {
      if (own.signal.aborted) return
      own.abort()
      cache.clear()
    }
  }
}

function resolveAttributes(
  schema: readonly SchemaElement[],
  geometry: string,
  columns: readonly string[] | 'all'
): string[] {
  const skip = new Set([geometry, 'lod_level', VERTEX_ERR_COLUMN])
  return (columns === 'all'
    ? schema.filter(isScalarColumn).map((column) => column.name)
    : [...new Set(columns)]
  ).filter((name) => !skip.has(name))
}

function missingAttributes(batch: FeatureBatch, attributes: readonly string[]): string[] {
  return attributes.filter((name) => !batch.attributes?.has(name))
}

function projectBatch(batch: FeatureBatch, attributes: readonly string[]): FeatureBatch {
  const current = [...(batch.attributes?.keys() ?? [])]
  if (current.length === attributes.length && current.every((name, i) => name === attributes[i])) {
    return batch
  }
  return {
    ...batch,
    attributes: attributes.length === 0
      ? undefined
      : new Map(attributes.map((name) => [name, batch.attributes!.get(name)!]))
  }
}

// ---- geometry ---------------------------------------------------------------------------

interface GeometryInfo {
  readonly depth: GeometryDepth
  readonly encoding: string
  readonly extensionName: string
}

/** A plain file's geometry, from its `geo` metadata alone; refuses WKB or no `geo` before
 *  any row group is fetched. */
export function plainGeometry(
  geo: GeoMetadata | null,
  parquetUrl: string
): GeometryInfo {
  if (geo === null || typeof geo !== 'object')
    throw new UnsupportedGeoParquetError(parquetUrl, null)
  const encoding = geoEncoding(geo)
  const found = geoArrowType(encoding)
  if (found === undefined)
    throw new UnsupportedGeoParquetError(parquetUrl, encoding ?? null)
  return {
    depth: found.depth,
    encoding: encoding!.toLowerCase(),
    extensionName: found.extensionName
  }
}

/** An artifact's geometry: the manifest's `geometry_types` first, else the file's `geo`. */
function manifestGeometry(
  manifest: Manifest,
  geo: GeoMetadata | null,
  parquetUrl: string
): GeometryInfo {
  const depth =
    depthForGeometryTypes(manifest.header.geometry_types) ??
    (geo === null ? undefined : geoArrowType(geoEncoding(geo))?.depth)
  if (depth === undefined) {
    throw new Error(
      `cannot determine the geometry nesting depth of ${parquetUrl}: its manifest declares no ` +
        'usable `geometry_types` and the file has no readable GeoParquet `geo` metadata'
    )
  }
  // Depth alone reads a MultiPoint as a LineString and a MultiLineString as a Polygon.
  const declared = (manifest.header.geometry_types ?? [])
    .map((t) => geoArrowType(t))
    .find((t) => t !== undefined && t.depth === depth)
  const extensionName =
    declared?.extensionName ?? EXTENSION_NAME_BY_DEPTH[depth]
  return {
    depth,
    encoding: extensionName.slice('geoarrow.'.length),
    extensionName
  }
}

// ---- footer -----------------------------------------------------------------------------

interface FooterChoice {
  readonly fromManifest: boolean
  readonly reason: string | null
}

/**
 * Whether the manifest's trimmed footer can serve this reader: it must be there, with the
 * file's size, and describe every requested attribute column. A caller-supplied footer
 * always wins.
 */
export function chooseFooter(
  manifest: Manifest,
  columns: readonly string[] | 'all',
  callerFooter: boolean
): FooterChoice {
  if (callerFooter) {
    return {
      fromManifest: false,
      reason: "a caller-supplied footer (`footer`); the file's own was not read"
    }
  }
  if (columns === 'all') {
    return {
      fromManifest: false,
      reason: 'all attributes requested, so the full Parquet schema was read'
    }
  }
  const { footer, parquet_bytes: bytes, attributes = [] } = manifest.header
  if (footer === undefined || bytes === undefined) {
    return {
      fromManifest: false,
      reason:
        `the manifest carries no ${footer === undefined ? '`footer`' : '`parquet_bytes`'}, so the ` +
        "file's own footer was read; `co-geoparquet embed-footer <file.parquet>` adds it"
    }
  }
  const covered = new Set(attributes.map((a) => a.name))
  const missing = [...new Set(columns)].filter(
    (name) =>
      name !== 'geometry' &&
      name !== 'lod_level' &&
      name !== VERTEX_ERR_COLUMN &&
      !covered.has(name)
  )
  if (missing.length > 0) {
    return {
      fromManifest: false,
      reason:
        `column${missing.length === 1 ? '' : 's'} ${missing.map((n) => JSON.stringify(n)).join(', ')} ` +
        "not in the manifest's footer, so the file's own footer was read"
    }
  }
  return { fromManifest: true, reason: null }
}

async function resolveFooter(
  footer: FooterInput,
  fetchFn: FetchLike,
  signal: AbortSignal
): Promise<ArrayBuffer> {
  if (footer instanceof ArrayBuffer) return footer
  if (typeof footer !== 'string') {
    return footer.buffer.slice(
      footer.byteOffset,
      footer.byteOffset + footer.byteLength
    ) as ArrayBuffer
  }
  const response = await fetchFn(footer, { signal })
  if (!response.ok)
    throw new Error(
      `could not fetch the Parquet footer from ${footer} (HTTP ${response.status})`
    )
  return response.arrayBuffer()
}

function decodeBase64(text: string): ArrayBuffer {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

/** Raw `FileMetaData` thrift bytes as the file tail hyparquet parses: the bytes, their
 *  length (little-endian u32) and the `PAR1` magic. */
export function wrapFooter(footer: ArrayBuffer): ArrayBuffer {
  const out = new Uint8Array(footer.byteLength + 8)
  out.set(new Uint8Array(footer), 0)
  new DataView(out.buffer).setUint32(footer.byteLength, footer.byteLength, true)
  out.set([0x50, 0x41, 0x52, 0x31], footer.byteLength + 4)
  return out.buffer
}

function keyValue(metadata: FileMetaData, key: string): string | undefined {
  return metadata.key_value_metadata?.find((e) => e.key === key)?.value
}

/** The file's top-level columns, for a column picker. */
export function parquetColumns(metadata: FileMetaData): COGeoParquetColumn[] {
  return parquetSchema(metadata).children.map(({ element }) => {
    const nested = (element.num_children ?? 0) > 0
    return {
      name: element.name,
      nested,
      ...(nested || element.type === undefined ? {} : { type: element.type })
    }
  })
}

/** A top-level column hyparquet decodes to one scalar per row, which is what
 *  `geoarrow.ts`'s attribute builder carries. Plain binary is left out: it decodes to bytes. */
function isScalarColumn(element: SchemaElement): boolean {
  if ((element.num_children ?? 0) > 0) return false
  if (element.repetition_type === 'REPEATED') return false
  if (
    element.type === 'BYTE_ARRAY' ||
    element.type === 'FIXED_LEN_BYTE_ARRAY'
  ) {
    const logical = element.logical_type?.type
    const converted = element.converted_type
    return (
      logical === 'STRING' ||
      logical === 'ENUM' ||
      logical === 'JSON' ||
      logical === 'UUID' ||
      logical === 'DECIMAL' ||
      converted === 'UTF8' ||
      converted === 'ENUM' ||
      converted === 'JSON' ||
      converted === 'DECIMAL'
    )
  }
  return true
}

// ---- decompression ----------------------------------------------------------------------

type ZstdSimple = { decompress(input: Uint8Array): Uint8Array }
let zstdReady: Promise<ZstdSimple> | null = null

/** zstd-codec, started once and only for a file that needs it: it is a large module. */
function loadZstd(): Promise<ZstdSimple> {
  zstdReady ??= import('zstd-codec')
    .then(
      (mod) =>
        new Promise<ZstdSimple>((resolve) => {
          // zstd-codec is CommonJS: a bundler may expose it only as `default`.
          const ZstdCodec = mod.ZstdCodec ?? mod.default?.ZstdCodec
          ZstdCodec.run((zstd: { Simple: new () => ZstdSimple }) =>
            resolve(new zstd.Simple())
          )
        })
    )
    .catch((e: unknown) => {
      zstdReady = null
      throw e
    })
  return zstdReady
}

async function compressorsFor(metadata: FileMetaData): Promise<Compressors> {
  const usesZstd = metadata.row_groups.some((g) =>
    g.columns.some((c) => c.meta_data?.codec === 'ZSTD')
  )
  if (!usesZstd) return {}
  const zstd = await loadZstd()
  return { ZSTD: (input: Uint8Array) => zstd.decompress(input) }
}

// ---- hyparquet rows -> FeatureBatch -----------------------------------------------------

export interface RowsToBatchOptions {
  /** The `columns` passed to `parquetRead`, in that order. */
  readonly columns: readonly string[]
  /** The row group's LOD level: every row of it is at this level. */
  readonly level: number
  readonly geometryColumn: string
  readonly vertexErrColumn: string | null
}

/**
 * One `parquetRead` result (`rowFormat: "array"`) as a {@link FeatureBatch}.
 *
 * hyparquet decodes a GeoArrow `struct<x, y>` to `{x, y}` and each `list` to an array, so a
 * LineString row is an array of `{x, y}` and each deeper depth adds one array level. This
 * walks that to `depth`, producing flat x/y and outermost-first offsets.
 */
export function rowsToFeatureBatch(
  rows: readonly unknown[][],
  depth: GeometryDepth,
  { columns, level, geometryColumn, vertexErrColumn }: RowsToBatchOptions
): FeatureBatch {
  const geometryAt = columns.indexOf(geometryColumn)
  if (geometryAt < 0) {
    throw new Error(
      `co-geoparquet reader: the read carries no ${JSON.stringify(geometryColumn)} column`
    )
  }
  const vertexErrAt =
    vertexErrColumn === null ? -1 : columns.indexOf(vertexErrColumn)
  const attributeAt: [string, number][] = []
  columns.forEach((name, at) => {
    if (at !== geometryAt && at !== vertexErrAt) attributeAt.push([name, at])
  })

  const errs: number[] | undefined = vertexErrAt < 0 ? undefined : []
  const offsets: number[][] = Array.from({ length: depth }, () => [0])
  const xs: number[] = []
  const ys: number[] = []
  const attributeValues = attributeAt.map(() => new Array<unknown>(rows.length))
  const recurse = (node: unknown, atLevel: number): void => {
    if (atLevel === depth) {
      // Separated coordinates decode to `{x, y}`, interleaved ones to `[x, y]`.
      if (Array.isArray(node)) {
        xs.push(node[0] as number)
        ys.push(node[1] as number)
      } else {
        const point = node as { x: number; y: number }
        xs.push(point.x)
        ys.push(point.y)
      }
      return
    }
    for (const child of (node ?? []) as Iterable<unknown>)
      recurse(child, atLevel + 1)
    const count =
      atLevel + 1 === depth ? xs.length : offsets[atLevel + 1]!.length - 1
    offsets[atLevel]!.push(count)
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const before = xs.length
    recurse(row[geometryAt], 0)
    if (errs !== undefined) {
      const values = (row[vertexErrAt] ?? []) as ArrayLike<number>
      // The column is aligned by POSITION: a row whose count disagrees would put every later
      // row's errors on the wrong vertices.
      if (values.length !== xs.length - before) {
        throw new Error(
          `co-geoparquet reader: row ${i} has ${values.length} vertex_err values for ` +
            `${xs.length - before} vertices; this artifact's vertex_err column does not describe its geometry`
        )
      }
      for (let v = 0; v < values.length; v++) errs.push(Number(values[v]))
    }
    for (let k = 0; k < attributeAt.length; k++)
      attributeValues[k]![i] = row[attributeAt[k]![1]]
  }
  const attributes: Map<string, AttributeColumn> | undefined =
    attributeAt.length === 0
      ? undefined
      : new Map(
          attributeAt.map(([name], k) => [name, attributeValues[k]!] as const)
        )
  return {
    lodLevel: new Uint8Array(rows.length).fill(level),
    x: Float64Array.from(xs),
    y: Float64Array.from(ys),
    offsets: offsets.map((a) => Int32Array.from(a)),
    ...(attributes === undefined ? {} : { attributes }),
    ...(errs === undefined ? {} : { vertexErr: Uint8Array.from(errs) })
  }
}

// ---- HTTP -------------------------------------------------------------------------------

/** `[start, end)` byte ranges covering row group `index`'s `columns`, adjacent chunks merged. */
export function chunkSpans(
  metadata: FileMetaData,
  index: number,
  columns: readonly string[],
  gapBytes = COALESCE_GAP_BYTES
): [number, number][] {
  const wanted = new Set(columns)
  const ranges: [number, number][] = []
  for (const chunk of metadata.row_groups[index]!.columns) {
    const meta = chunk.meta_data
    if (meta === undefined || !wanted.has(meta.path_in_schema[0]!)) continue
    const start = Number(meta.dictionary_page_offset ?? meta.data_page_offset)
    ranges.push([start, start + Number(meta.total_compressed_size)])
  }
  ranges.sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const range of ranges) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range[0] - last[1] <= gapBytes)
      last[1] = Math.max(last[1], range[1])
    else merged.push([range[0], range[1]])
  }
  return merged
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init as RequestInit)

/** The object's length (from `Content-Range`) and `ETag`, from a one-byte GET. */
async function probeObject(
  url: string,
  fetchFn: FetchLike,
  stats: FetchStats,
  signal: AbortSignal
): Promise<{ byteLength: number; etag: string | null }> {
  stats.requests += 1
  const response = await fetchFn(url, {
    headers: { Range: 'bytes=0-0' },
    signal
  })
  if (response.status === 200) {
    throw new Error(
      `${url} ignores HTTP Range requests, which co-geoparquet reads need`
    )
  }
  if (response.status !== 206) {
    throw new Error(`could not open ${url} (HTTP ${response.status})`)
  }
  const total = totalFromContentRange(response.headers.get('content-range'))
  if (total === null) {
    throw new Error(
      `${url} answered a Range request without a readable Content-Range; a cross-origin host must ` +
        'list Content-Range in Access-Control-Expose-Headers'
    )
  }
  stats.bytes += 1
  return { byteLength: total, etag: response.headers.get('etag') }
}

function totalFromContentRange(header: string | null): number | null {
  const match = header === null ? null : /\/(\d+)\s*$/.exec(header)
  return match ? Number(match[1]) : null
}

/** Range reads of one object, each checked against the length and `ETag` it was opened at. */
class RangeFile {
  constructor(
    private readonly url: string,
    readonly byteLength: number,
    private readonly etag: string | null,
    private readonly fetchFn: FetchLike,
    private readonly stats: FetchStats
  ) {}

  async read(
    start: number,
    end: number,
    signal: AbortSignal
  ): Promise<ArrayBuffer> {
    if (signal.aborted) throw abortError()
    this.stats.requests += 1
    const response = await this.fetchFn(this.url, {
      headers: { Range: `bytes=${start}-${end - 1}` },
      signal
    })
    if (response.status !== 206) {
      throw new Error(
        `range read of ${this.url} failed (HTTP ${response.status})`
      )
    }
    const etag = response.headers.get('etag')
    const total = totalFromContentRange(response.headers.get('content-range'))
    if (
      (this.etag !== null && etag !== null && etag !== this.etag) ||
      (total !== null && total !== this.byteLength)
    ) {
      throw new ObjectChangedError(this.url, this.etag, etag)
    }
    const body = await response.arrayBuffer()
    this.stats.bytes += body.byteLength
    if (body.byteLength !== end - start) {
      throw new Error(
        `range read of ${this.url} returned ${body.byteLength} bytes, expected ${end - start}`
      )
    }
    return body
  }

  /** An `AsyncBuffer` over the object, reading under `signal`. */
  withSignal(signal: AbortSignal): AsyncBuffer {
    return {
      byteLength: this.byteLength,
      slice: (start, end = this.byteLength) => this.read(start, end, signal)
    }
  }

  /** Fetch `spans` now, and return an `AsyncBuffer` that serves slices inside them from
   *  memory and anything else from the network. */
  async prefetch(
    spans: readonly [number, number][],
    signal: AbortSignal
  ): Promise<AsyncBuffer> {
    const held = await Promise.all(
      spans.map(async ([start, end]) => ({
        start,
        end,
        bytes: await this.read(start, end, signal)
      }))
    )
    return {
      byteLength: this.byteLength,
      slice: (start, end = this.byteLength) => {
        const span = held.find((s) => start >= s.start && end <= s.end)
        return span === undefined
          ? this.read(start, end, signal)
          : span.bytes.slice(start - span.start, end - span.start)
      }
    }
  }
}

/** One signal that aborts when either input does, plus `unlink` to drop its listeners. */
function linkAbort(
  plan: AbortSignal | undefined,
  lifetime: AbortSignal
): { signal: AbortSignal; unlink: () => void } {
  if (plan === undefined) return { signal: lifetime, unlink: () => {} }
  const linked = new AbortController()
  if (plan.aborted || lifetime.aborted) {
    linked.abort()
    return { signal: linked.signal, unlink: () => {} }
  }
  const abort = (): void => {
    linked.abort()
  }
  plan.addEventListener('abort', abort, { once: true })
  lifetime.addEventListener('abort', abort, { once: true })
  return {
    signal: linked.signal,
    unlink: () => {
      plan.removeEventListener('abort', abort)
      lifetime.removeEventListener('abort', abort)
    }
  }
}
