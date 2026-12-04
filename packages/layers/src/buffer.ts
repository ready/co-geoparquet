/**
 * The range-fetch stack: everything between "a URL that serves HTTP Range requests" and
 * "an AsyncBuffer a Parquet reader can read column chunks out of".
 *
 * This lives in the package rather than behind `COGeoParquetLayer`'s `fetchRowGroup` prop
 * because every real consumer would otherwise have to rebuild it. That prop is the right
 * seam for the DECODE, where staying Parquet-reader-agnostic matters, and the wrong one for
 * the wire: coalescing, byte caching, concurrency and cancellation are properties of
 * reading a cloud object over ranges, not of any particular Parquet reader -- so they
 * belong here, and `hyparquet.ts` (the one module that does know about a Parquet reader)
 * is a thin lid on top.
 *
 * **Deliberately dependency-free.** Not even hyparquet's types: the AsyncBuffer shape
 * below is hyparquet's `{ byteLength, slice(start, end) }` contract restated locally, so
 * `@ready.net/co-geoparquet-layers`'s main entry point stays free of a Parquet dependency (see `index.ts`)
 * and this module can be unit tested with a fake `fetch` and no network at all. The
 * footer-metadata types are likewise the minimal structural subset `planSpans` reads,
 * which hyparquet's own `FileMetaData` satisfies.
 *
 * ## The layering, and why it is this order
 *
 *     coalescedBuffer(evictingCache(rangeBuffer(url, ...)), metadata, columns)
 *
 * `coalescedBuffer` is the OUTERMOST wrapper. The span fetch is the thing that actually
 * crosses the wire, so it is the thing that has to be cancellable, byte-cached and
 * counted: putting coalescing outside `evictingCache` means spans are cached under their
 * own stable keys (they are a pure function of the footer, so the same span key recurs
 * across plans), and outside `rangeBuffer` means one span fetch takes one slot in the
 * concurrency gate, dies with its plan's abort signal, and the stats counters keep
 * counting real requests and real bytes because sub-slices never reach that layer at all.
 * The reverse order (`evictingCache` outermost) would cache per-CHUNK sub-slices and leave
 * the span itself uncached, so a chunk request arriving after its span's in-flight promise
 * settled would refetch the whole span; and coalescing INSIDE `rangeBuffer` would let the
 * gate admit sub-slices, so 3 of every 4 "requests" it counted would be memory reads.
 *
 * ## Concurrency: why the default is 8, and when to raise it
 *
 * One plan can select hundreds of row groups, and a Parquet reader then issues every column
 * chunk of every one of them concurrently: a wide view of a large file at a generous row
 * budget can mean a thousand or more simultaneous fetches for the geometry leaves alone. A
 * browser opens only ~6 connections per origin over HTTP/1.1, so everything beyond that
 * sits in the connection pool holding promises and response buffers; zoom a few times
 * before they drain and there are thousands live, which is enough to bring a tab down.
 * The default cap of 8 sits just ABOVE that ~6 so a connection never idles waiting for the
 * queue to release the next read, and low enough that a superseded plan's unissued reads
 * are simply never issued rather than issued and then aborted (cancellation cannot undo
 * work already dispatched).
 *
 * The reason request COUNT is what the coalescer and this gate are both aimed at, rather
 * than transferred bytes: for the small (tens-of-KB) chunks a column-selective read
 * produces, a browser session over HTTP/1.1 spends almost all of a request's wall clock
 * queueing behind that per-origin limit, not transferring. Cross-origin there is also a
 * CORS preflight, but a host that sets `Access-Control-Max-Age` makes it cacheable, so only
 * the first range read of a session pays the extra round trip.
 *
 * Behind an HTTP/2 front (CloudFront, or any modern CDN) the ~6-connection limit does not
 * exist -- one connection multiplexes -- and this gate becomes the ONLY limiter, at which
 * point 8 is leaving throughput on the floor: 16-32 is the range to try. Hence
 * {@link RangeBufferOptions.concurrency} is an option rather than a constant.
 *
 * ## Pinning reads to the object's version
 *
 * A host that serves these objects as immutable (`Cache-Control: public, max-age=31536000,
 * immutable` alongside an `ETag`) is the common case, and both the browser's HTTP cache
 * (which caches 206 responses per URL+range) and {@link evictingCache} are keyed by URL and
 * range ONLY. So if the object is overwritten mid-session -- a rebuilt file published to
 * the same key -- a view can be assembled from a mix of old cached ranges and newly fetched ones,
 * with no error anywhere: the footer says one thing, the column chunks are from another
 * file, and the result is wrong geometry or a decode failure with a nonsensical message.
 * {@link probeObject} therefore captures the `ETag` with the byte length, and
 * {@link rangeBuffer} pins every subsequent read to it; a mismatch surfaces as
 * {@link ObjectChangedError}, which says what happened and that the page must be reloaded.
 * See {@link RangeBufferOptions.ifMatch} for the two mechanisms and why there are two.
 */

/** A value a caller may have to await, or may already have. Mirrors hyparquet's own
 *  `Awaitable`, restated so this module imports nothing. */
export type Awaitable<T> = T | Promise<T>;

/** The file-like object a Parquet reader reads through: hyparquet's `AsyncBuffer`
 *  contract, defined locally so this module has no hyparquet dependency (a consumer's
 *  hyparquet `AsyncBuffer` is structurally identical, so no adapter is needed). */
export interface AsyncBuffer {
  readonly byteLength: number;
  /**
   * `signal`, an extension of hyparquet's contract (which never passes it), is the
   * cancellation of the read that wants these bytes. When given it takes precedence over
   * the accessor a layer was built with: {@link rangeBuffer} issues with it, and the
   * memoising layers ask IT whether a shared read's abort was this caller's own (see
   * {@link ForeignAbortOptions}). That is what lets several reads with independent
   * lifetimes share one stack -- each request carries its own read's signal rather than
   * consulting a single "current" one that some other read may have aborted.
   */
  slice(start: number, end?: number, signal?: AbortSignal): Awaitable<ArrayBuffer>;
}

/** One contiguous byte range to fetch as a single request, covering `groups` row groups'
 *  worth of selected column chunks. */
