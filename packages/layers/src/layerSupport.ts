/**
 * Pure helpers behind `COGeoParquetLayer`: source resolution, the companion-manifest probe,
 * the plain-GeoParquet synthetic manifest and plan, and the row-group key arithmetic. Kept
 * out of the layer so they can be unit tested without a deck.gl context.
 */

import { geoArrowType } from './geometryTypes.js'
import { probeExists } from './net.js'

import type { GeometryFamily } from './geoarrow.js'
import type { Manifest, ManifestFieldArray, ManifestHeader } from './manifest.js'
import type { FetchLike, FetchStats } from './net.js'
import type { Bbox, ViewPlan } from './query.js'
import type { COGeoParquetSource } from './source.js'
import type { RowGroupFetcher } from './viewPlan.js'
import type { RecordBatch } from 'apache-arrow'

/**
 * The reader behind a source (`parquetReader.ts`'s `createParquetFetcher`), as `source.ts`
 * drives it.
 */
export interface ReaderHandle {
  readonly ready: Promise<{
    /** GeoArrow nesting depth (0 Point .. 3 MultiPolygon), from the manifest's own
     *  `geometry_types` (layout 0.2) or the Parquet's GeoParquet `geo` metadata. */
    readonly depth: number
    /** `[west, south, east, north]` the artifact covers, or `null` if it does not say. */
    readonly bbox: Bbox | null
    /** True entity size of the companion Parquet, from a Range response. */
    readonly byteLength: number
    /** The object version reads are pinned to, or `null` if the host exposes no `ETag`. */
    readonly etag: string | null
    /** Rows in each of the Parquet's row groups, in file order. What
     *  {@link plainManifest} needs to describe a manifest-less file, and empty only for a
     *  file with no row groups. */
    readonly rowGroupRows: readonly number[]
    /** Where the byte offsets came from; `"manifest"` means no footer was read. */
    readonly source: GeometrySource
    /** Why the footer was read, or `null` when it was not -- this names the missing
     *  manifest header key, i.e. what a rebuild would fix. */
    readonly footerReason: string | null
    readonly metadata: unknown
  }>
  /** The file's top-level columns, for a column picker. Reads the Parquet footer once,
   *  lazily -- an app that never asks never pays for it. */
  schema(): Promise<readonly COGeoParquetColumn[]>
  stats(): COGeoParquetFetchStats
  dispose(): void
}

/** A {@link ReaderHandle} that also turns row ranges into decoded columns. */
export interface COGeoParquetFetcher extends ReaderHandle {
  readonly fetchRowGroup: RowGroupFetcher
}

/** Where a fetcher's Parquet footer came from: `"manifest"` when the manifest carried a
 *  trimmed one (header `footer`) and the file's own was never read, `"footer"` when the
 *  file's was read. Surfaced rather than internal because a footer can be many megabytes on
 *  a many-row-group file, and a UI claiming a footer-free open should be able to prove it.
 *
 *  `"plain"` is the third case and not a variety of `"footer"`: there is no manifest at
 *  all, so there is no LOD ladder and no viewport planning either -- every row group of the
 *  file is read (see `COGeoParquetLayer`'s `missingManifest` prop). A UI showing `"footer"` for it
 *  would be telling the user their artifact could be given a footer-free open, when
 *  what they actually have is not an artifact. */
export type GeometrySource = 'manifest' | 'footer' | 'plain'

/** One top-level column of the companion Parquet, as {@link COGeoParquetFetcher.schema}
 *  reports it -- what a column picker lists. */
export interface COGeoParquetColumn {
  readonly name: string
  /** Physical Parquet type (`"DOUBLE"`, `"BYTE_ARRAY"`, ...), absent for a group column. */
  readonly type?: string
  /** True for a group column -- a GeoArrow geometry, a struct, a list. These cannot be
   *  carried as attributes (`geoarrow.ts#buildRecordBatch` rejects nested values), so a
   *  picker should not offer them. */
  readonly nested: boolean
}

/** Wire counters plus what the fetcher's decode cache is doing -- the whole data source for
 *  a stats overlay. */
