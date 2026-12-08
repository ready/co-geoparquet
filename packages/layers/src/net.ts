/**
 * Small wire helpers shared by the readers: the concurrency gate, the request counters a
 * stats overlay reads, the existence probe for a companion manifest, and the errors a
 * caller has to be able to tell apart (a superseded read vs a changed object).
 *
 * Deliberately dependency-free, so `@ready.net/co-geoparquet-layers`'s main entry point stays
 * free of a Parquet reader (see `index.ts`) and this module can be unit tested with a fake
 * `fetch` and no network at all.
 *
 * Range reads themselves belong to loaders.gl: both paths read through `ParquetSource`,
 * whose `HttpFile` sizes the object, coalesces ranges and checks every response against the
 * object's length and validators.
 *
 * ## Concurrency: why the default is 8, and when to raise it
 *
 * One plan can select hundreds of row groups. A browser opens only ~6 connections per
 * origin over HTTP/1.1, so everything beyond that sits in the connection pool holding
 * promises and response buffers; zoom a few times before they drain and there are thousands
 * live. The default cap of 8 sits just ABOVE that ~6 so a connection never idles waiting
 * for the queue to release the next read, and low enough that a superseded plan's unissued
 * reads are simply never issued rather than issued and then aborted (cancellation cannot
 * undo work already dispatched). Behind an HTTP/2 front the per-origin limit does not exist
 * and this gate becomes the only limiter: 16-32 is the range to try, hence `concurrency` is
 * an option rather than a constant.
 */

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
 * Counters over what actually crossed the wire. A HUD or a diagnostics dump reads these;
 * they are mutated in place so a caller can hold the same object across plans.
 *
 * `inflight` is the interesting one when something is wrong: if it climbs without bound
 * while a user zooms, superseded plans are still fetching and the abort path is broken.
 * `aborted` climbing instead is cancellation doing its job.
 */
export interface FetchStats {
  /** Requests ISSUED. */
  requests: number;
  /** Bytes requested, summed over responses -- what the format's "we fetched x% of the
   *  file" claim is measured against. */
  bytes: number;
  inflight: number;
  peakInflight: number;
  completed: number;
  aborted: number;
  failed: number;
  /** The object version reads are checked against, or `null` when the host exposed no
   *  `ETag` (cross-origin, unless it is listed in `Access-Control-Expose-Headers`). */
  etag: string | null;
  /** Whether that check is in force. See {@link EtagEnforcement}. */
  etagEnforcement: EtagEnforcement;
}

/** How reads are held to one version of the object: `response-etag` when every range
 *  response's `ETag` is compared with the one the object was opened at (loaders.gl's
 *  `HttpFile` does this, and fails the read when it differs), `unpinned` when the host
 *  exposed no `ETag` and only the object's length is checked. */
export type EtagEnforcement = "response-etag" | "unpinned";

/** A zeroed {@link FetchStats} checked against `etag` (`null` for an unpinned read). */
export function createFetchStats(etag: string | null): FetchStats {
  return {
    requests: 0, bytes: 0, inflight: 0, peakInflight: 0, completed: 0, aborted: 0, failed: 0,
    etag,
    etagEnforcement: etag === null ? "unpinned" : "response-etag",
  };
}

// ---- the manifest probe --------------------------------------------------------------

/** The two `fetch` cache modes this module asks for. `"no-cache"` keeps using the browser
 *  cache but revalidates every entry with the server first (a `304` when nothing changed),
 *  whatever `Cache-Control` the host sent -- `immutable` included. `"reload"` skips the
 *  cache for the request and refreshes the entry with what the server answers. */
export type FetchCacheMode = "no-cache" | "reload";

/** The subset of `fetch` this module uses, so tests (and a caller that needs to add auth
 *  headers or route through a proxy) can supply their own. The global `fetch` satisfies
 *  it structurally. A custom implementation that ignores `cache` still works; it just
 *  gives up the protection against a stale browser cache described on {@link probeExists}. */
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

