/**
 * `buffer.ts`: the range-fetch stack, ported out of the demo viewer (`viewer/coalesce.js`
 * plus `viewer/app.js`'s `remoteByteLength`/`abortableBuffer`/`limiter`) and now part of
 * the package. Four independent things are pinned down here, because each one exists to
 * prevent a specific failure that was actually observed:
 *
 *   1. `planSpans`/`coalescedBuffer` -- one range request per ROW GROUP instead of three
 *      (`lod_level`, `geometry.x`, `geometry.y`), planned from the footer rather than
 *      reactively. A read that misses its span must still pass through correctly.
 *   2. `evictingCache` -- a REJECTED read must not be memoised, or every view change's
 *      aborted reads silently poison those row groups for the rest of the session.
 *   3. `limiter` -- concurrency never exceeds the cap, because 477 simultaneous fetches
 *      is what killed the tab.
 *   4. `probeObject`/`rangeBuffer` -- true byte length from a Range response (not HEAD,
 *      which reports the COMPRESSED size on a compressing server), the ETag pin, and the
 *      `ObjectChangedError` that must surface when the artifact is overwritten underneath
 *      a session whose byte ranges are cached per URL+range.
 *
 * `fetch` is injected (`fetchImpl`) rather than monkey-patched onto `globalThis`, so these
 * run without a network and without leaking a stub across tests.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_CONCURRENCY,
  ObjectChangedError,
  coalescedBuffer,
  createFetchStats,
  evictingCache,
  isAbort,
  limiter,
  planSpans,
  planSpansFromRanges,
  probeExists,
  probeObject,
  rangeBuffer,
  spanBuffer,
} from "../src/buffer.js";
import type { FetchCacheMode, FetchLike, FooterMetadata } from "../src/buffer.js";

// ---- fixtures ----------------------------------------------------------------------

/** A footer shaped like the ones co-geoparquet writes: per row group, the three leaf chunks
 *  `lod_level`, `geometry.x`, `geometry.y` adjacent at the end, preceded by a passthrough
 *  attribute chunk that a `columns: ["geometry", "lod_level"]` read must NOT pull in.
 *  `at` is where each row group's chunks start; offsets are BigInt, as thrift decodes
 *  int64 fields. */
function footer(...rowGroups: readonly number[][]): FooterMetadata {
  return {
    row_groups: rowGroups.map(([at, attrSize, lodSize, xSize, ySize]) => {
      let o = at!;
      const chunk = (path: string[], size: number) => {
        const meta = {
          path_in_schema: path,
          data_page_offset: BigInt(o),
          total_compressed_size: BigInt(size),
        };
        o += size;
        return { meta_data: meta };
      };
      return {
        columns: [
          chunk(["category"], attrSize!),
          chunk(["lod_level"], lodSize!),
          chunk(["geometry", "x"], xSize!),
          chunk(["geometry", "y"], ySize!),
        ],
      };
    }),
  };
}

const COLUMNS = ["geometry", "lod_level"];

/** An in-memory AsyncBuffer that records every slice it was asked for, so a test can
 *  assert how many REAL reads a layered stack performed. */
function recordingBuffer(byteLength: number) {
  const calls: [number, number][] = [];
  return {
    calls,
    byteLength,
    slice(start: number, end?: number): Promise<ArrayBuffer> {
      const hi = end ?? byteLength;
      calls.push([start, hi]);
      // Bytes are their own offset mod 251, so a sub-slice's CONTENT proves it was cut
      // from the right place in the span rather than merely being the right length.
      const out = new Uint8Array(hi - start);
      for (let i = 0; i < out.length; i++) out[i] = (start + i) % 251;
      return Promise.resolve(out.buffer);
    },
  };
}

function bytesOf(buf: ArrayBuffer): number[] {
  return [...new Uint8Array(buf)];
}

// ---- planSpans ---------------------------------------------------------------------

test("planSpans: one span per row group, covering only the selected columns", () => {
  // Row group at 1000: category 100, lod_level 10, geometry.x 40, geometry.y 40.
  const spans = planSpans(footer([1000, 100, 10, 40, 40]), COLUMNS);
  // Starts at lod_level (1100), ends after geometry.y (1190) -- the 100-byte `category`
  // chunk ahead of it is not selected and must not be in the span.
  assert.deepEqual(spans, [{ start: 1100, end: 1190, groups: 1 }]);
});

test("planSpans: undefined columns selects every chunk in the row group", () => {
  const spans = planSpans(footer([1000, 100, 10, 40, 40]), undefined);
  assert.deepEqual(spans, [{ start: 1000, end: 1190, groups: 1 }]);
});

test("planSpans: a dictionary page offset, when present, starts the chunk earlier", () => {
  const meta = {
    row_groups: [{
      columns: [{
        meta_data: {
          path_in_schema: ["lod_level"],
          dictionary_page_offset: 900n,
          data_page_offset: 1000n,
          total_compressed_size: 150n,
        },
      }],
    }],
  };
  // `total_compressed_size` covers dictionary + data pages, measured from the dictionary
  // page -- the same expression hyparquet's own `parquetPlanGroup` uses.
  assert.deepEqual(planSpans(meta, ["lod_level"]), [{ start: 900, end: 1050, groups: 1 }]);
});

