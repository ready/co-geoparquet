/**
 * The default {@link RowGroupFetcher}, built on hyparquet -- reachable as
 * `@cogp/render/hyparquet`, deliberately NOT from the main `@cogp/render` entry point.
 *
 * ## Why a separate export path
 *
 * Everything else in this package is Parquet-reader-agnostic on purpose: `view-plan.ts`
 * takes a `RowGroupFetcher`, `geoarrow.ts` takes a `FeatureBatch`, and neither has any
 * idea what produced the rows. That is the right design for the package -- a consumer with
 * parquet-wasm, DuckDB-WASM, or a server-side decoder should not be made to ship hyparquet
 * -- but taken literally it left `COGeoParquetLayer` unusable out of the box: the layer
 * pushed the byte-length probe, range coalescing, byte caching, the concurrency gate, the
 * abortable reads, the hyparquet decode and the per-row-group decode cache ALL onto the
 * `fetchRowGroup` prop, so any real consumer had to rebuild ~500 lines before they could
 * draw anything.
 *
 * A separate export path is what makes both true at once. `hyparquet` and
 * `hyparquet-compressors` are OPTIONAL peer dependencies (see package.json's
 * `peerDependenciesMeta`), so:
 *
 *   - `import { ... } from "@cogp/render"` pulls in no Parquet reader, exactly as before;
 *   - `import { createHyparquetFetcher } from "@cogp/render/hyparquet"` needs them, and
 *     npm tells the consumer so;
 *   - `layers.ts` reaches this module through a DYNAMIC `import("./hyparquet.js")`, only on
 *     the code path where a caller supplied no `fetchRowGroup` of their own -- a static
 *     import there would make hyparquet a hard requirement of the layer for everyone,
 *     including the callers who brought their own reader.
 *
 * The wire half of the job (coalescing, byte caching, concurrency, cancellation, the ETag
 * pin) lives in `buffer.ts`, which imports nothing at all; this module is the lid on top
 * that knows about Parquet, `geo` metadata, and how hyparquet shapes a decoded row.
 *
 * ## What it owns
 *
 *     probeObject           -- true byte length + the ETag every later read is pinned to
 *     parquetMetadataAsync  -- on the UNWRAPPED buffer: it produces what coalescing plans from
 *     coalescedBuffer(evictingCache(rangeBuffer(...)))   -- see buffer.ts for the ordering
 *     parquetRead           -- one call per row group, `rowStart`/`rowEnd` = its own bounds
 *     rowsToFeatureBatch    -- hyparquet's nested JS values -> geoarrow.ts's flat arrays
 *     createDecodeCache     -- the byte-bounded per-row-group decode cache
 */
import { parquetMetadataAsync, parquetRead } from "hyparquet";
import type { AsyncBuffer as HyparquetAsyncBuffer, FileMetaData } from "hyparquet";
import { compressors } from "hyparquet-compressors";

import {
  DEFAULT_CONCURRENCY,
  DEFAULT_RUN_BYTES,
  coalescedBuffer,
  createFetchStats,
  evictingCache,
  probeObject,
  rangeBuffer,
} from "./buffer.js";
import type { EtagEnforcement, FetchLike, FetchStats, IfMatchMode, Span } from "./buffer.js";
import type { COGeoParquetFetchStats } from "./layer-support.js";
import type { FeatureBatch, GeometryDepth } from "./geoarrow.js";
import type { Bbox } from "./query.js";
import type { RowGroupFetcher } from "./view-plan.js";

/** The only two columns this package's pipeline carries (docs/FORMAT.md "Output
 *  encoding": `geometry` + `lod_level`). Shared with the coalescing planner, which
 *  computes byte spans for exactly the columns `parquetRead` will select -- if the two
 *  lists drifted, every read would fall outside its planned span and pass through
 *  uncoalesced (correct, just three times as many requests), so they are one constant. */
export const DEFAULT_COLUMNS: readonly string[] = ["geometry", "lod_level"];

// ---- hyparquet -> FeatureBatch adapter -----------------------------------------------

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
export function rowsToFeatureBatch(rows: readonly unknown[][], depth: GeometryDepth): FeatureBatch {
  const lodLevel = new Uint8Array(rows.length);
  const offsets: number[][] = Array.from({ length: depth }, () => [0]);
  const xs: number[] = [];
  const ys: number[] = [];
  function recurse(node: unknown, level: number): void {
    if (level === depth) {
      const point = node as { x: number; y: number };
      xs.push(point.x);
      ys.push(point.y);
      return;
    }
    for (const child of node as Iterable<unknown>) recurse(child, level + 1);
    // Non-null: `offsets` has one entry per level below `depth`, and `level < depth` here.
    const count = level + 1 === depth ? xs.length : offsets[level + 1]!.length - 1;
    offsets[level]!.push(count);
  }
  for (let i = 0; i < rows.length; i++) {
    // Non-null: `i` indexes `rows` directly.
    const [geometry, lod_level] = rows[i]!;
    lodLevel[i] = Number(lod_level);
    recurse(geometry, 0);
  }
  return {
    lodLevel,
    x: Float64Array.from(xs),
    y: Float64Array.from(ys),
    offsets: offsets.map((a) => Int32Array.from(a)),
  };
}

