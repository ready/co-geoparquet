/**
 * Range-read coalescing for hyparquet, PLANNED FROM THE PARQUET FOOTER.
 *
 * ## Why this exists
 *
 * hyparquet coalesces adjacent column chunks into one range read only when `columns` is
 * UNSET (`src/plan.js#parquetPlanGroup`: the `run` accumulator that merges chunks up to its
 * own 2MB `runLimit` sits in the `else` branch of `else if (columns)`, which pushes every
 * selected chunk's range as its own fetch). This viewer always passes
 * `columns: ["geometry", "lod_level"]`, and cogp writes exactly the three leaf columns
 * `lod_level`, `geometry.x`, `geometry.y` adjacently at the end of every row group -- so each
 * row group costs three range requests, one of them a ~2KB `lod_level` chunk, where one
 * request over a contiguous span would do. Statewide first paints measured in Node:
 * ca-buildings L0 = 98 row groups -> 294 requests, ca-segments L0 = 159 -> 477.
 *
 * Dropping `columns` to get hyparquet's own coalescing is not an option: it would also
 * decode every passthrough attribute column in the file (the bulk of the bytes).
 *
 * ## Why FROM METADATA, not reactively
 *
 * See the "attempt / wall clock / bytes fetched" table in `app.js`: a read-ahead layer that
 * reacted to one `slice` at a time lost badly, because hyparquet does not request bytes in
 * ascending file order and a widened request re-downloads bytes already held. The full set of
 * ranges a read will ask for is knowable UP FRONT -- it is a pure function of the footer
 * metadata and the selected columns, computed by exactly the arithmetic
 * `parquetPlanGroup` itself uses (`dictionary_page_offset || data_page_offset`,
 * `total_compressed_size`, `path_in_schema[0]`). So this plans spans first and then answers
 * `slice` from them, fetching each span at most once. Nothing is ever fetched that the
 * reader did not ask for, except the bytes deliberately bridged by `runBytes` below.
 *
 * Deliberately dependency-free (no imports at all) so the same file is loaded verbatim by
 * the browser viewer and by the Node benchmark harness that chose `runBytes`.
 */

/**
 * A byte cache over an AsyncBuffer that FORGETS FAILED READS -- otherwise identical to
 * hyparquet's own `cachedAsyncBuffer` (`src/utils.js`), which this replaces.
 *
 * hyparquet's version does `cache.set(key, promise)` and never removes an entry, so a
 * REJECTED read is memoised as permanently as a successful one. That is fatal in this
 * viewer, where rejection is routine rather than exceptional: every view change aborts the
 * previous plan's in-flight range reads (see `abortableBuffer`), and each of those leaves an
 * `AbortError` promise parked under its range's key. The next plan that wants the same
 * bytes -- a zoom back out, a pan returning to where it was -- gets that stale rejection
 * instead of a fetch, `update()` classifies it as "this function cancelled itself" and
 * returns quietly, and those row groups then never render again until the page is reloaded.
 * Silent missing data, for the rest of the session.
 *
 * Dropping the entry when the promise rejects is the whole fix: the read is simply retried
 * on the next request for it. Successful entries are kept forever, exactly as before -- the
 * point of the cache -- and an in-flight read is still shared by every concurrent caller,
 * which is what stops one span's column chunks becoming three requests.
 *
 * @param {{byteLength: number, slice: (start: number, end?: number) => any}} inner
 * @param {{minSize?: number}} [options] `minSize` mirrors hyparquet's `defaultInitialFetchSize`
 */
export function evictingCache(inner, { minSize = 1 << 19 } = {}) {
  const byteLength = inner.byteLength;
  const cache = new Map();

  const read = (key, start, end) => {
    const hit = cache.get(key);
    if (hit) return hit;
    // `Promise.resolve`: an AsyncBuffer may legally answer synchronously, and the eviction
    // hook below needs something with `.catch`.
    const promise = Promise.resolve(inner.slice(start, end));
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
      slice(start, end) {
        return read("whole", 0, byteLength).then((buf) => buf.slice(start, end));
      },
    };
  }
  return {
    byteLength,
    slice(start, end) {
      return read(cacheKey(start, end, byteLength), start, end);
    },
  };
}

/** hyparquet's `cacheKey` (`src/utils.js`), reproduced so identical requests -- including
 *  the suffix form `slice(-n)`, which names the same bytes as an absolute range -- share one
 *  entry, and so invalid ranges throw the same way they do today. */
function cacheKey(start, end, size) {
  if (start < 0) {
    if (end !== undefined) throw new Error(`invalid suffix range [${start}, ${end}]`);
    return size === undefined ? `${start},` : `${size + start},${size}`;
  }
  if (end !== undefined) {
    if (start > end) throw new Error(`invalid empty range [${start}, ${end}]`);
    return `${start},${end}`;
  }
  return size === undefined ? `${start},` : `${start},${size}`;
}