export interface COGeoParquetFetchStats extends FetchStats {
  /** Row groups currently held decoded. */
  readonly cachedRowGroups: number
  /** Bytes those decoded row groups retain. */
  readonly cacheBytes: number
  readonly cacheEvicted: number
  /** Row groups reads can address: the file's row-group count, one range request each. */
  readonly coalescedSpans: number
  /** Where the footer came from. See {@link GeometrySource}. */
  readonly source: GeometrySource
  /** The manifest URL this read is backed by, or `null` when there is none -- an inline
   *  manifest, or a plain GeoParquet read (`source: "plain"`). Recorded because with a
   *  `parquetUrl` the manifest is FOUND rather than named (see {@link companionManifestUrl}),
   *  so "which manifest am I actually reading?" is a question an app cannot otherwise
   *  answer. */
  readonly manifestUrl: string | null
  /** Bytes the Parquet footer read asked for -- 0 when the manifest's trimmed footer was
   *  used. The one number that shows the manifest doing its job. */
  readonly footerBytes: number
}

/** Stats reported to `COGeoParquetLayer`'s `onLodLoad` prop after a view's row groups
 *  have all loaded. */
export interface COGeoParquetLoadStats {
  /** Highest LOD level index loaded for this view (matches `ViewPlan.level`). */
  readonly level: number
  /** Total features across every loaded level, after `lod_level` filtering. */
  readonly features: number
  /** Total row groups fetched across every loaded level. */
  readonly rowGroups: number
  /** Vertices DECODED for this view, i.e. what came off the wire and out of the decode
   *  cache, before any `vertex_err` thinning. */
  readonly verticesDecoded: number
  /** Vertices actually handed to the GPU for this view. Equal to {@link verticesDecoded}
   *  when nothing was thinned -- an artifact with no `vertex_err` column, `simplify: false`,
   *  or a zoom deep enough that no vertex falls below the threshold. */
  readonly verticesDrawn: number
  /** The `vertex_err` threshold this view was drawn at (`geoarrow.ts`'s `qMinForZoom`), or
   *  `0` when nothing was thinned. Worth surfacing because it is the one number that
   *  explains the two above: it moves with the CAMERA, not with the data. */
  readonly qMin: number
}

/**
 * Resolve `COGeoParquetLayer`'s `source` prop to the source the layer reads through, and
 * whether the layer OWNS it: a string is handed to `build` and owned; a source object is
 * used as-is and never closed by the layer (the caller may share it); nothing gives `null`.
 */
export function resolveLayerSource(
  props: { readonly source?: string | COGeoParquetSource | null | undefined },
  build: (url: string) => COGeoParquetSource
): { source: COGeoParquetSource; owned: boolean } | null {
  const named = props.source ?? null
  if (named === null) return null
  if (typeof named === 'string') return { source: build(named), owned: true }
  return { source: named, owned: false }
}

/** Parquet file extensions {@link companionManifestUrl} recognises, matched
 *  case-insensitively. `.parquet` is what co-geoparquet writes and what nearly every
 *  producer writes; `.parq`/`.pq` exist in the wild (Dask and some Hive exports) and
 *  cost one entry each to accept. */
const PARQUET_EXTENSIONS: readonly string[] = ['.parquet', '.parq', '.pq']

/** Extension of a co-geoparquet manifest, per docs/FORMAT.md -- the file `co-geoparquet build` writes beside
 *  the Parquet it produces. */
const MANIFEST_EXTENSION = '.gpqm'