test("planSpans: a chunk living in another file contributes nothing", () => {
  const meta = {
    row_groups: [{
      columns: [
        { file_path: "elsewhere.parquet", meta_data: { path_in_schema: ["lod_level"], data_page_offset: 0n, total_compressed_size: 10n } },
        { meta_data: { path_in_schema: ["lod_level"], data_page_offset: 500n, total_compressed_size: 10n } },
      ],
    }],
  };
  assert.deepEqual(planSpans(meta, ["lod_level"]), [{ start: 500, end: 510, groups: 1 }]);
});

test("planSpans: spans come back in ascending offset order whatever order the footer lists", () => {
  const spans = planSpans(footer([5000, 0, 10, 10, 10], [1000, 0, 10, 10, 10]), COLUMNS);
  assert.deepEqual(spans.map((s) => s.start), [1000, 5000]);
});

test("planSpans: runBytes merges consecutive row groups while the run fits", () => {
  const meta = footer([0, 0, 10, 10, 10], [100, 0, 10, 10, 10], [10_000, 0, 10, 10, 10]);
  // A 1000-byte run swallows the first two row groups (0..130) and cannot reach the third.
  assert.deepEqual(planSpans(meta, COLUMNS, { runBytes: 1000 }), [
    { start: 0, end: 130, groups: 2 },
    { start: 10_000, end: 10_030, groups: 1 },
  ]);
  // runBytes 0 (the default, and the measured best setting) never merges.
  assert.equal(planSpans(meta, COLUMNS).length, 3);
});

test("planSpans: an empty footer plans nothing rather than throwing", () => {
  assert.deepEqual(planSpans({}, COLUMNS), []);
  assert.deepEqual(planSpans({ row_groups: [] }, COLUMNS), []);
});

// ---- coalescedBuffer ---------------------------------------------------------------

test("coalescedBuffer: three column-chunk reads inside one row group are one real read", async () => {
  const inner = recordingBuffer(1_000_000);
  const meta = footer([1000, 100, 10, 40, 40]);
  const file = coalescedBuffer(inner, meta, COLUMNS);

  // Exactly the three chunk reads hyparquet issues for one row group, concurrently.
  const [lod, x, y] = await Promise.all([
    file.slice(1100, 1110), file.slice(1110, 1150), file.slice(1150, 1190),
  ]);

  assert.deepEqual(inner.calls, [[1100, 1190]], "one span fetch, not three chunk fetches");
  assert.equal(lod.byteLength, 10);
  assert.equal(x.byteLength, 40);
  assert.equal(y.byteLength, 40);
  // Sub-slices are cut at the right offset within the span, not merely the right size.
  assert.deepEqual(bytesOf(y).slice(0, 3), [1150 % 251, 1151 % 251, 1152 % 251]);
});

test("coalescedBuffer: a read that fills the whole span returns the span promise itself", async () => {
  const inner = recordingBuffer(1_000_000);
  const file = coalescedBuffer(inner, footer([1000, 100, 10, 40, 40]), COLUMNS);
  const whole = await file.slice(1100, 1190);
  assert.equal(whole.byteLength, 90);
  assert.deepEqual(inner.calls, [[1100, 1190]]);
});

test("coalescedBuffer: reads outside every span (footer, PAR1 probe) pass straight through", async () => {
  const inner = recordingBuffer(1_000_000);
  const file = coalescedBuffer(inner, footer([1000, 100, 10, 40, 40]), COLUMNS);
  await file.slice(999_996);                    // the PAR1 magic / footer tail
  await file.slice(1000, 1100);                 // the unselected `category` chunk
  assert.deepEqual(inner.calls, [[999_996, 1_000_000], [1000, 1100]]);
});

test("coalescedBuffer: exposes its spans for diagnostics", () => {
  const file = coalescedBuffer(recordingBuffer(1_000_000), footer([1000, 0, 10, 10, 10], [2000, 0, 10, 10, 10]), COLUMNS);
  assert.equal(file.spans.length, 2);
});

test("coalescedBuffer: byteLength passes through unchanged", () => {
  assert.equal(coalescedBuffer(recordingBuffer(4242), footer(), COLUMNS).byteLength, 4242);
});

// ---- planSpansFromRanges / spanBuffer ----------------------------------------------
//
// The manifest-driven twin of `planSpans`. A manifest layout 0.2 artifact carries one
// geometry byte range per row group, so a reader that plans from the manifest already HAS
// the ranges `planSpans` would have derived from the footer -- these two entry points are
// what let it skip the footer read entirely (see hyparquet.ts). Same sorting, same run
// merging, same span-answering buffer, so the two paths cannot drift.

test("planSpansFromRanges: one span per range, ascending, whatever order they arrive in", () => {
  const spans = planSpansFromRanges([[2000, 2100], [1000, 1090], [3000, 3050]]);
  assert.deepEqual(spans, [
    { start: 1000, end: 1090, groups: 1 },
    { start: 2000, end: 2100, groups: 1 },
    { start: 3000, end: 3050, groups: 1 },
  ]);
});

test("planSpansFromRanges: an empty or inverted range contributes nothing", () => {
  assert.deepEqual(planSpansFromRanges([[1000, 1000], [2000, 1999]]), []);
  assert.deepEqual(planSpansFromRanges([]), []);
});

