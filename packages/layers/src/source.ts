/**
 * `COGeoParquetSource`: one Parquet URL and everything needed to read it -- the manifest
 * lookup, the manifest vs plain routing, and the reader behind both.
 *
 * Upstream this is a loaders.gl 5 `DataSource`; loaders.gl 4 has no such base class, so here
 * it is a plain class with the same surface `COGeoParquetLayer` reads through:
 * `getMetadata`, `getColumns`, `explain`, `readRowGroups`, `rebuild`, `getTelemetry`,
 * `close`.
 *
 * The constructor does no I/O. The first call that needs the artifact opens it (memoised):
 * find the manifest -> read it and open the reader against it, or open the file as plain
 * GeoParquet. A failure is reported once through `onError` and every later call rejects
 * with the same error.
 *
 * Both paths stream through `viewPlan.ts`'s `streamViewPlan`: the plain path plans against
 * a synthetic one-level manifest of the file's row groups (`plainManifest`).
 */
import {
  qMinForZoom,
  thinningLicensed,
  vertexListKindFromTypes
} from './geoarrow.js'
import { readManifest } from './io.js'
import {
  DEFAULT_BUDGET,
  DEFAULT_MAX_RANGES,
  DEFAULT_SIMPLIFY,
  assertRenderableEncoding,
  planParquetSource,
  plainManifest,
  plainModeNotice,
  plainPlan
} from './layerSupport.js'
import { featureCapGuard } from './manifest.js'
import { createFetchStats } from './net.js'
import { createParquetFetcher } from './parquetReader.js'
import { planView } from './query.js'
import {
  PlanAbortedError,
  buildRowGroupBatch,
  streamViewPlan
} from './viewPlan.js'

import type { GeometryDepth } from './geometryTypes.js'
import type {
  COGeoParquetColumn,
  COGeoParquetFetchStats,
  GeometrySource,
  MissingManifestMode
} from './layerSupport.js'
import type { Manifest } from './manifest.js'
import type { FetchLike } from './net.js'
import type { FooterInput, ParquetFetcher, ParquetReady } from './parquetReader.js'
import type { Bbox, ViewPlan } from './query.js'
import type { DrawableRowGroup, SimplifyOptions } from './viewPlan.js'

export { DEFAULT_BUDGET, DEFAULT_MAX_RANGES, DEFAULT_SIMPLIFY }

export interface COGeoParquetSourceOptions {
  /** Every request goes through it (auth headers, re-signing). Defaults to the global `fetch`. */
  readonly fetch?: FetchLike
  /** Called once with an open failure, before the rejection reaches callers. */
  readonly onError?: (error: unknown) => void
  /**
   * The manifest to read. Omitted, the companion `<name>.gpqm` beside the Parquet is probed;
   * a URL is used as given (a presigned Parquet URL has no derivable companion); `null`
   * reads the file as plain GeoParquet.
   */
  readonly manifestUrl?: string | null
  /** With no manifest found: read the file plain (`"plain"`, default) or reject with
   *  `MissingManifestError`. */
  readonly missingManifest?: MissingManifestMode
  /** Attribute projection for manifest reads. `'all'` discovers all supported scalar
   *  attributes from the Parquet schema. Plain reads always carry them. */
  readonly columns?: COGeoParquetColumns
  /** Range reads in flight at once. */
  readonly concurrency?: number
  /** Decode-cache budget in bytes (manifest path). */
  readonly cacheBytes?: number
  /** A serialized Parquet footer (or its URL) to open from instead of the file's own. */
  readonly footer?: FooterInput
  /** The Parquet's size; with `footer` and `etag`, opening sends no request for the object. */
  readonly fileByteLength?: number
  /** The Parquet's `ETag`; every range response must carry it. */
  readonly etag?: string
}

export type COGeoParquetColumns = readonly string[] | 'all'