export interface ObjectPresence {
  readonly present: boolean;
  readonly status: number | null;
}

/**
 * Does this object exist? -- a one-byte Range GET reduced to a yes/no and, crucially, NOT
 * throwing when the answer is no.
 *
 * It is asked about a file that may legitimately not be there -- the companion `.gpqm` beside a plain GeoParquet (see `layer-support.ts`'s
 * `planParquetSource`) -- where "absent" is a normal answer that selects a different code
 * path, and turning it into an exception would mean distinguishing "no manifest" from "the
 * network is down" by parsing error messages.
 *
 * `Range: bytes=0-0` rather than HEAD: a one-byte GET is the request this format's hosts are known to serve correctly, and a HEAD
 * is not always allowed by a bucket's CORS policy even where GET is. A 200 counts as
 * present too (a server free to ignore `Range`), and 403/404/410 as absent -- an
 * S3 bucket without public `ListBucket` answers 403, not 404, for an object that does not
 * exist, so treating only 404 as absent would misreport every missing manifest on such a
 * host as a hard failure. Anything else (405, 5xx, a thrown request) is not an answer about
 * existence, so HEAD is asked as well before giving up.
 *
 * An abort propagates: the caller cancelled, which is neither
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

/** The `Range: bytes=0-0` GET the probe opens with, or `undefined` when the request itself
 *  failed (a network error, a CORS refusal) and HEAD should be asked instead. An abort is
 *  the caller cancelling the load, not a reason to try HEAD, so it propagates.
 *
 *  It revalidates (`cache: "no-cache"`), as does the HEAD fallback: a publisher may add or
 *  remove a manifest in place, and a browser cache entry a host marked `immutable` would
 *  otherwise answer with last year's state. */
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

// ---- over-long range responses --------------------------------------------------------

/** `bytes=a-b` from a request's headers, or `null`. */
function requestedRange(init: { headers?: unknown } | undefined): [number, number] | null {
  const headers = init?.headers;
  let value: string | null | undefined;
  if (headers instanceof Headers) value = headers.get("range");
  else if (Array.isArray(headers)) value = (headers.find(([k]) => String(k).toLowerCase() === "range") ?? [])[1];
  else if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === "range") value = String(v);
  }
  const m = /^bytes=(\d+)-(\d+)$/.exec(value ?? "");
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * A fetch that trims a `206` which starts at the requested byte but runs past the requested
 * end. Vite's dev server answers `Range: bytes=0-0` -- the one-byte probe loaders.gl sends to
 * learn an object's size and ETag -- with the whole file under a `206`, which loaders.gl
 * rejects. Only the requested bytes are read; the rest of the body is cancelled.
 *
 * A `200` (a server that ignores `Range`) is passed through untouched and still fails:
 * accepting it would make every row-group read a whole-file download.
 */
export function trimOverlongRanges(base: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    const want = requestedRange(init);
    if (want === null || response.status !== 206 || response.body === null) return response;
    const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.headers.get("content-range") ?? "");
    if (m === null) return response;
    const [start, end] = want;
    if (Number(m[1]) !== start || Number(m[2]) <= end) return response;
    const length = end - start + 1;
    const out = new Uint8Array(length);
    let filled = 0;
    const reader = response.body.getReader();
    while (filled < length) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, length - filled);
      out.set(value.subarray(0, take), filled);
      filled += take;
    }
    await reader.cancel().catch(() => undefined);
    if (filled < length) return new Response(null, { status: 502, statusText: "short range body" });
    const headers = new Headers(response.headers);
    headers.set("content-range", `bytes ${start}-${end}/${m[3]}`);
    headers.set("content-length", String(length));
    return new Response(out, { status: 206, statusText: response.statusText, headers });
  };
}

// ---- loaders.gl worker options --------------------------------------------------------