export interface Span {
  readonly start: number;
  /** Exclusive. */
  readonly end: number;
  readonly groups: number;
}

/** An {@link AsyncBuffer} that also reports how the footer was planned, for a HUD or a
 *  diagnostics dump: with `runBytes = 0` this length is the file's row-group count, and
 *  the request count should stay near one per row group READ. */
export interface CoalescedBuffer extends AsyncBuffer {
  readonly spans: readonly Span[];
}

// ---- footer metadata: the minimal structural subset `planSpans` reads ----------------
//
// int64 thrift fields arrive as BigInt from hyparquet, so every numeric field admits both
// and is normalised at the point of use (`0n` is falsy, which is why the `||` in
// `planSpans` still picks the right offset).

/** One column chunk's metadata, as far as span planning is concerned. */
export interface ColumnChunkMetaData {
  readonly path_in_schema: readonly string[];
  readonly data_page_offset: number | bigint;
  readonly dictionary_page_offset?: number | bigint | undefined;
  readonly total_compressed_size: number | bigint;
}

/** One column chunk of one row group. `file_path`, when set, means the chunk lives in
 *  ANOTHER file entirely -- which hyparquet rejects outright, so leaving such a chunk out
 *  of the span keeps the pass-through path honest. */
export interface ColumnChunk {
  readonly file_path?: string | undefined;
  readonly meta_data?: ColumnChunkMetaData | undefined;
}

export interface RowGroupFooter {
  readonly columns: readonly ColumnChunk[];
}

/** The Parquet footer, structurally -- satisfied by hyparquet's `FileMetaData`. */
export interface FooterMetadata {
  readonly row_groups?: readonly RowGroupFooter[] | undefined;
}

/**
 * One byte span per row group, covering exactly the selected top-level columns.
 *
 * ## Why this exists at all
 *
 * hyparquet coalesces adjacent column chunks into one range read only when `columns` is
 * UNSET (`src/plan.js#parquetPlanGroup`: the `run` accumulator that merges chunks up to its
 * own 2MB `runLimit` sits in the `else` branch of `else if (columns)`, which pushes every
 * selected chunk's range as its own fetch). This package selects `["geometry"]`, plus
 * `lod_level` on files that have it (it is opt-in) and any attribute columns the caller
 * asked for -- and co-geoparquet writes those leaf columns adjacently at the end of every
 * row group, so each row group costs one range request per chunk (`geometry.x`,
 * `geometry.y`, and the small `lod_level` chunk where present) when one request over a
 * contiguous span would do. That is a 2x request multiplier for geometry alone, 3x with
 * `lod_level`, and it grows linearly with the plan: a wide view selecting hundreds of row
 * groups issues hundreds of requests more than it needs to.
 *
 * Dropping `columns` to get hyparquet's own coalescing is not an option: it would also
 * decode every passthrough attribute column in the file (the bulk of the bytes).
 *
 * ## Why FROM METADATA, not reactively
 *
 * A read-ahead layer that reacts to one `slice` at a time loses badly: both "coalesce
 * nearby ranges" and "read ahead a fixed window" roughly double wall clock against no
 * coalescing at all, while fetching many times the bytes (a fixed-window read-ahead can
 * pull more than the whole file over a single view).
 *
 * hyparquet does not request bytes in ascending file order -- it walks column chunks -- so
 * a forward read-ahead is discarded before the next request needs it, and widening a
 * request to span cached blocks re-downloads what is already held. But the full set of
 * ranges a read will ask for is knowable UP FRONT: it is a pure function of the footer
 * metadata and the selected columns, computed by exactly the arithmetic `parquetPlanGroup`
 * itself uses (`dictionary_page_offset || data_page_offset`, `total_compressed_size`,
 * `path_in_schema[0]`). So this plans spans first and {@link coalescedBuffer} answers
 * `slice` from them, fetching each span at most once. Nothing is ever fetched that the
 * reader did not ask for, except the bytes deliberately bridged by `runBytes`.
 *
 * A span is the union of the chunk ranges of the columns this read will touch, so with
 * `runBytes = 0` the coalesced fetch transfers the same bytes as the individual chunk
 * fetches it replaces, plus only whatever sits BETWEEN those chunks inside the row group
 * (nothing, for co-geoparquet's layout). `runBytes > 0` additionally merges consecutive row-group
 * spans into one run while the run stays under that many bytes; see
 * {@link DEFAULT_RUN_BYTES} for why the default is 0.
 *
 * @param metadata footer metadata, e.g. from hyparquet's `parquetMetadataAsync`
 * @param columns top-level column names, as passed to `parquetRead`; `undefined` selects all
 * @returns ascending, non-overlapping spans
 */
export function planSpans(
  metadata: FooterMetadata,
  columns: readonly string[] | undefined,
  { runBytes = DEFAULT_RUN_BYTES }: { readonly runBytes?: number } = {},
): Span[] {
  const spans: { start: number; end: number; groups: number }[] = [];
  for (const rowGroup of metadata.row_groups ?? []) {
    let start = Infinity;
    let end = -Infinity;
    for (const chunk of rowGroup.columns ?? []) {
      const meta = chunk.meta_data;
      // A chunk with no metadata, one this read does not select, or one that lives in
      // another file contributes nothing.
      if (!meta || chunk.file_path) continue;
      if (columns && !columns.includes(meta.path_in_schema[0] ?? "")) continue;
      // Same expression as `parquetPlanGroup`: the dictionary page precedes the data pages
      // when present, and `total_compressed_size` covers both. These are int64 fields, so
      // they can arrive as BigInt (`0n` is falsy, which is why `||` still picks the right
      // one) -- normalise before any arithmetic.
      const offset = Number(meta.dictionary_page_offset || meta.data_page_offset);
      const size = Number(meta.total_compressed_size);
      if (!Number.isFinite(offset) || !Number.isFinite(size)) continue;
      if (offset < start) start = offset;
      if (offset + size > end) end = offset + size;
    }
    if (end > start) spans.push({ start, end, groups: 1 });
  }

  return sortAndMergeRuns(spans, runBytes);
}