/**
 * The manifest that WOULD sit beside a Parquet file: the same URL with its final
 * `.parquet` (or `.parq` / `.pq`, case-insensitively) replaced by `.gpqm`.
 *
 * This is a convention, not a format rule, and it is the convention `co-geoparquet build <input>
 * <output>` itself establishes: it writes `<output>.gpqm` next to `<output>.parquet`. Which
 * is what makes a bare `.parquet` URL a usable input at all -- a caller who was handed one
 * link can be pointed at the artifact without also being told the manifest's name.
 *
 * Deliberately STRING arithmetic rather than `new URL`, on three counts:
 *
 *   - a relative URL stays relative (`./data/x.parquet` -> `./data/x.gpqm`); a page that
 *     serves its data from a relative path needs that, and absolutizing against a
 *     placeholder base the way `resolveParquetUrl` has to would produce a URL it cannot
 *     fetch;
 *   - a query string and fragment are split off first and reattached untouched, so a
 *     signed URL's `?X-Amz-...=...parquet` is neither searched for the extension nor lost;
 *   - nothing is re-encoded, so the probed URL is byte-for-byte the one the caller gave
 *     apart from the extension -- which matters on a host where `%20` and `+` are not
 *     interchangeable.
 *
 * A URL whose path ends in none of the recognised extensions gets `.gpqm` APPENDED rather
 * than rejected: an object key with no suffix at all is unusual but legal, the probe is
 * what actually settles whether the companion exists, and refusing here would make such a
 * file unloadable even in `"plain"` mode, where no manifest is wanted anyway.
 */
export function companionManifestUrl(parquetUrl: string): string {
  // Split at the FIRST of `?`/`#`, so a fragment containing a `?` is not mistaken for a
  // query and neither is searched for the extension.
  const cut = Math.min(
    ...[parquetUrl.indexOf('?'), parquetUrl.indexOf('#')]
      .filter((at) => at >= 0)
      .concat([parquetUrl.length])
  )
  const pathPart = parquetUrl.slice(0, cut)
  const suffix = parquetUrl.slice(cut)
  const lower = pathPart.toLowerCase()
  const extension = PARQUET_EXTENSIONS.find((ext) => lower.endsWith(ext))
  const stem =
    extension === undefined
      ? pathPart
      : pathPart.slice(0, pathPart.length - extension.length)
  return `${stem}${MANIFEST_EXTENSION}${suffix}`
}

/**
 * There is no manifest beside the Parquet file the caller named, and they did not ask for
 * the plain-GeoParquet fallback.
 *
 * Its own error type, and exported, because it is the ONE failure of this path a consuming
 * app should present differently from a network error: nothing is broken, the file simply
 * is not a co-geoparquet artifact, and the two ways forward are both actions the user can take --
 * build a manifest, or accept a whole-file download. An app that cannot name the error
 * cannot offer either.
 *
 * The message says which URL was probed, because a wrong-looking probe (a signed URL whose
 * query was carried over, an object key with a double extension) is otherwise invisible.
 */
export class MissingManifestError extends Error {
  override readonly name = 'MissingManifestError'
  /** The Parquet the caller named. */
  readonly parquetUrl: string
  /** The companion manifest URL that was probed and found absent. */
  readonly manifestUrl: string
  /** HTTP status the probe answered with, or `null` when no request got an answer. */
  readonly status: number | null
  constructor(
    parquetUrl: string,
    probedManifestUrl: string,
    status: number | null = null
  ) {
    super(
      `COGeoParquetLayer: no co-geoparquet manifest beside ${parquetUrl} -- probed ${probedManifestUrl} ` +
        (status === 403
          ? 'and the server answered 403. On most hosts that is a permissions or CORS problem ' +
            'with the URL, not a missing file; an S3 bucket without public ListBucket answers 403 ' +
            'for a missing object too. '
          : 'and it is not there. ') +
        'Build one with `co-geoparquet build <input> <output>` (which writes the `.gpqm` next to ' +
        'the `.parquet`), or pass `missingManifest: "plain"` to read this file as plain ' +
        'GeoParquet -- which has no LOD ladder and no viewport planning, so it downloads the ' +
        'file WHOLE.'
    )
    this.parquetUrl = parquetUrl
    this.manifestUrl = probedManifestUrl
    this.status = status
  }
}

