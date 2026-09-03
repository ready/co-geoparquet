import type { FileMetaData } from "hyparquet";
import type { EtagEnforcement, FetchLike, FetchStats, IfMatchMode } from "./buffer.js";
import type { COGeoParquetFetchStats } from "./layer-support.js";
import type { FeatureBatch, GeometryDepth } from "./geoarrow.js";
import type { Bbox } from "./query.js";
import type { RowGroupFetcher } from "./view-plan.js";
/** The only two columns this package's pipeline carries (docs/FORMAT.md "Output
 *  encoding": `geometry` + `lod_level`). Shared with the coalescing planner, which
 *  computes byte spans for exactly the columns `parquetRead` will select -- if the two
 *  lists drifted, every read would fall outside its planned span and pass through
 *  uncoalesced (correct, just three times as many requests), so they are one constant. */
export declare const DEFAULT_COLUMNS: readonly string[];
/**
 * Turn one `parquetRead` result into the {@link FeatureBatch} shape `geoarrow.ts` builds
 * Arrow from.
 *
 * hyparquet decodes a GeoArrow `struct<x,y>` column to a plain JS object `{x, y}`, and a
 * `list<...>` column to a plain JS array of children (verified by reading hyparquet's
 * `assemble.js`: `invertStruct` builds a named object per struct row, `isListLike`
 * handling produces an array per list row) -- so a LineString's `geometry` value is an
 * array of `{x,y}` objects, a Polygon's is an array of arrays of `{x,y}`, and a
 * MultiPolygon's one level deeper again. This walks that nested JS value generically to
 * the known `depth` and produces the flat `x`/`y`/`offsets` arrays `FeatureBatch` wants,
 * mirroring its OUTERMOST-FIRST offsets convention.
 *
 * Depth-generic on purpose, same reasoning as `geoarrow.ts#selectLevel`'s own docstring:
 * hand-special-casing depths 1-2 only, then hitting a real depth-3 dataset (LA building
 * footprints are exactly that), is the bug class this avoids.
 *
 * `rows` is hyparquet's default `rowFormat: "array"` output, ordered by the `columns`
 * array that was requested -- i.e. `[geometry, lod_level]` for {@link DEFAULT_COLUMNS}.
 */
export declare function rowsToFeatureBatch(rows: readonly unknown[][], depth: GeometryDepth): FeatureBatch;
/** The footer's key/value metadata, as far as the `geo` readers below are concerned --
 *  satisfied by hyparquet's `FileMetaData`. */
export interface GeoCarryingMetadata {
    readonly key_value_metadata?: readonly {
        readonly key: string;
        readonly value?: string | undefined;
    }[] | undefined;
}
interface GeoMetadata {
    readonly primary_column?: string;
    readonly columns?: Record<string, {
        readonly encoding?: string;
        readonly bbox?: unknown;
    } | undefined>;
}
/** The Parquet file's parsed GeoParquet `geo` metadata, or `null` when it is absent or
 *  unparseable -- both of which are "this file does not say", not an error: the caller
 *  falls back to a configured depth (see {@link HyparquetFetcherOptions.depth}) or, for a
 *  bbox, simply keeps the current camera. */
export declare function geoMetadata(metadata: GeoCarryingMetadata): GeoMetadata | null;
/** GeoArrow nesting depth of the primary geometry column, from the file's own `geo`
 *  metadata; `undefined` when the file does not say (or says something unrecognised, e.g.
 *  `wkb`, which these layers cannot render anyway). */
export declare function depthFromParquet(metadata: GeoCarryingMetadata): GeometryDepth | undefined;
/** `[west, south, east, north]` the artifact covers, from its GeoParquet `geo` metadata --
 *  what frames a newly loaded artifact. `null` when the file carries no readable bbox, in
 *  which case a caller should keep the camera where it is rather than guess. */