/**
 * The manifest-driven twin of {@link planSpans}: one span per already-known byte range.
 *
 * A layout 0.2 manifest records the geometry column group's `[start, end)` for
 * every row group (`manifest.ts`'s `geometrySpan`), which is precisely what `planSpans`
 * spends a footer read to reconstruct. So the footer-free path hands those ranges here
 * instead, and everything downstream -- the sort, the run merging, {@link spanBuffer}'s
 * binary search -- is the same code. Keeping the two entry points on one merger is what
 * stops the footer path and the manifest path from planning differently for the same file
 * (the equality is asserted in buffer.test.ts).
 *
 * @param ranges half-open `[start, end)` byte ranges; order does not matter, empty and
 *               inverted ranges are dropped
 * @returns ascending spans, merged into runs per `runBytes` exactly as `planSpans` does
 */
export function planSpansFromRanges(
  ranges: readonly (readonly [number, number])[],
  { runBytes = DEFAULT_RUN_BYTES }: { readonly runBytes?: number } = {},
): Span[] {
  const spans: { start: number; end: number; groups: number }[] = [];
  for (const [start, end] of ranges) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    spans.push({ start, end, groups: 1 });
  }
  return sortAndMergeRuns(spans, runBytes);
}

/** Sort ascending by `start`, then merge consecutive spans into runs while a run stays
 *  under `runBytes`. Sorting is not redundant even though both callers' inputs are
 *  normally already in file order: {@link spanBuffer}'s lookup is a binary search over
 *  `start`, and neither the Parquet format nor the manifest promises ascending offsets. */
function sortAndMergeRuns(
  spans: { start: number; end: number; groups: number }[],
  runBytes: number,
): Span[] {
  spans.sort((a, b) => a.start - b.start);
  if (runBytes <= 0) return spans;

  const runs: { start: number; end: number; groups: number }[] = [];
  for (const span of spans) {
    const run = runs[runs.length - 1];
    if (run && span.end - run.start <= runBytes) {
      run.end = Math.max(run.end, span.end);
      run.groups++;
    } else {
      runs.push({ ...span });
    }
  }
  return runs;
}

/**
 * How many bytes of CONSECUTIVE row-group spans {@link coalescedBuffer} may bridge into a
 * single request; 0 coalesces within a row group only, which is the default and why.
 *
 * Every setting decodes identically -- the choice only moves requests against bytes.
 *
 * `runBytes = 0` is the whole win and none of the cost: it cuts requests by 2x (the two
 * geometry leaf chunks become one; 3x on a file that also carries `lod_level`) for
 * BYTE-IDENTICAL transfers, so wall clock can only improve. Merging further does buy another
 * several-fold reduction in requests on a wide view, but on a low-latency origin that does
 * not translate into wall clock, and the bytes it adds are worst exactly where a viewer
 * spends most of its time: zoomed in, a plan selects a few scattered row groups, so a merged
 * run bridges neighbours nobody asked for -- an order of magnitude more bytes for no
 * reduction in requests at all. Left as a knob rather than deleted because the balance flips
 * for a high-latency origin without a cacheable preflight, where a request costs more than
 * the bytes it drags along; 1 MB is the setting to try first if so.
 */
export const DEFAULT_RUN_BYTES = 0;

// ---- foreign aborts -------------------------------------------------------------------

/** How a memoising layer finds the signal of the plan a read belongs to NOW: the same
 *  accessor {@link RangeBufferOptions.signal} takes, and normally the very same function. */
export type SignalSource = () => AbortSignal | undefined;

/**
 * What {@link spanBuffer} and {@link evictingCache} need in order to tell an abort that is
 * THEIR CALLER'S cancellation from one that belongs to a plan that has already been
 * replaced.
 *
 * Both layers memoise an in-flight read so concurrent callers share one request -- which is
 * the point of them, and also a hazard, because the promise they share is tied to whichever
 * plan happened to issue it. The failure it produces in a browser: plan 1 issues a set of
 * span reads, the camera is re-framed, plan 2 selects the SAME row groups and every one of
 * its reads joins a promise of plan 1's, and plan 1's abort then rejects all of them.
 * Plan 2's own signal was not aborted, so nothing retries and nothing recognises it as
 * cancellation either: a partial view on screen, nothing in flight, no error. On a fast
 * origin plan 1's reads settle before plan 2 starts, which is why this does not reproduce
 * against a local server.
 *
 * So a rejection that {@link isAbort}s while the CURRENT plan is still live is not an
 * answer, it is a read that must be re-issued -- once (see {@link retryForeignAbort}), and
 * it picks up the live plan's signal for free because {@link rangeBuffer} reads `signal()`
 * at issue time. A caller whose own plan is gone still gets its `AbortError`.
 *
 * Both fields are optional, and omitting `signal` disables the mechanism entirely: with
 * no way to ask "is the plan that wants these bytes still live?" there is no such thing as a
 * foreign abort, so the entry is dropped and the waiter simply rejected.
 */
export interface ForeignAbortOptions {
  /** Read at REJECTION time, so it names the plan that is current then. A per-call
   *  `signal` passed to `slice` takes precedence: it names the waiter's own read. */
  readonly signal?: SignalSource | undefined;
  /** Mutated in place; only {@link FetchStats.retriedAfterForeignAbort} is touched. Share
   *  the object the rest of the stack counts into. */
  readonly stats?: { retriedAfterForeignAbort: number } | undefined;
}

/**
 * Run a memoised read, and re-issue it ONCE if the promise it returned was aborted by a
 * plan other than the one that is current now.
 *
 * `attempt` must re-enter the memo (i.e. be the memo lookup itself, not the raw read): the
 * rejection has already dropped the dead entry by the time this handler runs -- the
 * eviction hook is registered when the entry is created, so it runs first -- which is what
 * makes the second call issue a fresh read, and what makes concurrent waiters share ONE
 * re-issued read rather than each starting their own.
 *
 * Bounded at one retry, deliberately: a waiter that retried on every abort would loop for
 * as long as a user keeps zooming, re-issuing reads nobody is waiting for any more.
 */
function retryForeignAbort<T>(
  attempt: () => Promise<T>,
  { signal: accessor, stats }: ForeignAbortOptions,
  own?: AbortSignal,
): Promise<T> {
  const first = attempt();
  const getSignal: SignalSource | undefined = own === undefined ? accessor : () => own;
  if (getSignal === undefined) return first;
  return first.catch((e: unknown) => {
    if (!isAbort(e) || getSignal()?.aborted === true) throw e;
    if (stats) stats.retriedAfterForeignAbort += 1;
    return attempt();
  });
}