/**
 * The Parquet file is GeoParquet these layers cannot draw -- raised on the plain path,
 * where there is no manifest whose header could have been checked instead (which is what
 * {@link assertRenderableEncoding} does for an artifact).
 *
 * Same substance as that guard, different evidence: the file's own GeoParquet `geo`
 * metadata rather than a manifest header. `@geoarrow/deck.gl-geoarrow` recognises exactly
 * six `geoarrow.*` extension types and has no WKB support at all, so a `geo` metadata
 * saying `wkb` -- which is the DEFAULT GeoParquet encoding, and therefore the common case
 * for a file nobody built for this reader -- describes bytes that cannot be rendered.
 * Failing loudly beats fetching the whole file and drawing nothing.
 *
 * `encoding` is `null` when the file carries no readable `geo` metadata at all: not a
 * variety of the above but a distinct problem (it may not be GeoParquet in any sense), and
 * it gets its own message.
 */
/** Why WKB geometry cannot be drawn, in the words every refusal that meets one uses. */
const WKB_UNSUPPORTED =
  '@geoarrow/deck.gl-geoarrow has no WKB support at all -- it recognises only its six ' +
  'geoarrow.* extension types (point, linestring, polygon, multipoint, multilinestring, ' +
  'multipolygon). Convert the file with `co-geoparquet build <input> <output> --encoding geoarrow`.'

export class UnsupportedGeoParquetError extends Error {
  override readonly name = 'UnsupportedGeoParquetError'
  /** The Parquet that cannot be rendered. */
  readonly parquetUrl: string
  /** The GeoParquet geometry encoding the file declared, or `null` if it declared none. */
  readonly encoding: string | null
  constructor(parquetUrl: string, encoding: string | null) {
    super(
      encoding === null
        ? `COGeoParquetLayer: ${parquetUrl} carries no readable GeoParquet \`geo\` metadata, so ` +
            'nothing says how (or whether) its geometry column is encoded. These layers render ' +
            'GeoArrow-native geometry only (geoarrow.point .. geoarrow.multipolygon); convert the ' +
            'file with `co-geoparquet build <input> <output> --encoding geoarrow`.'
        : encoding.toLowerCase() === 'wkb'
          ? `COGeoParquetLayer: ${parquetUrl} declares GeoParquet encoding "wkb", and ${WKB_UNSUPPORTED}`
          : `COGeoParquetLayer: ${parquetUrl} declares GeoParquet encoding ` +
            `${JSON.stringify(encoding)}, which is not one of the GeoArrow encodings these layers ` +
            'render (point, linestring, polygon, multipoint, multilinestring, multipolygon). ' +
            'Convert the file with `co-geoparquet build <input> <output> --encoding geoarrow`.'
    )
    this.parquetUrl = parquetUrl
    this.encoding = encoding
  }
}

/** What to do when a `parquetUrl` has no manifest beside it: read the file as ordinary
 *  GeoParquet (`"plain"`, the default -- a bare `.parquet` should draw), or fail with a
 *  {@link MissingManifestError} (`"error"`, for a caller to whom a missing manifest means
 *  a misbuilt artifact rather than a file to read anyway). */
export type MissingManifestMode = 'error' | 'plain'

/** How a `parquetUrl` will be read: through the manifest found beside it, or as plain
 *  GeoParquet because there is none. `status` is what the probe was answered with (`null`
 *  when the request got no answer at all), kept for a UI or a log -- a 403 and a 404 lead
 *  to the same place but do not mean the same thing. */
export type ParquetSourcePlan = {
  readonly kind: 'manifest' | 'plain'
  readonly parquetUrl: string
  /** The manifest read (`kind: "manifest"`) or probed and found absent; `null` when the
   *  caller said there is none. */
  readonly manifestUrl: string | null
  readonly status: number | null
}

/**
 * Decide how a Parquet URL will be read: through its manifest, or as plain GeoParquet.
 *
 * With an explicit `manifestUrl` there is no probe: a presigned Parquet URL (a BOSS file)
 * cannot be turned into its companion's URL by swapping the extension, since the signature
 * covers the object key, so the caller signs and passes the manifest's own URL. `null` says
 * there is no manifest, and reads the file plain.
 *
 * Without one, the companion `<name>.gpqm` beside the Parquet is probed with a one-byte GET.
 * Only 403/404/410 count as absent; under `missingManifest: "error"` absence throws
 * {@link MissingManifestError}.
 */