export declare function bboxFromParquet(metadata: GeoCarryingMetadata): Bbox | null;
/**
 * Decoded row-group cache budget, in bytes.
 *
 * The cache was once an unbounded `Map`, which is fine while a view keeps re-selecting the
 * same row groups -- 36 entries in a logged session -- and fatal once panning makes every
 * plan select DIFFERENT ones. Each entry retains a fully decoded batch: float64 x/y plus
 * offsets, far larger than the compressed bytes that produced it. A continental pan crashed
 * the tab with rendering disabled and the basemap off, which is what isolated it to here.
 *
 * Bounded by BYTES rather than entry count because row-group sizes vary by two orders of
 * magnitude: 24 entries of 10k rows and 24 of 1M rows are not the same commitment. 192 MiB
 * is comfortably more than any single view needs (a statewide buildings view decodes to
 * ~20 MB) and comfortably less than a tab's budget.
 */
export declare const CACHE_BYTE_BUDGET: number;
/** The byte-bounded per-row-group decode cache. See {@link CACHE_BYTE_BUDGET}. */
export interface DecodeCache {
    get(key: string): FeatureBatch | undefined;
    put(key: string, batch: FeatureBatch): void;
    clear(): void;
    /** Entries held. */
    readonly size: number;
    /** Sum of {@link batchBytes} over the entries held. */
    readonly bytes: number;
    /** Entries evicted so far this session -- a number that climbs steadily means the budget
     *  is too small for the way this app pans, and every eviction is a re-decode later. */
    readonly evicted: number;
}
/**
 * One entry per ROW GROUP, because that is what the streaming path asks for: a row group's
 * `level:start:end` is a property of the file, not of the viewport, so a pan re-uses every
 * entry for a row group it still selects. (While this was keyed by `loadViewPlan`'s
 * coalesced RUNS, a pan that moved one run boundary invalidated every row group in that run
 * and re-decoded all of them -- nested-object assembly over ~1.6M vertices for a statewide
 * view.)
 *
 * Insertion order is eviction order (`Map` preserves it), which for a pan is close enough
 * to LRU without tracking access times. The last entry is never evicted: a row group bigger
 * than the whole budget must still be returnable.
 */
export declare function createDecodeCache({ cacheBytes }?: {
    readonly cacheBytes?: number;
}): DecodeCache;
/** What {@link HyparquetFetcher.ready} resolves to once the object has been probed and its
 *  footer read -- everything a caller needs to frame and describe the artifact. */
export interface HyparquetReady {
    /** The Parquet footer, as `parquetMetadataAsync` decoded it. */
    readonly metadata: FileMetaData;
    /** GeoArrow nesting depth of the `geometry` column (0 Point .. 3 MultiPolygon). */
    readonly depth: GeometryDepth;
    /** `[west, south, east, north]` from the file's `geo` metadata, or `null` if it has
     *  none -- a caller framing the artifact should keep its camera in that case. */
    readonly bbox: Bbox | null;
    /** True entity size, from a Range response rather than HEAD (see `probeObject`). */
    readonly byteLength: number;
    /** The object version every range read is pinned to, or `null` if the host exposes no
     *  `ETag` and reads therefore proceed unpinned. */
    readonly etag: string | null;
}
/** {@link FetchStats} plus what this module's own two caches are doing (see
 *  {@link createDecodeCache} and `buffer.ts`'s `planSpans`). Declared in
 *  `layer-support.ts` -- which has no hyparquet dependency -- so `layers.ts` can type its
 *  `onFetcher` prop against it without making hyparquet a hard requirement of the layer. */