/**
 * An {@link AsyncBuffer} that answers a read from a whole precomputed span, fetched once --
 * with the spans planned from the Parquet footer.
 *
 * Anything outside every known span -- the footer, the `PAR1` probe, column/offset
 * indexes -- passes straight through, which is why the footer read that PRODUCES
 * `metadata` can safely use the inner buffer directly.
 *
 * A thin wrapper over {@link spanBuffer}, which is the same thing over spans a caller
 * already has (the footer-free path plans them from the manifest instead; see
 * {@link planSpansFromRanges}).
 *
 * @param inner the buffer span fetches go to (cache-and-abort; see the module docstring
 *              for why this wrapper goes OUTSIDE those, not inside)
 * @param metadata footer metadata, e.g. from hyparquet's `parquetMetadataAsync`
 * @param columns top-level column names, as passed to `parquetRead`
 */
export function coalescedBuffer(
  inner: AsyncBuffer,
  metadata: FooterMetadata,
  columns: readonly string[] | undefined,
  options: { readonly runBytes?: number } & ForeignAbortOptions = {},
): CoalescedBuffer {
  const { runBytes = DEFAULT_RUN_BYTES } = options;
  return spanBuffer(inner, planSpans(metadata, columns, { runBytes }), options);
}

/**
 * An {@link AsyncBuffer} that answers a read from a whole precomputed span, fetched once.
 *
 * The span-answering half of {@link coalescedBuffer}, taking the spans directly so the
 * footer-free path can supply the ones it planned from the manifest
 * ({@link planSpansFromRanges}) without a footer to plan from. Everything the wrapper
 * does -- one fetch per span shared by every read inside it, sub-slicing in memory,
 * pass-through for anything outside every span -- is here.
 *
 * @param inner the buffer span fetches go to (cache-and-abort; see the module docstring)
 * @param spans ascending, non-overlapping spans
 * @param options how to tell a superseded plan's abort from this caller's own -- see
 *                {@link ForeignAbortOptions}, and omit to pass every abort straight through
 */
export function spanBuffer(
  inner: AsyncBuffer,
  spans: readonly Span[],
  options: ForeignAbortOptions = {},
): CoalescedBuffer {
  /** Span index -> the fetch currently in flight for it, so the 3 column chunks of one row
   *  group share one request. Dropped once settled: reuse across plans is the byte cache's
   *  job ({@link evictingCache} holds the resolved buffer under the same span key), and
   *  pinning a settled entry here would recreate the very hazard that cache exists to
   *  avoid -- an abort mid-plan replayed to every later reader of that span.
   *
   *  An UNSETTLED entry is shared across plans, though, and must be: two plans selecting
   *  the same row group is the common case, and one request is the point. What that costs
   *  is the possibility of joining a promise whose plan then dies -- which is why `slice`
   *  goes through {@link retryForeignAbort} rather than straight to `fetchSpan`. */
  const inflight = new Map<number, Promise<ArrayBuffer>>();

  /** Index of the span containing `[start, end)`, or -1. Binary search for the last span
   *  starting at or before `start`; spans are non-overlapping, so that is the only
   *  candidate. */
  const spanFor = (start: number, end: number): number => {
    let lo = 0;
    let hi = spans.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid]!.start <= start) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found >= 0 && end <= spans[found]!.end ? found : -1;
  };

  const fetchSpan = (i: number, signal: AbortSignal | undefined): Promise<ArrayBuffer> => {
    let promise = inflight.get(i);
    if (!promise) {
      // `Promise.resolve`: an AsyncBuffer may legally return the buffer synchronously
      // (`evictingCache` does, for a small whole-file read), and `.then` below needs a
      // promise either way. Issued with the signal of the caller that created the entry.
      promise = Promise.resolve(inner.slice(spans[i]!.start, spans[i]!.end, signal));
      inflight.set(i, promise);
      const forget = (): void => { if (inflight.get(i) === promise) inflight.delete(i); };
      promise.then(forget, forget);
    }
    return promise;
  };

  return {
    byteLength: inner.byteLength,
    spans,
    slice(start: number, end?: number, signal?: AbortSignal): Awaitable<ArrayBuffer> {
      const hi = end ?? inner.byteLength;
      const i = spanFor(start, hi);
      if (i < 0) return inner.slice(start, end, signal);
      // Through the retry, not straight to the memo: the promise this caller is about to
      // join may belong to a plan that is already dead (see {@link ForeignAbortOptions}).
      const promise = retryForeignAbort(() => fetchSpan(i, signal), options, signal);
      if (spans[i]!.start === start && spans[i]!.end === hi) return promise;
      const offset = spans[i]!.start;
      return promise.then((buf) => buf.slice(start - offset, hi - offset));
    },
  };
}

/** hyparquet's `defaultInitialFetchSize` (`src/utils.js`): a file smaller than this is
 *  held whole by {@link evictingCache}, so every read is a memory slice. */
export const DEFAULT_WHOLE_FILE_BYTES = 1 << 19;

/**
 * A byte cache over an {@link AsyncBuffer} that FORGETS FAILED READS -- otherwise
 * identical to hyparquet's own `cachedAsyncBuffer` (`src/utils.js`), which this replaces.
 *
 * hyparquet's version does `cache.set(key, promise)` and never removes an entry, so a
 * REJECTED read is memoised as permanently as a successful one. That is fatal in a viewer,
 * where rejection is routine rather than exceptional: every view change aborts the previous
 * plan's in-flight range reads (see {@link rangeBuffer}), and each of those leaves an
 * `AbortError` promise parked under its range's key. The next plan that wants the same
 * bytes -- a zoom back out, a pan returning to where it was -- gets that stale rejection
 * instead of a fetch, the caller classifies it as "this plan cancelled itself" and returns
 * quietly, and those row groups then never render again until the page is reloaded. Silent
 * missing data, for the rest of the session.
 *
 * Dropping the entry when the promise rejects is the whole fix: the read is simply retried
 * on the next request for it. Successful entries are kept forever, exactly as before -- the
 * point of the cache -- and an in-flight read is still shared by every concurrent caller,
 * which is what stops one span's column chunks becoming three requests.
 *
 * Sharing an in-flight read leaves the OTHER half of the same hazard, which dropping the
 * entry does not address: a waiter that joined the entry before it rejected still receives
 * the abort of whichever plan issued it. `signal` is how that is told apart from the
 * waiter's own cancellation and re-issued -- see {@link ForeignAbortOptions}.
 *
 * @param options `minSize` mirrors hyparquet's `defaultInitialFetchSize`; a file below it
 *                is held whole (see {@link DEFAULT_WHOLE_FILE_BYTES}); `signal`/`stats` are
 *                {@link ForeignAbortOptions}
 */