export async function planParquetSource(
  parquetUrl: string,
  {
    missingManifest = 'plain',
    manifestUrl: explicit,
    fetchImpl,
    signal
  }: {
    readonly missingManifest?: MissingManifestMode
    readonly manifestUrl?: string | null | undefined
    readonly fetchImpl?: FetchLike | undefined
    readonly signal?: AbortSignal | undefined
  } = {}
): Promise<ParquetSourcePlan> {
  if (explicit !== undefined) {
    if (explicit !== null)
      return {
        kind: 'manifest',
        parquetUrl,
        manifestUrl: explicit,
        status: null
      }
    if (missingManifest === 'plain')
      return { kind: 'plain', parquetUrl, manifestUrl: null, status: null }
    throw new MissingManifestError(parquetUrl, '(none given)', null)
  }
  const manifestUrl = companionManifestUrl(parquetUrl)
  const { present, status } = await probeExists(manifestUrl, {
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
    signal
  })
  if (present) return { kind: 'manifest', parquetUrl, manifestUrl, status }
  if (missingManifest === 'plain')
    return { kind: 'plain', parquetUrl, manifestUrl, status }
  throw new MissingManifestError(parquetUrl, manifestUrl, status)
}

/**
 * What the layer prints, once, when it reads a manifest-less file as ordinary GeoParquet.
 *
 * Deliberately free of figures. An earlier version quoted the file's size in MB and its row
 * group count, which was written when plain mode was an opt-in exception and read as a
 * warning about a large download. Now that falling back is the DEFAULT route for a bare
 * `.parquet`, an ordinary successful load must not announce itself like an incident -- so
 * this names the file and the route and stops. An app that wants to show the size has it on
 * the source handle (`getMetadata()`' `byteLength`, via `COGeoParquetLayer`'s `onSource`) and can present it in its own UI,
 * where a number belongs.
 *
 * A pure function, and exported, so that "no sizes in the notice" is a property with a test
 * rather than a convention: it is printed by `source.ts` when it opens a manifest-less file,
 * and a message composed inline there would be checked only by capturing `console.warn`.
 */
export function plainModeNotice(parquetUrl: string): string {
  return (
    `COGeoParquetLayer: no co-geoparquet manifest beside ${parquetUrl}, so it is being read as ` +
    'plain GeoParquet -- the whole file, with no LOD ladder, no viewport planning and no ' +
    'geometry simplification. Build an artifact with ' +
    '`co-geoparquet build <input> <output>` to read only what is on screen.'
  )
}

/**
 * The one-layer {@link Manifest} that describes a plain GeoParquet file: its row groups, in
 * file order, and nothing else.
 *
 * Plain mode reads through exactly the same machinery the manifest path does --
 * `view-plan.ts`'s `streamViewPlan`, one `RowGroupBatch` per row group, one deck.gl
 * sublayer per batch, the same concurrency gate and decode cache -- and that machinery is
 * driven by a manifest layer's `row_start`/`row_count` fields. Synthesizing those two
 * arrays from the Parquet footer's own per-row-group row counts is what lets the plain path
 * be a different SOURCE of the same numbers rather than a second streaming implementation.
 *
 * What it deliberately does not pretend to have: LOD layers (there is one "level", 0, and
 * it is the whole file) and Hilbert indices (`hilbertStart` is zero-filled, and nothing on
 * this path reads it -- `query.ts`'s `planView` is never called, since
 * {@link plainPlan} selects every row group unconditionally). An app that draws a Hilbert
 * overlay from a manifest must therefore not be handed this one; `COGeoParquetLayer`
 * does not call `onPlan` in plain mode for exactly that reason.
 */