// ---- geo metadata ---------------------------------------------------------------------

/**
 * GeoArrow list-nesting depth per GeoParquet geometry encoding.
 *
 * {@link rowsToFeatureBatch} needs a CONCRETE depth before it can walk hyparquet's decoded
 * rows, so leaving it undefined is not an option at this layer -- `view-plan.ts`'s
 * `depth ?? inferDepth` happens downstream of this, from the batch this module already
 * produced. A URL-loaded artifact could be any of the four shapes and a viewer has no
 * business being told which, so it asks the file.
 *
 * `encoding` here is the GeoParquet geometry encoding (`point`, `linestring`, ...) that
 * cogp's writer emits in the Parquet file's `geo` key/value metadata, NOT the manifest's
 * `encoding` header, which says `geoarrow` vs `wkb`. Two different fields, same name.
 */
const GEOARROW_DEPTH: Readonly<Record<string, GeometryDepth>> = {
  point: 0,
  linestring: 1, multipoint: 1,
  polygon: 2, multilinestring: 2,
  multipolygon: 3,
};

/** The footer's key/value metadata, as far as the `geo` readers below are concerned --
 *  satisfied by hyparquet's `FileMetaData`. */
export interface GeoCarryingMetadata {
  readonly key_value_metadata?: readonly { readonly key: string; readonly value?: string | undefined }[] | undefined;
}

interface GeoMetadata {
  readonly primary_column?: string;
  readonly columns?: Record<string, { readonly encoding?: string; readonly bbox?: unknown } | undefined>;
}

/** The Parquet file's parsed GeoParquet `geo` metadata, or `null` when it is absent or
 *  unparseable -- both of which are "this file does not say", not an error: the caller
 *  falls back to a configured depth (see {@link HyparquetFetcherOptions.depth}) or, for a
 *  bbox, simply keeps the current camera. */
export function geoMetadata(metadata: GeoCarryingMetadata): GeoMetadata | null {
  const raw = (metadata.key_value_metadata ?? []).find((e) => e.key === "geo");
  if (!raw?.value) return null;
  try {
    return JSON.parse(raw.value) as GeoMetadata;
  } catch {
    return null;
  }
}

/** GeoArrow nesting depth of the primary geometry column, from the file's own `geo`
 *  metadata; `undefined` when the file does not say (or says something unrecognised, e.g.
 *  `wkb`, which these layers cannot render anyway). */
export function depthFromParquet(metadata: GeoCarryingMetadata): GeometryDepth | undefined {
  const geo = geoMetadata(metadata);
  if (!geo) return undefined;
  const col = geo.primary_column ?? "geometry";
  const encoding = geo.columns?.[col]?.encoding;
  return encoding === undefined ? undefined : GEOARROW_DEPTH[encoding.toLowerCase()];
}

/** `[west, south, east, north]` the artifact covers, from its GeoParquet `geo` metadata --
 *  what frames a newly loaded artifact. `null` when the file carries no readable bbox, in
 *  which case a caller should keep the camera where it is rather than guess. */
export function bboxFromParquet(metadata: GeoCarryingMetadata): Bbox | null {
  const geo = geoMetadata(metadata);
  if (!geo) return null;
  const col = geo.primary_column ?? "geometry";
  const bbox = geo.columns?.[col]?.bbox;
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((v) => Number.isFinite(v))) return null;
  const [west, south, east, north] = bbox as number[];
  // Non-null: length was just checked to be exactly 4.
  return [west!, south!, east!, north!];
}

// ---- the decode cache -----------------------------------------------------------------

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
export const CACHE_BYTE_BUDGET = 192 * 1024 * 1024;

/** Rough retained size of a decoded batch, for bounding the cache by bytes not entries. */
function batchBytes(batch: FeatureBatch): number {
  let n = batch.x.byteLength + batch.y.byteLength + batch.lodLevel.byteLength;
  for (const o of batch.offsets) n += o.byteLength;
  return n;
}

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
export function createDecodeCache(
  { cacheBytes = CACHE_BYTE_BUDGET }: { readonly cacheBytes?: number } = {},
): DecodeCache {
  const entries = new Map<string, FeatureBatch>();
  let bytes = 0;
  let evicted = 0;
  return {
    get: (key) => entries.get(key),
    put(key, batch) {
      entries.set(key, batch);
      bytes += batchBytes(batch);
      while (bytes > cacheBytes && entries.size > 1) {
        // Non-null: `entries.size > 1`, so there is a first key.
        const oldest = entries.keys().next().value!;
        bytes -= batchBytes(entries.get(oldest)!);
        entries.delete(oldest);
        evicted += 1;
      }
    },
    clear() {
      entries.clear();
      bytes = 0;
    },
    get size() { return entries.size; },
    get bytes() { return bytes; },
    get evicted() { return evicted; },
  };
}