export function evictingCache(
  inner: AsyncBuffer,
  options: { readonly minSize?: number } & ForeignAbortOptions = {},
): AsyncBuffer {
  const { minSize = DEFAULT_WHOLE_FILE_BYTES } = options;
  const byteLength = inner.byteLength;
  const cache = new Map<string, Promise<ArrayBuffer>>();

  const read = (
    key: string, start: number, end: number | undefined, signal: AbortSignal | undefined,
  ): Promise<ArrayBuffer> => {
    const hit = cache.get(key);
    if (hit) return hit;
    // `Promise.resolve`: an AsyncBuffer may legally answer synchronously, and the eviction
    // hook below needs something with `.catch`. Issued with the signal of the caller that
    // created the entry.
    const promise = Promise.resolve(inner.slice(start, end, signal));
    cache.set(key, promise);
    // Only on rejection, and only if this exact promise is still the cached one -- a retry
    // that has already replaced it must not be evicted by its predecessor's failure.
    promise.catch(() => { if (cache.get(key) === promise) cache.delete(key); });
    return promise;
  };

  // Same special case as hyparquet: a file smaller than one initial fetch is held whole, so
  // every read is a memory slice. Fetched lazily here rather than at construction -- a
  // buffer nobody reads should cost nothing -- which is otherwise unobservable.
  if (byteLength < minSize) {
    return {
      byteLength,
      slice(start: number, end?: number, signal?: AbortSignal): Promise<ArrayBuffer> {
        return retryForeignAbort(() => read("whole", 0, byteLength, signal), options, signal)
          .then((buf) => buf.slice(start, end));
      },
    };
  }
  return {
    byteLength,
    slice(start: number, end?: number, signal?: AbortSignal): Promise<ArrayBuffer> {
      // `cacheKey` still throws SYNCHRONOUSLY for an invalid range, exactly as before: the
      // retry calls its `attempt` inline rather than from a promise callback.
      return retryForeignAbort(
        () => read(cacheKey(start, end, byteLength), start, end, signal), options, signal);
    },
  };
}

/** hyparquet's `cacheKey` (`src/utils.js`), reproduced so identical requests -- including
 *  the suffix form `slice(-n)`, which names the same bytes as an absolute range -- share one
 *  entry, and so invalid ranges throw the same way they do today. */
function cacheKey(start: number, end: number | undefined, size: number): string {
  if (start < 0) {
    if (end !== undefined) throw new Error(`invalid suffix range [${start}, ${end}]`);
    return `${size + start},${size}`;
  }
  if (end !== undefined) {
    if (start > end) throw new Error(`invalid empty range [${start}, ${end}]`);
    return `${start},${end}`;
  }
  return `${start},${size}`;
}

// ---- concurrency --------------------------------------------------------------------

/** Range reads in flight at once, by default. See the module docstring for why 8 and when
 *  to raise it. */
export const DEFAULT_CONCURRENCY = 8;

/**
 * Cap how many jobs run at once.
 *
 * Capping is not just about politeness to the origin: it makes cancellation far more
 * effective. A read that never started is simply never issued when its plan is superseded,
 * instead of being started and then aborted -- and the damage a thousand-fetch plan does is
 * done at issue time, which cancellation cannot undo. See the module docstring.
 */
export function limiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: (() => Promise<unknown>)[] = [];
  const pump = (): void => {
    while (active < max && queue.length) {
      // Non-null: `queue.length` was just checked.
      const job = queue.shift()!;
      active++;
      void job().finally(() => { active--; pump(); });
    }
  };
  return <T>(fn: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    queue.push(() => fn().then(resolve, reject));
    pump();
  });
}

// ---- wire stats ----------------------------------------------------------------------

/**
 * Counters over what actually crossed the wire -- cache misses only, since sub-slices and
 * cache hits never reach {@link rangeBuffer} at all. A HUD or a diagnostics dump reads
 * these; they are mutated in place so a caller can hold the same object across plans.
 *
 * `inflight` is the interesting one when something is wrong: if it climbs without bound
 * while a user zooms, superseded plans are still fetching and the abort path is broken.
 * `aborted` climbing instead is cancellation doing its job.
 */
export interface FetchStats {
  /** Range requests ISSUED (including the one-off `If-Match` probe retry, if any). */
  requests: number;
  /** Bytes requested, summed over ranges -- what the format's "we fetched x% of the
   *  file" claim is measured against. */
  bytes: number;
  inflight: number;
  peakInflight: number;
  completed: number;
  aborted: number;
  failed: number;
  /**
   * Reads re-issued because the in-flight or cached read a waiter joined was aborted by
   * ANOTHER plan while the waiter's own plan was still live -- see
   * {@link ForeignAbortOptions}.
   *
   * Counted per WAITER, not per request: two callers sharing one aborted read both
   * re-issue and then share the single new read, so this can exceed the number of extra
   * requests {@link FetchStats.requests} shows. Zero on a fast origin, where a plan's
   * reads settle before the next plan starts; non-zero is this hazard being survived
   * rather than hidden, and it climbing while a user zooms is normal.
   */
  retriedAfterForeignAbort: number;
  /** The object version every read is pinned to, or `null` when the host exposed no
   *  `ETag` and reads therefore proceed UNPINNED (see the module docstring). */
  etag: string | null;
  /** Which of the two pin mechanisms is actually in force. See
   *  {@link RangeBufferOptions.ifMatch}. */
  etagEnforcement: EtagEnforcement;
}