export function plainManifest(rowCounts: readonly number[]): Manifest {
  const n = rowCounts.length
  const rowStart = new Float64Array(n)
  const rowCount = new Float64Array(n)
  let at = 0
  for (let i = 0; i < n; i++) {
    // Non-null: `i` indexes `rowCounts` directly.
    const rows = rowCounts[i]!
    rowStart[i] = at
    rowCount[i] = rows
    at += rows
  }
  const fields = new Map<string, ManifestFieldArray>([
    ['row_start', { representation: 'number', values: rowStart }],
    ['row_count', { representation: 'number', values: rowCount }]
  ])
  return {
    magic: 'GPQM3',
    header: {
      fields: ['row_start', 'row_count'],
      kind: 'geometry',
      // True by construction: the plain path refuses anything but GeoArrow-encoded
      // geometry before it gets this far (see `UnsupportedGeoParquetError`).
      encoding: 'geoarrow',
      rows: at
    },
    // `hilbertStart` is n+1 entries per FORMAT.md (one per row group plus a sentinel), all
    // zero: the file is not Hilbert-ordered as far as this reader knows, and nothing on the
    // plain path consults it.
    layers:
      n === 0
        ? []
        : [{ rowGroupCount: n, hilbertStart: new BigInt64Array(n + 1), fields }]
  }
}

/**
 * The `ViewPlan` that reads a whole file: level 0, every row group, no Hilbert ranges.
 *
 * Not a plan in the sense `query.ts#planView` means -- nothing was decided, because with no
 * manifest there is nothing to decide FROM. It exists so the plain path can hand
 * `streamViewPlan` the shape it expects, and so the row-group set arithmetic downstream
 * (`planKeys`/`retainKeys`, the per-row-group sublayers) is the same code on both paths.
 *
 * A file with no row groups yields `level: -1` and picks nothing, matching what `planView`
 * returns for a manifest with no layers -- which is the value `COGeoParquetLayer`'s `_load`
 * already treats as "draw nothing".
 */
export function plainPlan(manifest: Manifest): ViewPlan {
  const layer = manifest.layers[0]
  if (layer === undefined) {
    return {
      level: -1,
      picked: [],
      ranges: [],
      plannedRows: 0,
      estimatedRows: 0
    }
  }
  const rowCount = layer.fields.get('row_count')
  let rows = 0
  if (rowCount !== undefined) {
    for (const count of rowCount.values) rows += Number(count)
  }
  return {
    level: 0,
    picked: [
      {
        level: 0,
        groups: Array.from({ length: layer.rowGroupCount }, (_, i) => i)
      }
    ],
    ranges: [],
    // Every row is read and every row is expected on screen: there is no LOD filtering and
    // no viewport selection to discount by.
    plannedRows: rows,
    estimatedRows: rows
  }
}

/**
 * Guard against artifacts `@geoarrow/deck.gl-geoarrow` cannot render at all.
 *
 * That package recognises exactly six `geoarrow.*` extension names (point, linestring,
 * polygon, multipoint, multilinestring, multipolygon) -- verified directly against its
 * compiled source and `@geoarrow/geoarrow-js`'s: there is no WKB handling anywhere in
 * either package. A manifest whose header declares `encoding: "wkb"` (docs/FORMAT.md
 * "Output encoding") therefore describes a companion Parquet file
 * (`geometry: binary`, plain WKB) these layers cannot read at all -- without this guard,
 * `COGeoParquetLayer` would fetch real bytes, decode them, and silently render nothing,
 * with no indication why.
 *
 * A second, DISTINCT failure mode: a missing `encoding` key. The format's backward
 * compatibility rule says a header without it describes the older quantized
 * `x: int32, y: int32` column layout, not the `geometry: struct<x, y>` GeoArrow layout --
 * equally unrenderable, but for a different reason (wrong column layout entirely, not
 * "right layout, unsupported encoding"), so it gets its own message. Before concluding
 * that, the header's own `parquet_schema` is consulted when present: it is the geometry
 * column's Parquet schema copied from the file, so a group element there (a struct or list)
 * IS the GeoArrow layout and a `BYTE_ARRAY` leaf IS WKB, whichever way the `encoding` key
 * went missing. Only a header that says neither is refused as legacy.
 *
 * Called from `source.ts` wherever it obtains a manifest, so a rejected encoding
 * surfaces the same way for every caller of the source.
 */