test("planSpansFromRanges: runBytes merges consecutive ranges exactly as planSpans does", () => {
  // The same three row groups, described by a footer and by a manifest, must plan to the
  // same runs -- that equality is the whole reason both call one merger.
  const fromFooter = planSpans(
    footer([1000, 0, 10, 40, 40], [1100, 0, 10, 40, 40], [5000, 0, 10, 40, 40]),
    COLUMNS,
    { runBytes: 1000 },
  );
  const fromManifest = planSpansFromRanges(
    [[1000, 1090], [1100, 1190], [5000, 5090]],
    { runBytes: 1000 },
  );
  assert.deepEqual(fromManifest, fromFooter);
  assert.deepEqual(fromManifest, [
    { start: 1000, end: 1190, groups: 2 },
    { start: 5000, end: 5090, groups: 1 },
  ]);
});

test("spanBuffer: sub-reads of one manifest span are one real read", async () => {
  // The read pattern the footer-free path produces: hyparquet asks for the `x` leaf and
  // then the `y` leaf, both inside the row group's single manifest geometry range.
  const inner = recordingBuffer(1_000_000);
  const file = spanBuffer(inner, planSpansFromRanges([[1000, 1090]]));
  const [x, y] = await Promise.all([file.slice(1000, 1045), file.slice(1045, 1090)]);
  assert.deepEqual(inner.calls, [[1000, 1090]], "one span fetch, not two leaf fetches");
  assert.equal(x.byteLength, 45);
  assert.deepEqual(bytesOf(y).slice(0, 3), [1045 % 251, 1046 % 251, 1047 % 251]);
});

test("spanBuffer: a read filling the whole span returns the span promise itself", async () => {
  // What the page walk does: it asks for exactly the span, which must be the SAME promise
  // the leaf reads then share -- otherwise splitting x from y would cost an extra request.
  const inner = recordingBuffer(1_000_000);
  const file = spanBuffer(inner, planSpansFromRanges([[1000, 1090]]));
  const walk = file.slice(1000, 1090);
  const leaf = file.slice(1000, 1045);
  await Promise.all([walk, leaf]);
  assert.deepEqual(inner.calls, [[1000, 1090]]);
});

test("spanBuffer: reads outside every span pass straight through, and byteLength is inner's", async () => {
  const inner = recordingBuffer(1_000_000);
  const file = spanBuffer(inner, planSpansFromRanges([[1000, 1090]]));
  assert.equal(file.byteLength, 1_000_000);
  await file.slice(999_996);
  assert.deepEqual(inner.calls, [[999_996, 1_000_000]]);
});

// ---- evictingCache -----------------------------------------------------------------

test("evictingCache: identical reads share one inner read", async () => {
  const inner = recordingBuffer(1 << 24);
  const cached = evictingCache(inner);
  await Promise.all([cached.slice(100, 200), cached.slice(100, 200)]);
  await cached.slice(100, 200);
  assert.deepEqual(inner.calls, [[100, 200]]);
});

test("evictingCache: a suffix read names the same bytes as the equivalent absolute range", async () => {
  const inner = recordingBuffer(1 << 24);
  const cached = evictingCache(inner);
  await cached.slice(-64);
  await cached.slice((1 << 24) - 64, 1 << 24);
  assert.equal(inner.calls.length, 1, "suffix and absolute forms are one cache entry");
});

test("evictingCache: a REJECTED read is dropped, so the next request retries it", async () => {
  // The bug this exists to prevent: hyparquet's own `cachedAsyncBuffer` memoises the
  // promise, so an `AbortError` from a superseded plan is replayed to every later reader
  // of those bytes and the row groups silently stop rendering for the rest of the session.
  let attempts = 0;
  const inner = {
    byteLength: 1 << 24,
    slice(): Promise<ArrayBuffer> {
      attempts += 1;
      return attempts === 1
        ? Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        : Promise.resolve(new ArrayBuffer(8));
    },
  };
  const cached = evictingCache(inner);
  await assert.rejects(() => Promise.resolve(cached.slice(0, 8)));
  const retried = await cached.slice(0, 8);
  assert.equal(retried.byteLength, 8);
  assert.equal(attempts, 2, "the rejection was not memoised");
});

test("evictingCache: a file smaller than minSize is held whole and sliced in memory", async () => {
  const inner = recordingBuffer(1000);
  const cached = evictingCache(inner, { minSize: 1 << 19 });
  const a = await cached.slice(10, 20);
  const b = await cached.slice(900, 1000);
  assert.deepEqual(inner.calls, [[0, 1000]], "one whole-file read serves every slice");
  assert.deepEqual(bytesOf(a).slice(0, 2), [10, 11]);
  assert.equal(b.byteLength, 100);
});

test("evictingCache: an inverted range throws the same way hyparquet's cacheKey does", () => {
  const cached = evictingCache(recordingBuffer(1 << 24));
  assert.throws(() => cached.slice(200, 100), /invalid empty range/);
  assert.throws(() => cached.slice(-100, 100), /invalid suffix range/);
});

// ---- limiter -----------------------------------------------------------------------