// ---- the fetcher -----------------------------------------------------------------------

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
export function createHyparquetFetcher(options: HyparquetFetcherOptions): HyparquetFetcher {
  const {
    parquetUrl, concurrency = DEFAULT_CONCURRENCY, cacheBytes = CACHE_BYTE_BUDGET,
    columns = DEFAULT_COLUMNS, runBytes = DEFAULT_RUN_BYTES, depth: fallbackDepth,
    ifMatch = "auto", fetchImpl,
  } = options;

  const cache = createDecodeCache({ cacheBytes });
  /** Zeroed until the probe resolves; replaced (not mutated) so `etag` is correct from the
   *  first read onwards. `stats()` reads through this box. */
  let stats: FetchStats = createFetchStats(null);
  let spans: readonly Span[] = [];

  /** Aborted by {@link HyparquetFetcher.dispose}: outranks the current plan's signal, so a
   *  disposed fetcher issues nothing even if the last plan it saw is still live. */
  const own = new AbortController();
  /** The most recent plan's signal (see the "Cancellation" section above). */
  let planSignal: AbortSignal | undefined;

  const opened = (async (): Promise<{ ready: HyparquetReady; file: HyparquetAsyncBuffer }> => {
    const probeOptions = fetchImpl === undefined
      ? { signal: own.signal }
      : { signal: own.signal, fetchImpl };
    const pin = await probeObject(parquetUrl, probeOptions);
    stats = createFetchStats(pin.etag);

    const base = evictingCache(rangeBuffer({
      url: parquetUrl,
      byteLength: pin.byteLength,
      etag: pin.etag,
      stats,
      concurrency,
      ifMatch,
      signal: () => (own.signal.aborted ? own.signal : planSignal),
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    }));
    const metadata = await parquetMetadataAsync(base);
    const file = coalescedBuffer(base, metadata, columns, { runBytes });
    spans = file.spans;

    // The file is authoritative about its own geometry nesting; the `depth` option is only
    // a fallback for an artifact whose `geo` metadata is missing or unrecognised.
    const derived = depthFromParquet(metadata) ?? fallbackDepth;
    if (derived === undefined) {
      throw new Error(
        `cannot determine the geometry nesting depth of ${parquetUrl}: it has no readable ` +
          "GeoParquet `geo` metadata (or declares an encoding these layers cannot render, " +
          "e.g. wkb) and no `depth` was configured. Pass `depth` if you know the artifact's " +
          "shape, or rebuild it with `cogp build <input> <output> --encoding geoarrow`.",
      );
    }
    return {
      ready: {
        metadata, depth: derived, bbox: bboxFromParquet(metadata),
        byteLength: pin.byteLength, etag: pin.etag,
      },
      file,
    };
  })();
  // A `ready` nobody awaits (e.g. a layer torn down before its first plan) must not become
  // an unhandled rejection; every real consumer still sees the failure through its own
  // `await`, or through `fetchRowGroup`.
  opened.catch(() => { /* reported to whoever awaits `ready` or calls `fetchRowGroup` */ });

  const fetchRowGroup: RowGroupFetcher = async ({ level, start, end, signal }) => {
    const { ready, file } = await opened;
    // Latched before any read is issued, so the reads this call triggers are cancellable by
    // the plan that asked for them.
    if (signal !== undefined) planSignal = signal;

    // `streamViewPlan` calls this once per row group, so `[start, end)` are that row
    // group's own row bounds -- the same key every view that selects it produces.
    const key = `${level}:${start}:${end}`;
    const cached = cache.get(key);
    if (cached) return cached;

    let rows: unknown[][] | undefined;
    await parquetRead({
      file,
      metadata: ready.metadata,
      columns: [...columns],
      rowStart: start,
      rowEnd: end,
      compressors,
      onComplete: (decoded) => { rows = decoded; },
    });
    if (signal?.aborted || own.signal.aborted) {
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    }
    if (rows === undefined) {
      // `parquetRead` resolving without calling `onComplete` would mean silently rendering
      // nothing for this row group, which is worse than failing.
      throw new Error(`hyparquet returned no rows for level ${level} rows [${start}, ${end})`);
    }
    const batch = rowsToFeatureBatch(rows, ready.depth);
    cache.put(key, batch);
    return batch;
  };

  return {
    fetchRowGroup,
    ready: opened.then((o) => o.ready),
    stats: () => ({
      ...stats,
      cachedRowGroups: cache.size,
      cacheBytes: cache.bytes,
      cacheEvicted: cache.evicted,
      coalescedSpans: spans.length,
    }),
    dispose() {
      own.abort();
      cache.clear();
    },
  };
}

export type { EtagEnforcement, FetchStats, IfMatchMode };