export type HyparquetStats = COGeoParquetFetchStats;
export interface HyparquetFetcherOptions {
    /** The companion Parquet file. Must serve HTTP Range requests; cross-origin it must also
     *  allow the `Range` header and expose `Content-Range` (and, for the version pin,
     *  `ETag`) via CORS. */
    readonly parquetUrl: string;
    /** Range reads in flight at once. See `buffer.ts`'s module docstring for why the default
     *  is 8 and why 16-32 is right behind an HTTP/2 CDN. */
    readonly concurrency?: number;
    /** Decode-cache budget in bytes; defaults to {@link CACHE_BYTE_BUDGET} (192 MiB). */
    readonly cacheBytes?: number;
    /** Top-level columns to read; defaults to {@link DEFAULT_COLUMNS}. Whatever is passed is
     *  also what the coalescing planner plans spans for, so the two cannot drift. */
    readonly columns?: readonly string[];
    /** Bytes of consecutive row-group spans that may be bridged into one request; defaults
     *  to 0. See `buffer.ts`'s `DEFAULT_RUN_BYTES` for the measurements. */
    readonly runBytes?: number;
    /** Fallback GeoArrow nesting depth for an artifact whose Parquet carries no readable
     *  GeoParquet `geo` metadata. The file is authoritative when it says anything at all;
     *  this only covers the case where it does not, and without either the fetcher cannot
     *  walk hyparquet's nested rows and fails loudly rather than guessing. */
    readonly depth?: GeometryDepth;
    /** See `buffer.ts`'s `RangeBufferOptions.ifMatch`. */
    readonly ifMatch?: IfMatchMode;
    /** Defaults to the global `fetch`; injectable for tests, auth headers, or a proxy. */
    readonly fetchImpl?: FetchLike;
}
/**
 * A ready-to-use {@link RowGroupFetcher} plus the handles a UI needs around it: what the
 * artifact turned out to be (`ready`), what has crossed the wire (`stats`), and a way to
 * stop (`dispose`).
 */
export interface HyparquetFetcher {
    /** Pass straight to `COGeoParquetLayer`'s `fetchRowGroup` prop, or to `streamViewPlan`. */
    readonly fetchRowGroup: RowGroupFetcher;
    /** Resolves once the object has been probed and its footer read; rejects if it cannot
     *  be. Safe to await many times, and awaited internally by `fetchRowGroup`, so a caller
     *  never has to sequence the two. */
    readonly ready: Promise<HyparquetReady>;
    /** A SNAPSHOT of the counters -- copied, so a caller can diff two of them. */
    stats(): HyparquetStats;
    /** Cancel every in-flight read and drop the decode cache. Call this when the dataset is
     *  replaced or the view is torn down: a plan can be hundreds of range requests, and
     *  nothing will consume them. The fetcher is not reusable afterwards. */
    dispose(): void;
}
/**
 * Build the default {@link RowGroupFetcher} for a cogp companion Parquet file.
 *
 * The whole stack, in the order it is layered (see `buffer.ts`'s module docstring for why
 * this order and not another):
 *
 *   1. {@link probeObject} -- the true byte length (from a Range response, because HEAD
 *      reports the COMPRESSED size on a compressing server) and the `ETag` every later
 *      read is pinned to.
 *   2. `parquetMetadataAsync` on the UNWRAPPED cache-and-abort buffer. Necessarily
 *      unwrapped: the footer is what the coalescing wrapper plans FROM. (It would pass
 *      through anyway -- the footer lies outside every column-chunk span -- but the
 *      ordering is the point.)
 *   3. `coalescedBuffer(evictingCache(rangeBuffer(...)))`, planned for `columns`.
 *   4. `parquetRead` per row group, with that row group's own `rowStart`/`rowEnd`.
 *   5. {@link rowsToFeatureBatch}, then the byte-bounded {@link createDecodeCache}.
 *
 * ## Cancellation
 *
 * `RowGroupFetcher` receives the current plan's `signal` per call, and `streamViewPlan`
 * dispatches every row group of a plan with the SAME signal -- so latching the most
 * recently seen one and letting `rangeBuffer` read it per request cancels exactly the
 * superseded plan's reads, which is what the viewer's `() => state.abort.signal` did by
 * hand. A read that has not been issued yet is simply never issued; one already in flight
 * is aborted; and a batch that finished decoding after its plan was superseded is NOT
 * cached, because a cache hit means "decoded for the current plan".
 */
export declare function createHyparquetFetcher(options: HyparquetFetcherOptions): HyparquetFetcher;
export type { EtagEnforcement, FetchStats, IfMatchMode };
//# sourceMappingURL=hyparquet.d.ts.map