export interface COGeoParquetReadOptions {
  /** `[[west, south], [east, north]]`. Omitted plans the artifact's own bbox. */
  readonly boundingBox?: [[number, number], [number, number]]
  /** Map zoom; with `simplify` it sets the thinning threshold. Omitted thins nothing. */
  readonly zoom?: number
  /** Rows expected on screen; default {@link DEFAULT_BUDGET}. */
  readonly budget?: number
  /** Cap on the viewport's Hilbert ranges; default {@link DEFAULT_MAX_RANGES}. */
  readonly maxRanges?: number
  /** See `PlanViewOptions.maxDilation`. */
  readonly maxDilation?: number
  /** Thinning tolerance in screen pixels, or `false`; default {@link DEFAULT_SIMPLIFY}. */
  readonly simplify?: number | false
  readonly signal?: AbortSignal
}

/** What {@link COGeoParquetSource.explain} returns: the plan a read with these options
 *  fetches, and the thinning it applies. */
export interface COGeoParquetExplain {
  readonly spatial: {
    readonly enabled: boolean
    /** `"none"` on the plain path, which reads the whole file whatever the viewport. */
    readonly support: 'pushdown' | 'none'
  }
  readonly viewPlan: ViewPlan
  readonly simplify: SimplifyOptions
}

export interface COGeoParquetMetadata {
  readonly name: string
  /** `[[west, south], [east, north]]` the data covers, when it says. */
  readonly boundingBox?: [[number, number], [number, number]]
  readonly formatSpecificMetadata?: Record<string, unknown>
}

type Opened = {
  readonly kind: 'manifest' | 'plain'
  /** The real manifest, or the plain path's synthetic one. */
  readonly manifest: Manifest
  readonly fetcher: ParquetFetcher
  readonly ready: ParquetReady
}

/** The name the geometry field always has in the batches a read yields. */
const GEOMETRY_COLUMN = 'geometry'

const WORLD_BBOX: Bbox = [-180, -90, 180, 90]

export class COGeoParquetSourceClosedError extends PlanAbortedError {
  override readonly name = 'COGeoParquetSourceClosedError'

  constructor() {
    super('COGeoParquetSource: the source is closed')
  }
}

export class COGeoParquetSource {
  readonly url: string
  readonly name: string
  private readonly options: COGeoParquetSourceOptions
  private opening: Promise<Opened> | null = null
  private fetcher: ParquetFetcher | null = null
  private closed = false
  private readonly lifetime = new AbortController()