test("limiter: never runs more than `max` jobs at once, and runs all of them", async () => {
  const gate = limiter(3);
  let active = 0;
  let peak = 0;
  const release: (() => void)[] = [];
  const done = Array.from({ length: 10 }, () =>
    gate(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((r) => release.push(r));
      active -= 1;
      return 1;
    }));
  // Let the first batch queue up, then drain one at a time.
  await Promise.resolve();
  assert.equal(peak, 3);
  while (release.length) {
    release.shift()!();
    await new Promise<void>((r) => setTimeout(r, 0));
  }
  assert.equal((await Promise.all(done)).length, 10);
  assert.equal(peak, 3, "the cap held for the whole drain, not just the first batch");
});

test("limiter: a rejecting job frees its slot", async () => {
  const gate = limiter(1);
  await assert.rejects(() => gate(async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await gate(async () => 7), 7);
});

// ---- probeObject -------------------------------------------------------------------

/** A `fetch` stub driven by a per-request handler, recording what it was called with. */
function fakeFetch(handler: (url: string, init: {
  method?: string | undefined;
  headers?: Record<string, string> | undefined;
  signal?: AbortSignal | undefined;
  cache?: FetchCacheMode | undefined;
}) => { status: number; headers?: Record<string, string>; bytes?: number } | Error) {
  const calls: { url: string; method: string; headers: Record<string, string>; cache: FetchCacheMode | undefined }[] = [];
  const impl: FetchLike = (url, init = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(url), method: init.method ?? "GET", headers, cache: init.cache });
    const out = handler(String(url), init);
    if (out instanceof Error) return Promise.reject(out);
    const map = new Map(Object.entries(out.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return Promise.resolve({
      status: out.status,
      ok: out.status >= 200 && out.status < 300,
      headers: { get: (name: string) => map.get(name.toLowerCase()) ?? null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(out.bytes ?? 0)),
    });
  };
  return { impl, calls };
}

test("probeObject: takes the true byte length from Content-Range, and pins the ETag", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 206,
    headers: { "content-range": "bytes 0-0/47558256", etag: '"abc-258"' },
    bytes: 1,
  }));
  const pin = await probeObject("https://host/a.parquet", { fetchImpl: impl });
  assert.deepEqual(pin, { byteLength: 47558256, etag: '"abc-258"' });
  assert.equal(calls[0]!.headers["Range"], "bytes=0-0");
});

test("probeObject: falls back to HEAD when Content-Range is not readable", async () => {
  const { impl, calls } = fakeFetch((_url, init) =>
    init.method === "HEAD"
      ? { status: 200, headers: { "content-length": "1234", etag: '"h"' } }
      : { status: 206, bytes: 1 });   // 206 but no Content-Range (not CORS-exposed)
  const pin = await probeObject("https://host/a.parquet", { fetchImpl: impl });
  assert.deepEqual(pin, { byteLength: 1234, etag: '"h"' });
  assert.deepEqual(calls.map((c) => c.method), ["GET", "HEAD"]);
});

test("probeObject: a host that exposes no ETag probes unpinned rather than failing", async () => {
  const { impl } = fakeFetch(() => ({ status: 206, headers: { "content-range": "bytes 0-0/99" }, bytes: 1 }));
  assert.deepEqual(await probeObject("https://host/a.parquet", { fetchImpl: impl }), { byteLength: 99, etag: null });
});

test("probeObject: a server that reports no usable size fails loudly", async () => {
  const { impl } = fakeFetch((_url, init) =>
    init.method === "HEAD" ? { status: 200, headers: { "content-length": "0" } } : { status: 200, bytes: 1 });
  await assert.rejects(() => probeObject("https://host/a.parquet", { fetchImpl: impl }), /did not report a usable size/);
});

test("probeObject: the byte-0 GET and its HEAD fallback both revalidate with the server", async () => {
  // The pin is the session's idea of WHICH version it is reading, so it must come from the
  // server, never from a browser cache entry for an object that has since been replaced --
  // a host that serves `Cache-Control: immutable` would otherwise pin a stale ETag for a
  // year, and every `If-Match` read after it would 412.
  const { impl, calls } = fakeFetch((_url, init) =>
    init.method === "HEAD"
      ? { status: 200, headers: { "content-length": "1234", etag: '"h"' } }
      : { status: 206, bytes: 1 });
  await probeObject("https://host/a.parquet", { fetchImpl: impl });
  assert.deepEqual(calls.map((c) => [c.method, c.cache]), [["GET", "no-cache"], ["HEAD", "no-cache"]]);
});

test("probeExists: the byte-0 GET and its HEAD fallback both revalidate with the server", async () => {
  // A manifest that was published after the page last looked must be found, and one that
  // was deleted must not be: existence is as version-sensitive as the ETag.
  const { impl, calls } = fakeFetch((_url, init) =>
    init.method === "HEAD" ? { status: 200 } : { status: 500 });
  assert.deepEqual(await probeExists("https://host/a.gpqm", { fetchImpl: impl }), { present: true, status: 200 });
  assert.deepEqual(calls.map((c) => [c.method, c.cache]), [["GET", "no-cache"], ["HEAD", "no-cache"]]);
});

// ---- rangeBuffer -------------------------------------------------------------------