/**
 * One byte span per row group, covering exactly the selected top-level columns.
 *
 * A span is the union of the chunk ranges of the columns this read will touch, so with
 * `runBytes = 0` the coalesced fetch transfers the same bytes as the individual chunk
 * fetches it replaces, plus only whatever sits BETWEEN those chunks inside the row group
 * (nothing, for cogp's layout: `lod_level`, `geometry.x`, `geometry.y` are contiguous).
 *
 * `runBytes > 0` additionally merges consecutive row-group spans into one run while the run
 * stays under that many bytes. That does pull in the attribute chunks lying between the row
 * groups -- fewer requests for more bytes, which is the trade-off `app.js`'s
 * `COALESCE_RUN_BYTES` comment records numbers for.
 *
 * @param {{row_groups: {columns: {meta_data?: any}[]}[]}} metadata footer metadata from `parquetMetadataAsync`
 * @param {string[] | undefined} columns top-level column names, as passed to `parquetRead`
 * @param {{runBytes?: number}} [options]
 * @returns {{start: number, end: number, groups: number}[]} ascending, non-overlapping
 */
export function planSpans(metadata, columns, { runBytes = 0 } = {}) {
  const spans = [];
  for (const rowGroup of metadata.row_groups ?? []) {
    let start = Infinity;
    let end = -Infinity;
    for (const chunk of rowGroup.columns ?? []) {
      const meta = chunk.meta_data;
      // A chunk with no metadata, or one this read does not select, contributes nothing --
      // and a `file_path` chunk lives in another file entirely, which hyparquet rejects
      // outright, so leaving it out of the span keeps the pass-through path honest.
      if (!meta || chunk.file_path) continue;
      if (columns && !columns.includes(meta.path_in_schema[0])) continue;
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

  // Row groups are written in file order, but sort anyway: the lookup below is a binary
  // search over `start`, and nothing in the format promises the footer lists them in
  // ascending offset order.
  spans.sort((a, b) => a.start - b.start);
  if (runBytes <= 0) return spans;

  const runs = [];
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
 * An AsyncBuffer that answers a read from a whole precomputed span, fetched once.
 *
 * Layering, in `app.js`:
 *
 *     coalescedBuffer(evictingCache(abortableBuffer(url, ...)), metadata, columns, ...)
 *
 * i.e. this is the OUTERMOST wrapper, not one sandwiched between the other two. The span
 * fetch is the thing that actually crosses the wire, so it is the thing that has to be
 * cancellable and byte-cached: putting this outside `evictingCache` means spans are
 * cached under their own stable keys (they are a pure function of the footer, so the same
 * span key recurs across plans and a later read of a neighbouring column chunk costs
 * nothing), and outside `abortableBuffer` means one span fetch takes one slot in that
 * layer's concurrency gate and dies with its plan's abort signal -- no separate abort
 * plumbing here, and the `wire` counters keep counting real requests and real bytes because
 * sub-slices never reach that layer at all.
 *
 * The reverse order (`evictingCache` outermost) would cache per-CHUNK sub-slices instead
 * and leave the span itself uncached, so a chunk request arriving after its span's in-flight
 * promise settled would refetch the entire span. Same reasoning rules out putting this inside
 * `abortableBuffer`: the gate would then admit sub-slices, and 3 of every 4 "requests" it
 * counted would be memory reads.
 *
 * Anything outside every known span -- the footer, the `PAR1` probe, column/offset indexes --
 * passes straight through, which is why the footer read that PRODUCES `metadata` can safely
 * use the inner buffer directly.
 *
 * @param {{byteLength: number, slice: (start: number, end?: number) => any}} inner
 * @param {any} metadata footer metadata from `parquetMetadataAsync`
 * @param {string[] | undefined} columns top-level column names, as passed to `parquetRead`
 * @param {{runBytes?: number}} [options]
 */
export function coalescedBuffer(inner, metadata, columns, { runBytes = 0 } = {}) {
  const spans = planSpans(metadata, columns, { runBytes });
  /** Span -> the fetch currently in flight for it, so the 3 column chunks of one row group
   *  share one request. Dropped once settled: reuse across plans is the byte cache's job
   *  (`evictingCache` holds the resolved buffer under the same span key), and pinning a
   *  settled entry here would recreate the very hazard that cache exists to avoid -- an
   *  abort mid-plan replayed to every later reader of that span. */
  const inflight = new Map();

  /** Index of the span containing `[start, end)`, or -1. Binary search for the last span
   *  starting at or before `start`; spans are non-overlapping, so that is the only candidate. */
  const spanFor = (start, end) => {
    let lo = 0;
    let hi = spans.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid].start <= start) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found >= 0 && end <= spans[found].end ? found : -1;
  };

  const fetchSpan = (i) => {
    let promise = inflight.get(i);
    if (!promise) {
      // `Promise.resolve`: an AsyncBuffer may legally return the buffer synchronously
      // (`cachedAsyncBuffer` does, for a small whole-file read), and `.then` below needs a
      // promise either way.
      promise = Promise.resolve(inner.slice(spans[i].start, spans[i].end));
      inflight.set(i, promise);
      const forget = () => { if (inflight.get(i) === promise) inflight.delete(i); };
      promise.then(forget, forget);
    }
    return promise;
  };

  return {
    byteLength: inner.byteLength,
    /** Diagnostics only: how the footer was planned, for the HUD/`__cogpDiag`. */
    spans,
    slice(start, end) {
      const hi = end ?? inner.byteLength;
      const i = spanFor(start, hi);
      if (i < 0) return inner.slice(start, end);
      const promise = fetchSpan(i);
      if (spans[i].start === start && spans[i].end === hi) return promise;
      const offset = spans[i].start;
      return promise.then((buf) => buf.slice(start - offset, hi - offset));
    },
  };
}