export function assertRenderableEncoding(header: ManifestHeader): void {
  const encoding = header.encoding ?? encodingFromParquetSchema(header)
  if (encoding === 'geoarrow') return
  if (encoding === undefined) {
    throw new Error(
      "COGeoParquetLayer: this manifest's header has no `encoding` key and no `parquet_schema` " +
        "to infer it from, which per the format's backward-compatibility rule means the " +
        'companion Parquet file uses the legacy quantized `x: int32, y: int32` column layout -- ' +
        'not the `geometry: struct<x, y>` GeoArrow layout these layers read. Rebuild the ' +
        'artifact with a current writer, e.g. `co-geoparquet build <input> <output> --encoding geoarrow`.'
    )
  }
  if (encoding === 'wkb') {
    throw new Error(
      `COGeoParquetLayer: this manifest declares encoding "wkb", and ${WKB_UNSUPPORTED}`
    )
  }
  throw new Error(
    `COGeoParquetLayer: this manifest declares unrecognized encoding ${JSON.stringify(encoding)} -- ` +
      'expected "geoarrow" (the only encoding these layers can render), or no `encoding` key at ' +
      'all (legacy quantized layout, also unrenderable -- see the no-`encoding` case).'
  )
}

/**
 * What a header's `parquet_schema` says the geometry column's encoding is, for a header
 * that carries no `encoding` key: element 0 is the file's root group and element 1 the
 * geometry column itself, so a group there (it has children: `struct<x, y>` or a `list`
 * nesting of one) is GeoArrow and a `BYTE_ARRAY` leaf is WKB. `undefined` when there is no
 * `parquet_schema`, or it is not shaped like that -- the caller then falls back to the
 * format's rule for a missing key.
 */
function encodingFromParquetSchema(
  header: ManifestHeader
): 'geoarrow' | 'wkb' | undefined {
  const column = header.parquet_schema?.[1]
  if (column === undefined) return undefined
  if ((column.num_children ?? 0) > 0) return 'geoarrow'
  if (column.type === 'BYTE_ARRAY') return 'wkb'
  return undefined
}

/** Turn a deck.gl `Viewport.getBounds()` tuple (`[minX, minY, maxX, maxY]` in the
 *  viewport's own coordinate space, which for a `WebMercatorViewport` is lon/lat) into
 *  the `Bbox` shape `query.ts`'s `planView` expects (`[west, south, east, north]`).
 *  Trivial today, but named and tested so the seam between "what the viewport reports"
 *  and "what plan-building expects" is an explicit, checked assumption rather than an
 *  inline tuple reinterpretation at the call site -- exactly the kind of off-by-one-arg
 *  mistake that turns into a wrong fetch. */
export function viewportBoundsToBbox(
  bounds: readonly [number, number, number, number]
): Bbox {
  const [west, south, east, north] = bounds
  return [west, south, east, north]
}

/**
 * Identity of one ROW GROUP on screen, as `L{level}:{group}` -- the key a progressive
 * renderer holds its per-row-group Arrow batches and deck.gl sublayers under.
 *
 * `(level, group)` and not a row range: a row group's `[start, end)` row bounds are what
 * `RowGroupFetcher` receives, but its INDEX within the level is the shorter, stabler name
 * for the same thing, and both are properties of the file rather than of the viewport --
 * which is the property that matters here. A pan that keeps a row group selected produces
 * the same key, so the entry (and therefore the `data` object handed to deck.gl) survives
 * the view change and its GPU upload is not repeated.
 */
export function rowGroupKey(level: number, group: number): string {
  return `L${level}:${group}`
}

/** Every row group a `ViewPlan` selects, as {@link rowGroupKey} keys -- i.e. exactly what
 *  should be on screen once the plan has fully loaded. Levels with no picked groups
 *  contribute nothing (`planView` can pick a level and select none of its row groups). */
export function planKeys(plan: ViewPlan): Set<string> {
  const keys = new Set<string>()
  for (const { level, groups } of plan.picked) {
    for (const group of groups) keys.add(rowGroupKey(level, group))
  }
  return keys
}