test("rangeBuffer: every range read carries Range and the pinned ETag as If-Match", async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 206, headers: { etag: '"v1"' }, bytes: 16 }));
  const stats = createFetchStats('"v1"');
  const buf = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: '"v1"', stats, fetchImpl: impl });
  await buf.slice(0, 16);
  await buf.slice(100, 116);
  assert.deepEqual(calls.map((c) => c.headers["Range"]), ["bytes=0-15", "bytes=100-115"]);
  assert.deepEqual(calls.map((c) => c.headers["If-Match"]), ['"v1"', '"v1"']);
  assert.equal(stats.etag, '"v1"');
  assert.equal(stats.etagEnforcement, "if-match");
});

test("rangeBuffer: a 412 surfaces as ObjectChangedError, not as a range failure", async () => {
  const { impl } = fakeFetch(() => ({ status: 412 }));
  const stats = createFetchStats('"v1"');
  const buf = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: '"v1"', stats, fetchImpl: impl });
  const e = await Promise.resolve(buf.slice(0, 16)).then(() => null, (err: unknown) => err);
  assert.ok(e instanceof ObjectChangedError, `expected ObjectChangedError, got ${String(e)}`);
  assert.match(String((e as Error).message), /changed on the server/);
  assert.match(String((e as Error).message), /reload/);
  assert.equal(stats.failed, 1);
});

test("rangeBuffer: a 206 whose ETag differs from the pin is ObjectChangedError too", async () => {
  // The case `If-Match` cannot catch: a cache (or a host that ignores the header) answers
  // with a different version of the object. The response's own ETag is the second check.
  const { impl } = fakeFetch(() => ({ status: 206, headers: { etag: '"v2"' }, bytes: 16 }));
  const stats = createFetchStats('"v1"');
  const buf = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: '"v1"', stats, fetchImpl: impl });
  const e = await Promise.resolve(buf.slice(0, 16)).then(() => null, (err: unknown) => err);
  assert.ok(e instanceof ObjectChangedError, `expected ObjectChangedError, got ${String(e)}`);
  assert.match(String((e as Error).message), /"v1"/);
  assert.match(String((e as Error).message), /"v2"/);
});

test("rangeBuffer: no pin means no If-Match, no ETag comparison, and etag: null in stats", async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 206, headers: { etag: '"whatever"' }, bytes: 16 }));
  const stats = createFetchStats(null);
  const buf = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: null, stats, fetchImpl: impl });
  await buf.slice(0, 16);
  assert.equal(calls[0]!.headers["If-Match"], undefined);
  assert.equal(stats.etag, null);
  assert.equal(stats.etagEnforcement, "unpinned");
});

test("rangeBuffer: a host that rejects If-Match degrades to comparing response ETags", async () => {
  // Verified against the bucket serving these artifacts: its CORS config allows only
  // `range`, so a browser's preflight for `if-match` is refused (403) and the fetch fails
  // with a bare TypeError. Degrading keeps the pin enforced by the second mechanism
  // instead of making every read fail.
  let refused = 0;
  const { impl, calls } = fakeFetch((_url, init) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (headers["If-Match"] !== undefined) {
      refused += 1;
      return new TypeError("Failed to fetch");
    }
    return { status: 206, headers: { etag: '"v1"' }, bytes: 16 };
  });
  const stats = createFetchStats('"v1"');
  const buf = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: '"v1"', stats, fetchImpl: impl });
  assert.equal((await buf.slice(0, 16)).byteLength, 16);
  await buf.slice(100, 116);
  assert.equal(refused, 1, "the header is dropped for the rest of the session, not retried per read");
  assert.equal(stats.etagEnforcement, "response-etag");
  assert.equal(calls.length, 3, "one refused attempt, its retry, then one plain read");
  // The pin is still enforced: a changed object is still caught by its response ETag.
  const changed = fakeFetch(() => ({ status: 206, headers: { etag: '"v9"' }, bytes: 16 }));
  const stats2 = createFetchStats('"v1"');
  const buf2 = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: '"v1"', stats: stats2, fetchImpl: changed.impl, ifMatch: "never" });
  await assert.rejects(() => Promise.resolve(buf2.slice(0, 16)), ObjectChangedError);
});

test("rangeBuffer: range reads leave the browser cache alone", async () => {
  // Revalidation is for the probes. A range under a pinned ETag is either carrying
  // `If-Match` (which a browser never answers from cache) or is checked against the pin
  // on arrival, so it may be served from cache like any other immutable bytes.
  const { impl, calls } = fakeFetch(() => ({ status: 206, headers: { etag: '"v1"' }, bytes: 16 }));
  const buf = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: '"v1"', stats: createFetchStats('"v1"'), fetchImpl: impl });
  await buf.slice(0, 16);
  assert.equal(calls[0]!.cache, undefined);
});

test("rangeBuffer: a stale cached range is re-read from the server before it counts as a change", async () => {
  // Without `If-Match` (a host whose CORS refuses it), a browser may answer a range from a
  // cache entry for the PREVIOUS version of the object while the pin, taken fresh, names the
  // current one. That is a stale cache, not a changed object: re-read once bypassing the
  // cache, and only a server that still answers with another ETag is ObjectChangedError.
  const { impl, calls } = fakeFetch((_url, init) =>
    ({ status: 206, headers: { etag: init.cache === "reload" ? '"v2"' : '"v1"' }, bytes: 16 }));
  const stats = createFetchStats('"v2"');
  const buf = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: '"v2"', stats, fetchImpl: impl, ifMatch: "never" });
  assert.equal((await buf.slice(0, 16)).byteLength, 16);
  assert.deepEqual(calls.map((c) => c.cache), [undefined, "reload"]);
  assert.equal(stats.requests, 2, "the re-read is a request on the wire");
  assert.equal(stats.failed, 0);

  const changed = fakeFetch(() => ({ status: 206, headers: { etag: '"v9"' }, bytes: 16 }));
  const buf2 = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: '"v2"', stats: createFetchStats('"v2"'), fetchImpl: changed.impl, ifMatch: "never" });
  await assert.rejects(() => Promise.resolve(buf2.slice(0, 16)), ObjectChangedError);
  assert.deepEqual(changed.calls.map((c) => c.cache), [undefined, "reload"], "re-read once, then give up");
});