/** How the ETag pin is being enforced: by asking the server to check it (`if-match`), by
 *  comparing the ETag each response carries (`response-etag` -- the fallback when a host's
 *  CORS policy refuses the request header), or not at all (`unpinned`, no ETag exposed). */
export type EtagEnforcement = "if-match" | "response-etag" | "unpinned";

/** A zeroed {@link FetchStats} pinned to `etag` (pass `null` for an unpinned read). */
export function createFetchStats(etag: string | null): FetchStats {
  return {
    requests: 0, bytes: 0, inflight: 0, peakInflight: 0, completed: 0, aborted: 0, failed: 0,
    retriedAfterForeignAbort: 0,
    etag,
    etagEnforcement: etag === null ? "unpinned" : "if-match",
  };
}

// ---- the object probe ----------------------------------------------------------------

/** The two `fetch` cache modes this module asks for. `"no-cache"` keeps using the browser
 *  cache but revalidates every entry with the server first (a `304` when nothing changed),
 *  whatever `Cache-Control` the host sent -- `immutable` included. `"reload"` skips the
 *  cache for the request and refreshes the entry with what the server answers. */
export type FetchCacheMode = "no-cache" | "reload";

/** The subset of `fetch` this module uses, so tests (and a caller that needs to add auth
 *  headers or route through a proxy) can supply their own. The global `fetch` satisfies
 *  it structurally. A custom implementation that ignores `cache` still works; it just
 *  gives up the protection against a stale browser cache described on {@link probeObject}. */