/**
 * Drop every entry whose key the new plan no longer selects, keeping the rest AS THEY ARE;
 * returns the keys dropped.
 *
 * The two halves both matter, and for different reasons. Dropping is what makes stale
 * geometry disappear from the map the moment a new plan is known, before any of its own
 * reads have come back -- otherwise a pan leaves the previous view's row groups drawn
 * underneath the new one. Keeping is what makes a pan cheap: the surviving entries are the
 * SAME objects, so the deck.gl sublayers built from them get the identical `data` prop and
 * deck.gl skips re-uploading geometry that is already on the GPU. Replacing a shared
 * entry with an equal-but-new batch would be invisible on screen and cost a full re-upload
 * of everything the two views have in common -- which is most of the screen, on a pan.
 *
 * Mutates in place (the caller's map is long-lived state, not a value being derived) and
 * deliberately does NOT add the keys it was asked to keep: a key the new plan wants but
 * nothing has fetched yet has no entry to hold, and inventing one would mean rendering an
 * empty sublayer for it.
 */
export function retainKeys<T>(
  held: Map<string, T>,
  keep: ReadonlySet<string>
): string[] {
  const dropped: string[] = []
  for (const key of held.keys()) {
    if (!keep.has(key)) dropped.push(key)
  }
  for (const key of dropped) held.delete(key)
  return dropped
}

/**
 * Determine which `GeometryFamily` a `RecordBatch` carries, by reading its geometry
 * field's `ARROW:extension:name` metadata -- the same tag
 * `@geoarrow/deck.gl-geoarrow`'s own layers use for auto-inference (see `geoarrow.ts`'s
 * module docstring). This is how `COGeoParquetLayer` picks a sublayer WITHOUT ever being
 * told a geometry depth: the depth was already baked into the batch's schema by
 * `geoarrow.ts`'s `buildRecordBatch` (which itself infers it from what `fetchRowGroup`
 * returns), on the plain path from the file's `geo` encoding -- and this
 * function reads it back out as the one thing an actual GeoArrow-consuming deck.gl layer
 * cares about: which sublayer class to construct.
 *
 * The extension TAG identifies the column, as it does for deck.gl-geoarrow's own
 * inference; the `"geometry"` name is only a fallback that keeps the error below specific.
 */
export function familyForRecordBatch(batch: RecordBatch): GeometryFamily {
  for (const field of batch.schema.fields) {
    // All six GeoArrow extension names, `Multi*` mapping to the same family as its singular:
    // `@geoarrow/deck.gl-geoarrow`'s Scatterplot layer looks for POINT then MULTIPOINT, its
    // Path layer LINESTRING then MULTILINESTRING, its Polygon layers POLYGON then MULTIPOLYGON.
    const family = geoArrowType(
      field.metadata.get('ARROW:extension:name')
    )?.family
    if (family !== undefined) return family
  }
  const field = batch.schema.fields.find((f) => f.name === 'geometry')
  if (field === undefined) {
    throw new Error(
      'COGeoParquetLayer: RecordBatch has no field carrying a geoarrow.* ' +
        "ARROW:extension:name, and no 'geometry' field either -- was it built by " +
        "geoarrow.ts's buildRecordBatch?"
    )
  }
  const extensionName = field.metadata.get('ARROW:extension:name')
  if (extensionName === undefined) {
    throw new Error(
      "COGeoParquetLayer: RecordBatch's 'geometry' field has no ARROW:extension:name metadata -- " +
        "was it built by geoarrow.ts's buildRecordBatch?"
    )
  }
  throw new Error(
    `COGeoParquetLayer: unrecognized geometry extension name "${extensionName}"`
  )
}

export const DEFAULT_BUDGET = 60_000
/** Cap on the Hilbert ranges a view decomposes into; the layer's `maxRanges` default. */
export const DEFAULT_MAX_RANGES = 32
/** Thinning tolerance in screen pixels; the layer's `simplify` default. */
export const DEFAULT_SIMPLIFY = 1