test("rangeBuffer: a non-206/200 status is a plain range failure, distinct from a changed object", async () => {
  const { impl } = fakeFetch(() => ({ status: 500 }));
  const stats = createFetchStats(null);
  const buf = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: null, stats, fetchImpl: impl });
  const e = await Promise.resolve(buf.slice(0, 16)).then(() => null, (err: unknown) => err);
  assert.ok(!(e instanceof ObjectChangedError));
  assert.match(String((e as Error).message), /range read failed: HTTP 500/);
  assert.equal(stats.failed, 1);
});

test("rangeBuffer: counts requests, bytes, completions and peak concurrency", async () => {
  const { impl } = fakeFetch(() => ({ status: 206, bytes: 16 }));
  const stats = createFetchStats(null);
  const buf = rangeBuffer({ url: "https://host/a.parquet", byteLength: 1000, etag: null, stats, fetchImpl: impl, concurrency: 2 });
  await Promise.all([buf.slice(0, 16), buf.slice(16, 32), buf.slice(32, 48)]);
  assert.equal(stats.requests, 3);
  assert.equal(stats.bytes, 48);
  assert.equal(stats.completed, 3);
  assert.equal(stats.inflight, 0);
  assert.ok(stats.peakInflight <= 2, `peakInflight ${stats.peakInflight} exceeded the cap`);
});

test("rangeBuffer: concurrency defaults to DEFAULT_CONCURRENCY and is configurable", async () => {
  assert.equal(DEFAULT_CONCURRENCY, 8);
  for (const [concurrency, cap] of [[undefined, 8], [2, 2], [24, 24]] as const) {
    let active = 0;
    let peak = 0;
    const impl: FetchLike = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((r) => setTimeout(r, 1));
      active -= 1;
      return {
        status: 206, ok: true,
        headers: { get: () => null },
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
      };
    };
    const stats = createFetchStats(null);
    const buf = rangeBuffer(concurrency === undefined
      ? { url: "u", byteLength: 1e6, etag: null, stats, fetchImpl: impl }
      : { url: "u", byteLength: 1e6, etag: null, stats, fetchImpl: impl, concurrency });
    await Promise.all(Array.from({ length: 40 }, (_, i) => buf.slice(i * 4, i * 4 + 4)));
    assert.equal(peak, cap, `concurrency ${String(concurrency)} produced peak ${peak}`);
  }
});

test("rangeBuffer: a read whose plan aborted while it queued is never issued", async () => {
  // The reason the gate checks the signal AFTER admission rather than before queueing: a
  // read can sit behind 8 others for seconds, and issuing it once its plan is superseded
  // is pure waste.
  const controller = new AbortController();
  let issued = 0;
  const impl: FetchLike = async () => {
    issued += 1;
    // Abort while the first read is in flight, so the queued ones are admitted after it.
    controller.abort();
    await new Promise<void>((r) => setTimeout(r, 1));
    return {
      status: 206, ok: true,
      headers: { get: () => null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
    };
  };
  const stats = createFetchStats(null);
  const buf = rangeBuffer({
    url: "u", byteLength: 1e6, etag: null, stats, fetchImpl: impl, concurrency: 1,
    signal: () => controller.signal,
  });
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, (_, i) => Promise.resolve(buf.slice(i * 4, i * 4 + 4))));
  assert.equal(issued, 1, "only the read already in flight was issued");
  assert.equal(results.filter((r) => r.status === "rejected").length, 4);
  assert.ok(results.every((r) => r.status === "fulfilled" || isAbort(r.reason)));
  assert.equal(stats.aborted, 4);
});

test("isAbort: true for a cancelled fetch's DOMException and for our own synthetic one", () => {
  assert.ok(isAbort(Object.assign(new Error("x"), { name: "AbortError" })));
  assert.ok(isAbort(new Error("aborted before issue")));
  assert.ok(!isAbort(new Error("range read failed: HTTP 500")));
  assert.ok(!isAbort(undefined));
  // A read cancelled by ANOTHER plan is a failure to show, not this caller's cancellation
  // -- and its message would otherwise trip the substring heuristic. See
  // `view-plan.ts`'s `ForeignAbortError`.
  assert.ok(!isAbort(Object.assign(new Error("... `ForeignAbortOptions` ..."), { name: "ForeignAbortError" })));
});