/**
 * The loaders.gl options that decide where `ParquetSource` decodes: `core.worker: false`
 * decodes on the main thread, and `parquet.workerUrl` points at a worker script the app
 * serves itself. loaders.gl locates its worker with `new URL(..., import.meta.url)`, which
 * bundlers do not always copy into the build, so an app whose build has no worker file
 * needs one of the two.
 */
export interface LoaderWorkerOptions {
  readonly core?: {
    readonly worker?: boolean | "auto";
    readonly reuseWorkers?: boolean;
    readonly maxConcurrency?: number;
    readonly maxMobileConcurrency?: number;
    readonly _workerType?: string;
  };
  readonly parquet?: { readonly workerUrl?: string };
}

const WORKER_CORE_KEYS = ["worker", "reuseWorkers", "maxConcurrency", "maxMobileConcurrency", "_workerType"] as const;

/** The {@link LoaderWorkerOptions} in a set of loaders.gl options; everything else is dropped. */
export function pickWorkerOptions(options: { readonly core?: object; readonly parquet?: unknown } | undefined): LoaderWorkerOptions {
  const core: Record<string, unknown> = {};
  const given = (options?.core ?? {}) as Record<string, unknown>;
  for (const key of WORKER_CORE_KEYS) if (given[key] !== undefined) core[key] = given[key];
  const workerUrl = (options?.parquet as { workerUrl?: unknown } | undefined)?.workerUrl;
  return {
    ...(Object.keys(core).length === 0 ? {} : { core }),
    ...(typeof workerUrl === "string" ? { parquet: { workerUrl } } : {}),
  };
}

/** `createDataSource` options for `ParquetSource`: `fetch`, the worker options, and any
 *  other `parquet` options (a supplied footer). */
export function parquetSourceOptions(
  fetch: unknown, workers: LoaderWorkerOptions | undefined, parquet: Record<string, unknown> = {},
): Record<string, unknown> {
  const merged = { ...workers?.parquet, ...parquet };
  return {
    core: { ...workers?.core, fetch },
    ...(Object.keys(merged).length === 0 ? {} : { parquet: merged }),
  };
}

// ---- errors -------------------------------------------------------------------------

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
  /** The `ETag` this session opened the object at, or `null` when the host exposed none
   *  (the change was then seen in the object's length). */
  readonly expected: string | null;
  /** What the server answered with, when it said. */
  readonly received: string | null;

  constructor(url: string, expected: string | null, received: string | null, options?: { cause?: unknown }) {
    super(
      `${url} changed on the server while it was being read (opened at ` +
        `${expected === null ? "a different length" : `ETag ${expected}`}, server now serves ` +
        `${received ?? "a different version"}). Byte ranges already read are from the previous ` +
        "version, so this view cannot be completed -- reload the page to read the new one.",
      options,
    );
    this.url = url;
    this.expected = expected;
    this.received = received;
  }
}

/** loaders.gl's identity failures -- the object's length or validators changed, or a
 *  supplied footer does not match it -- as {@link ObjectChangedError}; anything else as is. */
export function objectChanged(error: unknown, url: string, etag: string | null): unknown {
  const message = error instanceof Error ? error.message : "";
  if (!/HTTP file (length|ETag|Last-Modified value) changed|stale footer/.test(message)) return error;
  return new ObjectChangedError(url, etag, null, { cause: error });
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
 *  {@link abortError} makes for a read whose plan was superseded before it was issued. */
export function isAbort(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { name, message } = e as { name?: unknown; message?: unknown };
  // The one known false positive of the message heuristic below, and the one it must not
  // make: `view-plan.ts`'s `ForeignAbortError` reports a read cancelled by a plan OTHER
  // than the caller's, which is a failure to show precisely because it is not the caller's
  // cancellation -- and its message says "cancelled". Matched by name so this
  // module still imports nothing.
  if (name === "ForeignAbortError") return false;
  return name === "AbortError" || /abort/i.test(String(message ?? ""));
}