  constructor(url: string, options: COGeoParquetSourceOptions = {}) {
    this.url = url
    this.name = url.split(/[?#]/)[0]!.split('/').pop() || url
    this.options = options
  }

  /** The data's extent, and in `formatSpecificMetadata` what opening learned (byte length,
   *  ETag, manifest vs plain, the decoded manifest). */
  async getMetadata(
    options: { formatSpecificMetadata?: boolean } = {}
  ): Promise<COGeoParquetMetadata> {
    const opened = await this.open()
    const { bbox } = opened.ready
    return {
      name: this.name,
      ...(bbox === null
        ? {}
        : {
            boundingBox: [
              [bbox[0], bbox[1]],
              [bbox[2], bbox[3]]
            ] as [[number, number], [number, number]]
          }),
      ...(options.formatSpecificMetadata
        ? { formatSpecificMetadata: formatSpecificMetadata(opened) }
        : {})
    }
  }

  /** The file's top-level columns, for a column picker. */
  async getColumns(): Promise<readonly COGeoParquetColumn[]> {
    const columns = await (await this.open()).fetcher.schema()
    this.throwIfClosed()
    return columns
  }

  /** Plan a read without reading: which row groups it fetches and at what thinning. */
  async explain(
    options: COGeoParquetReadOptions = {}
  ): Promise<COGeoParquetExplain> {
    throwIfAborted(options.signal)
    const opened = await this.open()
    throwIfAborted(options.signal)
    const qMin = this.qMinFor(opened, options)
    return {
      spatial: {
        enabled: options.boundingBox !== undefined,
        support: opened.kind === 'manifest' ? 'pushdown' : 'none'
      },
      viewPlan: this.planFor(opened, options, qMin),
      simplify: simplifyOptions(opened, qMin)
    }
  }

  /**
   * Fetch a plan's row groups and yield each one, built and thinned at `simplify`, in
   * ARRIVAL order, keeping the unsimplified `part` so {@link rebuild} can re-thin it.
   * Aborting `signal` ends iteration with an error `isPlanAborted` accepts.
   */
  async *readRowGroups(
    plan: ViewPlan,
    options: {
      /** Attribute columns for this read. Omitted uses the source's default.
       *  On manifest reads, cached groups fetch only columns they are missing. */
      readonly columns?: COGeoParquetColumns
      readonly simplify?: SimplifyOptions
      readonly signal?: AbortSignal
    } = {}
  ): AsyncGenerator<DrawableRowGroup, void, void> {
    const opened = await this.open()
    // A local controller: aborting it in `finally` stops the rest of the plan when the
    // consumer leaves early (`streamViewPlan` dispatches every read before its first yield).
    const { signal, unlink, abort } = linkSignals(
      options.signal,
      this.lifetime.signal
    )
    let completed = false
    try {
      yield* streamViewPlan(
        opened.manifest,
        plan,
        undefined,
        options.columns === undefined || opened.kind === 'plain'
          ? opened.fetcher.fetchRowGroup
          : opened.fetcher.projectRowGroups(options.columns),
        signal,
        options.simplify ?? {}
      )
      completed = true
    } catch (error) {
      this.throwIfClosed()
      throw error
    } finally {
      unlink()
      if (!completed) abort()
    }
  }

  /** Rebuild `item`'s batch at another thinning from the `part` it carries -- no request,
   *  no decode. */
  rebuild(item: DrawableRowGroup, simplify: SimplifyOptions): DrawableRowGroup {
    if (item.part === null) return item
    return buildRowGroupBatch(
      item.level,
      item.group,
      item.part,
      undefined,
      simplify
    )
  }

  /** Wire and cache counters. Answers before opening (all zero) and after `close()`. */
  getTelemetry(): COGeoParquetFetchStats {
    return this.fetcher?.stats() ?? idleStats()
  }

  /** Abort the open and every read, and drop the caches. Every later call rejects. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.lifetime.abort()
    this.fetcher?.dispose()
  }

  private async open(): Promise<Opened> {
    this.throwIfClosed()
    const opened = await (this.opening ??= this.openOnce().catch((error: unknown) => {
      this.throwIfClosed()
      this.options.onError?.(error)
      throw error
    }))
    this.throwIfClosed()
    return opened
  }

  private async openOnce(): Promise<Opened> {
    const signal = this.lifetime.signal
    const parquetUrl = this.url
    const {
      missingManifest = 'plain',
      manifestUrl,
      columns = [],
      concurrency,
      cacheBytes,
      footer,
      fileByteLength,
      etag
    } = this.options
    const fetchImpl = this.fetchLike

    const planned = await planParquetSource(parquetUrl, {
      missingManifest,
      ...(manifestUrl === undefined ? {} : { manifestUrl }),
      fetchImpl,
      signal
    })
    this.throwIfClosed()

    let manifest: Manifest | null = null
    if (planned.kind === 'manifest') {
      manifest = await readManifest(planned.manifestUrl!, {
        fetch: fetchImpl,
        signal
      })
      this.throwIfClosed()
      assertRenderableEncoding(manifest.header)
    }
    const fetcher = createParquetFetcher({
      parquetUrl,
      manifest,
      manifestUrl: manifest === null ? null : planned.manifestUrl,
      ...(columns.length === 0 ? {} : { columns }),
      ...(concurrency === undefined ? {} : { concurrency }),
      // The plain path reads the file once and the layer keeps every batch it drew, so a
      // decode cache would hold a second copy of the file.
      ...(manifest === null
        ? { cacheBytes: 0 }
        : cacheBytes === undefined
          ? {}
          : { cacheBytes }),
      ...(footer === undefined ? {} : { footer }),
      ...(fileByteLength === undefined ? {} : { fileByteLength }),
      ...(etag === undefined ? {} : { etag }),
      // A no-op on an artifact without the column; lets `simplify` toggle without re-opening.
      vertexErr: true,
      fetchImpl
    })
    this.fetcher = fetcher
    let ready: ParquetReady
    try {
      ready = await fetcher.ready
    } catch (error) {
      fetcher.dispose()
      throw error
    }
    this.throwIfClosed()
    if (manifest !== null) return { kind: 'manifest', manifest, fetcher, ready }
    console.warn(plainModeNotice(parquetUrl))
    return {
      kind: 'plain',
      manifest: plainManifest(ready.rowGroupRows),
      fetcher,
      ready
    }
  }

  private qMinFor(opened: Opened, options: COGeoParquetReadOptions): number {
    if (opened.kind === 'plain') return 0
    if (!thinningLicensed(opened.manifest.header)) return 0
    const simplify = options.simplify ?? DEFAULT_SIMPLIFY
    if (simplify === false || !(simplify > 0)) return 0
    const { zoom } = options
    if (typeof zoom !== 'number' || !Number.isFinite(zoom)) return 0
    return qMinForZoom(zoom, simplify)
  }

  private planFor(
    opened: Opened,
    options: COGeoParquetReadOptions,
    qMin: number
  ): ViewPlan {
    if (opened.kind === 'plain') return plainPlan(opened.manifest)
    const bbox: Bbox =
      options.boundingBox === undefined
        ? (opened.ready.bbox ?? WORLD_BBOX)
        : [
            options.boundingBox[0][0],
            options.boundingBox[0][1],
            options.boundingBox[1][0],
            options.boundingBox[1][1]
          ]
    return planView(opened.manifest, bbox, options.budget ?? DEFAULT_BUDGET, {
      maxRanges: options.maxRanges ?? DEFAULT_MAX_RANGES,
      qMin,
      ...(options.maxDilation === undefined
        ? {}
        : { maxDilation: options.maxDilation })
    })
  }

  private throwIfClosed(): void {
    if (this.closed) throw new COGeoParquetSourceClosedError()
  }

  private readonly fetchLike: FetchLike = (url, init) =>
    (this.options.fetch ?? ((u, i) => fetch(u, i as RequestInit)))(url, init)
}

export function createCOGeoParquetSource(
  url: string,
  options: COGeoParquetSourceOptions = {}
): COGeoParquetSource {
  return new COGeoParquetSource(url, options)
}

function formatSpecificMetadata(opened: Opened): Record<string, unknown> {
  const { ready } = opened
  const depth: GeometryDepth = ready.depth
  return {
    depth,
    bbox: ready.bbox,
    byteLength: ready.byteLength,
    etag: ready.etag,
    rowGroupRows: ready.rowGroupRows,
    source: ready.source satisfies GeometrySource,
    footerReason: ready.footerReason,
    geometryColumn: GEOMETRY_COLUMN,
    encoding: ready.encoding,
    // Manifest path only: the plain path's synthetic manifest describes no real file.
    ...(opened.kind === 'manifest' ? { manifest: opened.manifest } : {})
  }
}

function idleStats(): COGeoParquetFetchStats {
  return {
    ...createFetchStats(null),
    cachedRowGroups: 0,
    cacheBytes: 0,
    cacheEvicted: 0,
    coalescedSpans: 0,
    source: 'footer',
    manifestUrl: null,
    footerBytes: 0
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new PlanAbortedError()
}

function linkSignals(
  caller: AbortSignal | undefined,
  lifetime: AbortSignal
): { signal: AbortSignal; unlink: () => void; abort: () => void } {
  const linked = new AbortController()
  const abort = (): void => {
    linked.abort()
  }
  if (caller?.aborted || lifetime.aborted) {
    linked.abort()
    return { signal: linked.signal, unlink: () => {}, abort }
  }
  caller?.addEventListener('abort', abort, { once: true })
  lifetime.addEventListener('abort', abort, { once: true })
  return {
    signal: linked.signal,
    unlink: () => {
      caller?.removeEventListener('abort', abort)
      lifetime.removeEventListener('abort', abort)
    },
    abort
  }
}

/** The thinning options: the threshold plus, from the manifest header, whether vertex
 *  lists are rings or lines and the `feature_cap` hide guard; on the plain path, the file's
 *  own geometry tag. */
function simplifyOptions(opened: Opened, qMin: number): SimplifyOptions {
  if (opened.kind === 'plain')
    return { qMin, extensionName: opened.ready.extensionName }
  const lists = vertexListKindFromTypes(opened.manifest.header.geometry_types)
  const hideGuard = featureCapGuard(opened.manifest)
  return {
    qMin,
    extensionName: opened.ready.extensionName,
    ...(lists === undefined ? {} : { lists }),
    ...(hideGuard === undefined ? {} : { hideGuard })
  }
}