// ---- a superseded plan's abort must not kill the plan that replaces it --------------
//
// Reproduced in a real browser against the S3-hosted artifacts, and invisible locally: a
// fast server settles a plan's reads before the next plan starts. Over S3 it happened on
// EVERY load. `fitToArtifact` re-framed the camera, so plan 2 superseded plan 1 while 8 of
// its 13 span reads were still in flight -- and plan 2 selected the same 13 row groups, so
// its reads joined plan 1's in-flight promises in `spanBuffer`'s memo and `evictingCache`.
// Those promises then rejected with plan 1's `AbortError`. Plan 2's own signal was not
// aborted, so nothing retried and nothing classified it as cancellation-of-us: 4 row groups
// on screen, nothing in flight, no error shown.
//
// The rule these pin down: an abort belonging to ANOTHER plan is not this caller's
// cancellation, it is a read that has to be re-issued -- once, under whichever plan is
// current now (`rangeBuffer` reads `signal()` at issue time, so the re-issued read carries
// the live plan's signal). A caller whose own plan is gone still gets its `AbortError`.

/** The `AbortError` a cancelled `fetch` rejects with. */
function abortError(): Error {
  return Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

const tick = (): Promise<void> => new Promise<void>((r) => { setTimeout(r, 0); });

/** A `fetch` that HOLDS every range read open until `release()`, and rejects the moment
 *  that read's own signal aborts -- i.e. what a high-latency origin does, and what a local
 *  server never gives you long enough to observe. */
function holdingFetch() {
  const issued: string[] = [];
  const held: (() => void)[] = [];
  let holding = true;
  const impl: FetchLike = (_url, init = {}) => {
    const range = (init.headers ?? {})["Range"] ?? "";
    issued.push(range);
    const m = /bytes=(\d+)-(\d+)/.exec(range);
    const bytes = m ? Number(m[2]) - Number(m[1]) + 1 : 0;
    return new Promise((resolve, reject) => {
      const signal = init.signal;
      const onAbort = (): void => { reject(abortError()); };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort);
      const settle = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve({
          status: 206,
          ok: true,
          headers: { get: () => null },
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(bytes)),
        });
      };
      if (holding) held.push(settle);
      else setTimeout(settle, 0);
    });
  };
  /** Let everything held -- and everything issued from now on -- complete. */
  const release = (): void => { holding = false; while (held.length) held.shift()!(); };
  return { impl, issued, release };
}

/** An inner buffer shaped like `rangeBuffer`: it reads the CURRENT plan's signal at issue
 *  time, holds the read open, and rejects with an `AbortError` if THAT plan is cancelled
 *  while it is in flight. Used to exercise each memo layer on its own. */
function planAwareInner(currentSignal: () => AbortSignal, byteLength = 1 << 24) {
  const calls: [number, number][] = [];
  const held: (() => void)[] = [];
  return {
    calls,
    byteLength,
    release(): void { while (held.length) held.shift()!(); },
    slice(start: number, end?: number): Promise<ArrayBuffer> {
      const hi = end ?? byteLength;
      calls.push([start, hi]);
      const signal = currentSignal();
      return new Promise<ArrayBuffer>((resolve, reject) => {
        if (signal.aborted) { reject(abortError()); return; }
        const onAbort = (): void => { reject(abortError()); };
        signal.addEventListener("abort", onAbort);
        held.push(() => {
          signal.removeEventListener("abort", onAbort);
          resolve(new ArrayBuffer(hi - start));
        });
      });
    },
  };
}

/**
 * Hold a plan's reads so its rejections are never unhandled, and report a lost one as an
 * assertion rather than as whatever the test runner makes of a stray `AbortError`.
 *
 * Called BEFORE the abort (that is when the handlers have to be attached: the reads reject
 * during the tick that follows) and awaited after.
 */
function arrivals(reads: readonly Promise<ArrayBuffer>[]): () => Promise<ArrayBuffer[]> {
  const settled = Promise.allSettled(reads);
  return async (): Promise<ArrayBuffer[]> => {
    const out = await settled;
    const lost = out.findIndex((r) => r.status === "rejected");
    if (lost >= 0) {
      assert.fail(`the live plan lost read ${lost}: ` +
        String((out[lost] as PromiseRejectedResult).reason));
    }
    return out.map((r) => (r as PromiseFulfilledResult<ArrayBuffer>).value);
  };
}

test("the stack: spans a superseded plan aborted are re-issued for the plan that replaces them", async () => {
  // The observed failure, to scale: 13 spans, all in flight when the plan that asked for
  // them is superseded by one selecting the same 13.
  const ranges: [number, number][] =
    Array.from({ length: 13 }, (_, i) => [1000 + i * 1000, 1000 + i * 1000 + 900]);
  const { impl, issued, release } = holdingFetch();
  const planA = new AbortController();
  const planB = new AbortController();
  /** The "most recent plan wins" latch `hyparquet.ts` keeps, read per read. */
  let current: AbortSignal = planA.signal;
  const stats = createFetchStats(null);
  const wire = { signal: () => current, stats };
  const file = spanBuffer(
    evictingCache(rangeBuffer({
      url: "https://host/a.parquet", byteLength: 1e6, etag: null, stats,
      fetchImpl: impl, concurrency: 13, signal: () => current,
    }), wire),
    planSpansFromRanges(ranges),
    wire,
  );

  // Plan A dispatches every span, exactly as `streamViewPlan` does...
  const a = ranges.map(([lo, hi]) => Promise.resolve(file.slice(lo, hi)));
  for (const p of a) p.catch(() => { /* plan A's reads are allowed to die with plan A */ });
  await tick();
  assert.equal(issued.length, 13, "plan A's 13 span reads are in flight");

  // ...then the camera is re-framed and plan B supersedes it, selecting the same row groups,
  // so each of its reads joins an in-flight promise of plan A's at BOTH memo layers...
  current = planB.signal;
  const b = arrivals(ranges.map(([lo, hi]) => Promise.resolve(file.slice(lo, hi))));
  // ...and only now does plan A's abort land, killing the promises plan B is waiting on.
  planA.abort();
  await tick();
  release();

  assert.deepEqual(
    (await b()).map((buf) => buf.byteLength), ranges.map(() => 900),
    "plan B must receive every span it asked for");
  assert.equal(issued.length, 26, "each aborted read re-issued exactly once, under plan B");
  assert.equal(stats.retriedAfterForeignAbort, 13);
  assert.equal(stats.aborted, 13);
  assert.equal(stats.completed, 13);
});