export type FetchLike = (
  url: string,
  init?: {
    method?: string | undefined;
    headers?: Record<string, string> | undefined;
    signal?: AbortSignal | undefined;
    cache?: FetchCacheMode | undefined;
  },
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** `fetch`, with the init object rebuilt field by field: under
 *  `exactOptionalPropertyTypes` a `headers?: Record<string, string> | undefined` is not
 *  assignable to `RequestInit["headers"]`, and spreading would carry the `undefined`s
 *  through. */
const defaultFetch: FetchLike = (url, init) => {
  const request: RequestInit = {};
  if (init?.method !== undefined) request.method = init.method;
  if (init?.headers !== undefined) request.headers = init.headers;
  if (init?.signal !== undefined) request.signal = init.signal;
  if (init?.cache !== undefined) request.cache = init.cache;
  return fetch(url, request);
};

/** What {@link probeObject} learned about the object: its true entity size, and the
 *  version every later read should be pinned to (`null` if the host exposes no `ETag`). */
export interface ObjectPin {
  readonly byteLength: number;
  readonly etag: string | null;
}

/**
 * True byte length of a remote object, taken from a Range response rather than HEAD --
 * plus its `ETag`, which is the whole reason this is one function and not two.
 *
 * HEAD's `content-length` is the length of what the server would SEND, which is the
 * COMPRESSED size whenever it applies `content-encoding`. GitHub Pages, for one, gzips
 * `application/octet-stream`, so a browser (which always sends `Accept-Encoding`) is told a
 * Parquet file is smaller than it is. A Parquet reader then computes the footer offset from
 * that and reads short of the end -- "parquet file invalid (footer != PAR1)". A client that
 * does not request compression, such as curl at its defaults, never sees the problem, which
 * is what makes it easy to miss.
 *
 * A range request does not have this ambiguity: it is served uncompressed and its
 * `Content-Range` total is the real entity size (`bytes 0-0/<total>`).
 *
 * Cross-origin, `Content-Range` is only readable if the server lists it in
 * `Access-Control-Expose-Headers`, so HEAD remains the fallback -- with the caveat that a
 * cross-origin compressing server cannot be detected and will still mis-size. Such a host
 * cannot serve this format correctly anyway, since its ranges would address compressed
 * bytes.
 *
 * The `ETag` is read from whichever of the two responses answered, and is likewise only
 * readable cross-origin when the host lists it in `Access-Control-Expose-Headers` (alongside
 * `Content-Range`, `Content-Length` and `Accept-Ranges`, which this stack also wants). A
 * host that exposes none returns `etag: null` and reads proceed unpinned -- degraded, not
 * broken, and visible in {@link FetchStats.etag} rather than silent.
 */
export async function probeObject(
  url: string,
  { fetchImpl = defaultFetch, signal }: {
    readonly fetchImpl?: FetchLike;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<ObjectPin> {
  const r = await oneByteGet(url, fetchImpl, signal);
  const cr = r?.headers.get("content-range");
  if (r !== undefined && r.status === 206 && cr) {
    const m = /\/\s*(\d+)\s*$/.exec(cr);
    if (m) return { byteLength: Number(m[1]), etag: r.headers.get("etag") };
  }
  const h = await fetchImpl(url, { method: "HEAD", signal, cache: "no-cache" });
  if (!h.ok) throw new Error(`could not size ${url} (HTTP ${h.status})`);
  const len = Number(h.headers.get("content-length"));
  if (!Number.isFinite(len) || len <= 0) {
    throw new Error(`server did not report a usable size for ${url}`);
  }
  return { byteLength: len, etag: h.headers.get("etag") };
}

/** What {@link probeExists} learned: whether the object is there, and the HTTP status that
 *  said so (`null` when the request never got an answer at all -- a DNS failure, a CORS
 *  rejection, a dropped connection). */
export interface ObjectPresence {
  readonly present: boolean;
  readonly status: number | null;
}

/**
 * Does this object exist? -- the same one-byte Range GET {@link probeObject} opens with,
 * reduced to a yes/no and, crucially, NOT throwing when the answer is no.
 *
 * Separate from `probeObject` because the two questions have opposite failure semantics.
 * `probeObject` is asked about a file the caller is committed to reading, so anything short
 * of a usable size is an error. This is asked about a file that may legitimately not be
 * there -- the companion `.gpqm` beside a plain GeoParquet (see `layer-support.ts`'s
 * `planParquetSource`) -- where "absent" is a normal answer that selects a different code
 * path, and turning it into an exception would mean distinguishing "no manifest" from "the
 * network is down" by parsing error messages.
 *
 * `Range: bytes=0-0` rather than HEAD for the same reason `probeObject` prefers it: a
 * one-byte GET is the request this format's hosts are known to serve correctly, and a HEAD
 * is not always allowed by a bucket's CORS policy even where GET is. A 200 counts as
 * present too (a server free to ignore `Range`), and 403/404/410 as absent -- an
 * S3 bucket without public `ListBucket` answers 403, not 404, for an object that does not
 * exist, so treating only 404 as absent would misreport every missing manifest on such a
 * host as a hard failure. Anything else (405, 5xx, a thrown request) is not an answer about
 * existence, so HEAD is asked as well before giving up.
 *
 * An abort propagates, exactly as in `probeObject`: the caller cancelled, which is neither
 * "present" nor "absent".
 */
export async function probeExists(
  url: string,
  { fetchImpl = defaultFetch, signal }: {
    readonly fetchImpl?: FetchLike;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<ObjectPresence> {
  const r = await oneByteGet(url, fetchImpl, signal);
  if (r !== undefined) {
    if (r.status === 206 || r.status === 200) return { present: true, status: r.status };
    if (r.status === 403 || r.status === 404 || r.status === 410) {
      return { present: false, status: r.status };
    }
  }
  // Anything else is not an answer about existence -- ask HEAD as well.
  try {
    const h = await fetchImpl(url, { method: "HEAD", signal, cache: "no-cache" });
    return { present: h.ok, status: h.status };
  } catch (e) {
    if (isAbort(e)) throw e;
    return { present: false, status: null };
  }
}

/** The `Range: bytes=0-0` GET both probes open with, or `undefined` when the request itself
 *  failed (a network error, a CORS refusal) and HEAD should be asked instead. An abort is
 *  the caller cancelling the load, not a reason to try HEAD, so it propagates.
 *
 *  Both probes revalidate (`cache: "no-cache"`), as does their HEAD fallback: they answer
 *  WHICH version of the object exists, and a publisher may replace it in place. Answered
 *  from a browser cache entry that a host marked `immutable`, the probe would pin last
 *  year's ETag and every `If-Match` read after it would fail as a changed object. */
async function oneByteGet(
  url: string,
  fetchImpl: FetchLike,
  signal: AbortSignal | undefined,
): Promise<Awaited<ReturnType<FetchLike>> | undefined> {
  try {
    return await fetchImpl(url, { headers: { Range: "bytes=0-0" }, signal, cache: "no-cache" });
  } catch (e) {
    if (isAbort(e)) throw e;
    return undefined;
  }
}

// ---- the range-reading buffer ---------------------------------------------------------

/**
 * The object changed on the server while this session was reading it.
 *
 * Its own error type, and never folded into a generic range failure, because the response
 * is completely different: a range read that fails can be retried, whereas a session whose
 * cached ranges are from a previous version of the object cannot recover at all -- the
 * footer it planned from no longer describes the bytes it is now being served. The only fix
 * is to start over, which for a page means reloading it, so the message says exactly that.
 *
 * Distinguishable from {@link isAbort}: a superseded plan is expected and dropped silently,
 * this is not.
 */
export class ObjectChangedError extends Error {
  override readonly name = "ObjectChangedError";
  /** The object whose version changed. */
  readonly url: string;
  /** The `ETag` this session pinned itself to at load time. */
  readonly expected: string;
  /** What the server answered with -- `null` when it said only "precondition failed". */
  readonly received: string | null;

  constructor(url: string, expected: string, received: string | null) {
    super(
      `${url} changed on the server while it was being read (pinned to ETag ${expected}, ` +
        `server now serves ${received ?? "a different version"}). Byte ranges already read ` +
        "are from the previous version, so this view cannot be completed -- reload the page " +
        "to read the new one.",
    );
    this.url = url;
    this.expected = expected;
    this.received = received;
  }
}

/** The `AbortError` a read throws when it notices its plan was superseded before it was
 *  issued -- shaped like the one a cancelled `fetch` rejects with, so {@link isAbort} and
 *  every caller treat the two alike. */
export function abortError(message = "aborted"): Error {
  const e = new Error(message);
  e.name = "AbortError";
  return e;
}

/** True for the `AbortError` a cancelled `fetch` rejects with, and for the synthetic one
 *  {@link rangeBuffer} throws for a read whose plan was superseded before it was issued. */
export function isAbort(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { name, message } = e as { name?: unknown; message?: unknown };
  // The one known false positive of the message heuristic below, and the one it must not
  // make: `view-plan.ts`'s `ForeignAbortError` reports a read cancelled by a plan OTHER
  // than the caller's, which is a failure to show precisely because it is not the caller's
  // cancellation -- and its message names `ForeignAbortOptions`. Matched by name so this
  // module still imports nothing.
  if (name === "ForeignAbortError") return false;
  return name === "AbortError" || /abort/i.test(String(message ?? ""));
}

/** When to send the `If-Match` request header. */
export type IfMatchMode = "auto" | "always" | "never";

export interface RangeBufferOptions {
  readonly url: string;
  /** From {@link probeObject} -- not from HEAD, and not from the manifest. */
  readonly byteLength: number;
  /** From {@link probeObject}. `null` reads unpinned. */
  readonly etag: string | null;
  /** Mutated in place as reads happen; share one object across plans. */
  readonly stats: FetchStats;
  /**
   * Read per call rather than captured, so ONE controller can cancel every read belonging
   * to a superseded plan without rebuilding the buffer.
   *
   * Zooming fires a new plan every few hundred milliseconds, and each plan can issue
   * hundreds of range reads (one per selected row group per geometry leaf chunk). Discarding
   * a superseded plan's RESULTS via a generation check is not enough on its own: the
   * requests themselves would run to completion, holding connections and buffers, and a few
   * seconds of zooming would stack thousands of live fetches -- enough to bring a tab down.
   *
   * A `signal` passed to `slice` itself takes precedence over this accessor (see
   * {@link AsyncBuffer.slice}).
   */
  readonly signal?: (() => AbortSignal | undefined) | undefined;
  /** Range reads in flight at once; see the module docstring for why the default is 8 and
   *  when to raise it. */
  readonly concurrency?: number;
  /**
   * Whether to ask the server to enforce the ETag pin with `If-Match`, in ADDITION to
   * comparing the `ETag` every response carries.
   *
   * Two mechanisms, because neither alone is sufficient. `If-Match` is the strong one: the
   * server refuses the read outright with `412` rather than handing back bytes from a
   * different version, so a mid-flight overwrite cannot produce a torn read at all. But it
   * is not always available. `If-Match` is not a CORS-safelisted request header, so a
   * cross-origin range read carrying it needs a successful preflight, and a host may simply
   * not allow it: where `Access-Control-Allow-Headers` omits it, `OPTIONS` with
   * `Access-Control-Request-Headers: if-match` is refused and the browser then fails the
   * fetch with a bare `TypeError` that says nothing about why. A host whose CORS config
   * lists `if-match` alongside `range` runs pinned; one that allows `range` alone is what
   * the downgrade path exists for. Comparing response ETags needs no preflight (`ETag` is a
   * response header, readable cross-origin via `Access-Control-Expose-Headers`) and catches
   * the same overwrite one read later.
   *
   * So `"auto"` (the default) sends `If-Match`, and if the FIRST read carrying it fails in
   * the way a refused preflight looks (a `TypeError`, or a `403`), retries that read once
   * without the header and drops it for the rest of the session -- recording the downgrade
   * in {@link FetchStats.etagEnforcement} rather than hiding it. `"always"` keeps sending
   * it and lets such a failure surface (the right choice for a same-origin read, or a host
   * known to allow the header). `"never"` relies on response ETags alone.
   */
  readonly ifMatch?: IfMatchMode;
  /** Defaults to the global `fetch`. */
  readonly fetchImpl?: FetchLike;
}

/**
 * A range-reading {@link AsyncBuffer}: concurrency-gated, cancellable, counted, and pinned
 * to the object version {@link probeObject} saw.
 *
 * This is the only layer that touches the network, which is why it is also the only one
 * that counts requests and bytes -- see the module docstring for why the cache and the
 * coalescer go around it rather than inside it.
 */
export function rangeBuffer(options: RangeBufferOptions): AsyncBuffer {
  const {
    url, byteLength, etag, stats, signal: getSignal,
    concurrency = DEFAULT_CONCURRENCY, ifMatch = "auto", fetchImpl = defaultFetch,
  } = options;
  const gate = limiter(concurrency);
  /** Latched off by the `"auto"` downgrade below, so the refused preflight is paid for
   *  once per session rather than once per read. */
  let sendIfMatch = etag !== null && ifMatch !== "never";
  if (etag !== null && !sendIfMatch) stats.etagEnforcement = "response-etag";

  /** True for the shape a CORS-refused preflight (or a host that rejects the conditional
   *  header outright) takes: a network-level `TypeError` with no readable cause, or a
   *  `403`. Deliberately narrow -- a `412` is a REAL precondition failure and must not be
   *  mistaken for an unsupported header. */
  const looksLikeRefusedHeader = (e: unknown): boolean =>
    e instanceof TypeError || (e instanceof Error && / 403 /.test(e.message));

  const read = async (start: number, hi: number, own: AbortSignal | undefined): Promise<ArrayBuffer> => {
    stats.requests++;
    stats.bytes += hi - start;
    stats.inflight++;
    stats.peakInflight = Math.max(stats.peakInflight, stats.inflight);
    try {
      // Checked HERE, not before queueing: a read can sit in the gate for seconds while
      // the plan that wanted it is superseded, and issuing it then is pure waste.
      // The caller's own read's signal when it passed one, else the accessor's.
      const signal = own ?? getSignal?.();
      if (signal?.aborted) throw abortError("aborted before issue");
      const range = `bytes=${start}-${hi - 1}`;
      const headers: Record<string, string> = { Range: range };
      if (sendIfMatch && etag !== null) headers["If-Match"] = etag;
      /** The one-off `"auto"` downgrade: re-issue this read without `If-Match` and stop
       *  sending it for the rest of the session. Counted as a second request because it IS
       *  one on the wire. */
      const retryWithoutIfMatch = (): ReturnType<FetchLike> => {
        sendIfMatch = false;
        stats.etagEnforcement = "response-etag";
        stats.requests++;
        return fetchImpl(url, { headers: { Range: range }, signal });
      };
      let res;
      try {
        res = await fetchImpl(url, { headers, signal });
      } catch (e) {
        if (ifMatch !== "auto" || !sendIfMatch || isAbort(e) || !looksLikeRefusedHeader(e)) throw e;
        res = await retryWithoutIfMatch();
      }
      if (res.status === 412) {
        // `If-Match` did its job: the server refused to serve a different version's bytes.
        throw new ObjectChangedError(url, etag ?? "(none)", res.headers.get("etag"));
      }
      if (res.status === 403 && sendIfMatch && ifMatch === "auto") res = await retryWithoutIfMatch();
      if (res.status !== 206 && res.status !== 200) {
        throw new Error(`range read failed: HTTP ${res.status} for bytes=${start}-${hi - 1}`);
      }
      // The second mechanism, and the only one that survives a host refusing `If-Match`:
      // a response that carries an ETag must carry OUR ETag. A host that sends none leaves
      // this read unverified, which is the same degradation an unpinned session accepts.
      //
      // A mismatch is re-read once bypassing the cache before it counts. Without `If-Match`
      // the browser may answer from a cache entry for the previous version while the pin,
      // taken by a revalidating probe, names the current one: a stale cache, not a changed
      // object. Only a server that still answers with another ETag is ObjectChangedError.
      let served = res.headers.get("etag");
      if (etag !== null && served !== null && served !== etag) {
        stats.requests++;
        res = await fetchImpl(url, { headers: { Range: range }, signal, cache: "reload" });
        if (res.status !== 206 && res.status !== 200) {
          throw new Error(`range read failed: HTTP ${res.status} for bytes=${start}-${hi - 1}`);
        }
        served = res.headers.get("etag");
        if (served !== null && served !== etag) throw new ObjectChangedError(url, etag, served);
      }
      const buf = await res.arrayBuffer();
      stats.completed++;
      return buf;
    } catch (e) {
      if (isAbort(e)) stats.aborted++;
      else stats.failed++;
      throw e;
    } finally {
      stats.inflight--;
    }
  };

  return {
    byteLength,
    slice(start: number, end?: number, signal?: AbortSignal): Promise<ArrayBuffer> {
      return gate(() => read(start, end ?? byteLength, signal));
    },
  };
}