test("evictingCache: a cached read another plan aborted is re-issued for a live caller", async () => {
  const planA = new AbortController();
  const planB = new AbortController();
  let current: AbortSignal = planA.signal;
  const stats = createFetchStats(null);
  const inner = planAwareInner(() => current);
  const cached = evictingCache(inner, { signal: () => current, stats });

  const a = Promise.resolve(cached.slice(100, 200));
  a.catch(() => { /* plan A's own read */ });
  await tick();
  current = planB.signal;
  const b = arrivals([Promise.resolve(cached.slice(100, 200))]);
  planA.abort();
  await tick();
  inner.release();

  assert.deepEqual((await b()).map((buf) => buf.byteLength), [100]);
  assert.deepEqual(inner.calls, [[100, 200], [100, 200]], "re-issued once, under plan B");
  // Both waiters re-issue and then SHARE the one new read: the latch says which plan is
  // current, not which waiter belongs to it -- so the counter counts waiters, and
  // `inner.calls` above is what proves only one extra read crossed the wire.
  assert.equal(stats.retriedAfterForeignAbort, 2);
});

test("spanBuffer: an in-flight span another plan aborted is re-issued for a live caller", async () => {
  const planA = new AbortController();
  const planB = new AbortController();
  let current: AbortSignal = planA.signal;
  const stats = createFetchStats(null);
  const inner = planAwareInner(() => current);
  const file = spanBuffer(inner, planSpansFromRanges([[1000, 1090]]), { signal: () => current, stats });

  // Sub-slices, which is what hyparquet actually asks for: the two GeoArrow leaves inside
  // the row group's one span.
  const a = Promise.resolve(file.slice(1000, 1045));
  a.catch(() => { /* plan A's own read */ });
  await tick();
  current = planB.signal;
  const b = arrivals([
    Promise.resolve(file.slice(1000, 1045)),
    Promise.resolve(file.slice(1045, 1090)),
  ]);
  planA.abort();
  await tick();
  inner.release();

  assert.deepEqual((await b()).map((buf) => buf.byteLength), [45, 45]);
  assert.deepEqual(inner.calls, [[1000, 1090], [1000, 1090]],
    "one span fetch re-issued once, not one per leaf");
});

test("a caller whose OWN plan aborted gets the AbortError, with no retry", async () => {
  // The other half of the rule, and the reason the retry is bounded to one: a plan that is
  // itself superseded must not re-issue anything, or a viewer being zoomed continuously
  // would re-issue reads forever.
  const planA = new AbortController();
  const planB = new AbortController();
  let current: AbortSignal = planA.signal;
  const stats = createFetchStats(null);
  const inner = planAwareInner(() => current);
  const wire = { signal: () => current, stats };
  const file = spanBuffer(evictingCache(inner, wire), planSpansFromRanges([[1000, 1090]]), wire);

  const a = Promise.resolve(file.slice(1000, 1090));
  a.catch(() => { /* plan A's own read */ });
  await tick();
  current = planB.signal;
  const b = Promise.resolve(file.slice(1000, 1090));
  // Captured now, not awaited after the tick: `b` rejects DURING the tick, and a rejected
  // promise nobody is holding yet is an unhandled rejection.
  const outcome = b.then(() => null, (e: unknown) => e);
  planB.abort();   // plan B is superseded in turn before plan A's abort even lands
  planA.abort();
  await tick();

  assert.ok(isAbort(await outcome), `expected an AbortError, got ${String(await outcome)}`);
  assert.equal(inner.calls.length, 1, "nothing re-issued for a caller that is itself gone");
  assert.equal(stats.retriedAfterForeignAbort, 0);
});

test("with no signal accessor an abort passes through: whose abort it was is unknowable", async () => {
  // Deliberate: without a way to ask "is the plan that wants these bytes still live?" there
  // is no such thing as a FOREIGN abort, so both memo layers behave exactly as they did --
  // drop the entry, reject the waiter, and let the next request retry it (the rule
  // `evictingCache` has always had).
  const planA = new AbortController();
  const inner = planAwareInner(() => planA.signal);
  const file = spanBuffer(evictingCache(inner), planSpansFromRanges([[1000, 1090]]));
  const read = Promise.resolve(file.slice(1000, 1090));
  await tick();
  planA.abort();
  await assert.rejects(() => read, (e: unknown) => isAbort(e));
  assert.equal(inner.calls.length, 1);
});
