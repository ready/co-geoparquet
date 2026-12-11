/**
 * The manifest path's row-group reader, backed by loaders.gl's `ParquetSource`.
 *
 * It implements the {@link COGeoParquetFetcher} contract (`ready`, `fetchRowGroup`,
 * `schema()`, `stats()`, `dispose()`), so the manifest still plans the view (`query.ts`'s
 * `planView`) and `view-plan.ts`'s `streamViewPlan` still drives the reads, builds the Arrow
 * batches and keeps each row group's unsimplified `part` for re-thinning. Each row group is
 * one `ParquetSource.read({rowGroups: [g], columns, concurrency, signal})`, whose Arrow
 * `RecordBatch` is flattened into the {@link FeatureBatch} shape (x/y, offsets, `lodLevel`,
 * `vertexErr`, attributes).
 *
 * ## Row-group addressing
 *
 * `RowGroupFetcher` is handed a row group's FILE row range (`[start, end)`, from the
 * manifest's `row_start`/`row_count`). `ParquetSource` addresses row groups by their global
 * index, and reports each one's `rowOffset`; the range is matched against those, and a
 * manifest whose row range matches no row group of the file is refused rather than read
 * approximately.
 *
 * ## The footer
 *
 * `ParquetSource` locates column chunks from the Parquet footer. Where it gets one, in order:
 *
 *   1. `footer` passed by the caller (bytes, or a URL fetched through the same `fetch`).
 *   2. The manifest's own: a manifest header with `footer` (a trimmed `FileMetaData`) and
 *      `parquet_bytes` carries one, which covers the geometry, `vertex_err` and the
 *      manifest's addressed attribute columns. It is used when every requested column is
 *      among those, and then `stats().source` is `"manifest"`.
 *   3. Otherwise `ParquetSource` reads the file's own footer: `source` is `"footer"` and
 *      `footerReason` says why (no `footer` in the manifest, or the column it lacks).
 *
 * A supplied footer goes to `ParquetSource` as `parquet.footer`, with
 * `parquet.fileByteLength` (the caller's, else the manifest's `parquet_bytes`) and
 * `parquet.objectVersion.etag` when the caller gave one. With all three opening sends no
 * request for the Parquet object; without an ETag, `ParquetSource` makes one one-byte probe
 * to learn it. `footerBytes` counts what opening read either way.
 *
 * ## Object changes
 *
 * loaders.gl's `HttpFile` checks every range response against the length and validators
 * the object was opened at. A mismatch -- the object was replaced, or a supplied footer is
 * stale -- is rethrown as {@link ObjectChangedError}, which an app turns into "the dataset
 * changed, reload".
 */
import { DataType } from "apache-arrow";
import type { Data, RecordBatch, Struct, Vector } from "apache-arrow";
import { createDataSource } from "@loaders.gl/core";
import { convertSchemaToArrow } from "@loaders.gl/core/schema-utils";
import { ParquetLoader } from "@loaders.gl/tables/parquet";
import type { ParquetSource, ParquetSourceMetadata } from "@loaders.gl/tables/parquet";

import { DEFAULT_CONCURRENCY, abortError, createFetchStats, isAbort, limiter, objectChanged, parquetSourceOptions, trimOverlongRanges } from "./net.js";
import type { FetchLike, FetchStats, LoaderWorkerOptions } from "./net.js";
import { CACHE_BYTE_BUDGET, createDecodeCache } from "./decode-cache.js";
import { concatFeatureBatches } from "./geoarrow.js";
import type { AttributeColumn, FeatureBatch, GeometryDepth } from "./geoarrow.js";
import { bboxFrom, geoBbox, geoColumn, geoEncoding, parseGeo } from "./geo.js";
import { depthForGeometryTypes, geoArrowType } from "./geometry-types.js";
import type { COGeoParquetColumn, COGeoParquetFetchStats, COGeoParquetFetcher } from "./layer-support.js";
import { readableVertexErr } from "./manifest.js";
import type { Manifest } from "./manifest.js";
import { arrowColumns } from "./plain.js";
import type { Bbox } from "./query.js";
import type { RowGroupFetcher } from "./view-plan.js";

/** The `vertex_err` column's name. */
const VERTEX_ERR_COLUMN = "vertex_err";

/** Serialized Parquet `FileMetaData` thrift bytes, or a URL to fetch them from. */
export type FooterInput = ArrayBuffer | Uint8Array | string;

export interface LoadersFetcherOptions {
  readonly parquetUrl: string;
  /** The artifact's decoded manifest: the depth, bbox and `vertex_err` declaration come from
   *  its header, and its row ranges are what `fetchRowGroup` is asked for. */
  readonly manifest: Manifest;
  readonly manifestUrl?: string;
  /** Passthrough attribute columns to carry with every row group. */
  readonly columns?: readonly string[];
  /** Row-group reads in flight at once, and the `concurrency` every `ParquetSource.read`
   *  is given (its own default of 1 is several times slower). Default 8. */
  readonly concurrency?: number;
  /** Decode-cache budget in bytes; default 192 MiB. */
  readonly cacheBytes?: number;
  /** Also read `vertex_err` where the manifest declares a readable one. */
  readonly vertexErr?: boolean;
  /** Serialized `FileMetaData` (possibly trimmed to the columns read), or a URL to fetch it
   *  from, forwarded to `ParquetSource` as `parquet.footer`. Takes precedence over the
   *  manifest's own `footer`. */
  readonly footer?: FooterInput;
  /** The object's size and version, when the caller already knows them -- forwarded with a
   *  supplied footer as `parquet.fileByteLength` / `parquet.objectVersion.etag`. The size
   *  defaults to the manifest's `parquet_bytes`. */
  readonly fileByteLength?: number;
  readonly etag?: string;
  readonly fetchImpl?: FetchLike;
  /** Where `ParquetSource` decodes: `core.worker`, `parquet.workerUrl` (see `net.ts`). */
  readonly workers?: LoaderWorkerOptions;
}

/** What {@link LoadersFetcher.ready} resolves to. */
export interface LoadersReady {
  readonly depth: GeometryDepth;
  readonly bbox: Bbox | null;
  readonly byteLength: number;
  /** The ETag every read is checked against, or `null` when the host exposed none. */
  readonly etag: string | null;
  readonly rowGroupRows: readonly number[];
  /** `"manifest"` when the manifest's footer was used and the file's own was never read,
   *  `"footer"` otherwise (read from the file, or passed by the caller). */
  readonly source: "manifest" | "footer";
  /** Why the file's footer was read, or how the footer was supplied. `null` when the
   *  manifest's footer was used. */
  readonly footerReason: string | null;
  readonly metadata: null;
  /** The file's geometry column. */
  readonly geometryColumn: string;
  /** For each requested attribute column the file carries: a value of the kind this
   *  reader decodes it to (what `source.ts` types the announced schema from), or
   *  `undefined` when it has no scalar decoding. */
  readonly attributeSamples: ReadonlyMap<string, unknown>;
}

export interface LoadersFetcher extends COGeoParquetFetcher {
  readonly ready: Promise<LoadersReady>;
}

/**
 * A row-group fetcher for a co-geoparquet artifact, reading through loaders.gl's
 * `ParquetSource`. See the module docstring.
 */
export function createLoadersFetcher(options: LoadersFetcherOptions): LoadersFetcher {
  const {
    parquetUrl, manifest, manifestUrl = null, columns: attributeColumns = [],
    concurrency = DEFAULT_CONCURRENCY, cacheBytes = CACHE_BYTE_BUDGET,
    vertexErr: wantVertexErr = false, footer, fileByteLength, etag, fetchImpl, workers,
  } = options;

  const stats: FetchStats = createFetchStats(null);
  const cache = createDecodeCache({ cacheBytes });
  const gate = limiter(concurrency);
  /** Row-group reads in flight, shared by every plan that asks for the same row group. */
  const inflight = new Map<string, SharedRead>();
  /** Aborted by {@link LoadersFetcher.dispose}; linked into every read's signal. */
  const own = new AbortController();
  let footerBytes = 0;
  let spanCount = 0;
  /** Where the footer came from; settles when opening does. */
  let footerSource: "manifest" | "footer" = "footer";
  /** True while the source is opening: what crosses the wire then is the size probe and
   *  the footer. The footer reads are counted as {@link footerBytes}; the probe (a one-byte
   *  `bytes=0-0` read that learns the object's length and `ETag`) is not a footer read. */
  let opening = true;

  const base = trimOverlongRanges((fetchImpl ?? (globalThis.fetch as unknown as FetchLike)) as unknown as typeof fetch);
  const counted: typeof fetch = async (input, init) => {
    stats.requests += 1;
    const duringOpen = opening;
    const response = await base(input, init);
    // A HEAD's Content-Length is the object's, not bytes transferred.
    if ((init?.method ?? "GET").toUpperCase() !== "HEAD") {
      const length = Number(response.headers.get("content-length") ?? 0);
      if (Number.isFinite(length)) {
        stats.bytes += length;
        if (duringOpen && length > 1) footerBytes += length;
      }
    }
    return response;
  };

  const opened = (async () => {
    const choice = chooseFooter(manifest, attributeColumns, footer !== undefined);
    const footerBuffer = footer !== undefined
      ? await resolveFooter(footer, counted, own.signal)
      : choice.fromManifest ? decodeBase64(manifest.header.footer!) : undefined;
    if (footerBuffer !== undefined && typeof footer === "string") footerBytes += footerBuffer.byteLength;
    const parquet: Record<string, unknown> = {};
    if (footerBuffer !== undefined) {
      parquet["footer"] = footerBuffer;
      const length = fileByteLength ?? manifest.header.parquet_bytes;
      if (length !== undefined) parquet["fileByteLength"] = length;
      if (etag !== undefined) parquet["objectVersion"] = { etag };
    }
    const sourceOptions = parquetSourceOptions(counted, workers, parquet);
    const source = await createDataSource(
      parquetUrl, [ParquetLoader], sourceOptions as never) as unknown as ParquetSource;
    if (own.signal.aborted) {
      await source.close();
      throw abortError("loaders.gl reader: disposed before it finished opening");
    }
    let metadata: ParquetSourceMetadata;
    try {
      metadata = await source.getMetadata({ signal: own.signal });
    } catch (e) {
      await source.close();
      throw objectChanged(e, parquetUrl, etag ?? null);
    } finally {
      opening = false;
    }
    const schema = convertSchemaToArrow(metadata.schema);
    const geo = parseGeo(metadata.keyValueMetadata["geo"]);
    const geometryColumn = geo === null ? "geometry" : geoColumn(geo);
    const geometryField = schema.fields.find((f) => f.name === geometryColumn);
    const depth = depthForGeometryTypes(manifest.header.geometry_types)
      ?? (geo === null ? undefined : geoArrowType(geoEncoding(geo))?.depth)
      ?? (geometryField === undefined ? undefined : listDepth(geometryField.type));
    if (depth === undefined) {
      await source.close();
      throw new Error(
        `cannot determine the geometry nesting depth of ${parquetUrl}: its manifest declares no ` +
          "usable `geometry_types` and the file has no readable GeoParquet `geo` metadata");
    }
    const fileColumns = new Set(schema.fields.map((f) => f.name));
    const vertexErrColumn = wantVertexErr && readableVertexErr(manifest.header) && fileColumns.has(VERTEX_ERR_COLUMN)
      ? VERTEX_ERR_COLUMN : null;
    // Deduplicated, and never the geometry, `lod_level` (filled from the level: the layer
    // index IS the level) or `vertex_err` (a per-vertex column, not an attribute).
    const attributes = [...new Set(attributeColumns)].filter(
      (name) => name !== geometryColumn && name !== "lod_level" && name !== vertexErrColumn);
    const unknown = attributes.filter((name) => !fileColumns.has(name));
    const attributeSamples = new Map<string, unknown>();
    for (const name of attributes) {
      const field = schema.fields.find((f) => f.name === name);
      if (field !== undefined) attributeSamples.set(name, arrowAttributeSample(field.type));
    }
    const byRowOffset = new Map<number, { index: number; rowCount: number }>();
    for (const group of metadata.rowGroups) byRowOffset.set(group.rowOffset, { index: group.index, rowCount: group.rowCount });
    spanCount = metadata.rowGroups.length;
    footerSource = choice.fromManifest ? "manifest" : "footer";
    const pinned = metadata.objectVersion?.etag ?? null;
    stats.etag = pinned;
    stats.etagEnforcement = pinned === null ? "unpinned" : "response-etag";
    const ready: LoadersReady = {
      depth,
      bbox: bboxFrom(manifest.header.bbox) ?? geoBbox(geo, geometryColumn),
      byteLength: metadata.fileByteLength,
      etag: pinned,
      rowGroupRows: metadata.rowGroups.map((g) => g.rowCount),
      source: choice.fromManifest ? "manifest" : "footer",
      footerReason: choice.reason,
      metadata: null,
      geometryColumn,
      attributeSamples,
    };
    return {
      ready,
      source,
      schema,
      byRowOffset,
      readColumns: [geometryColumn, ...(vertexErrColumn === null ? [] : [vertexErrColumn]), ...attributes],
      vertexErrColumn,
      attributes,
      unknown,
    };
  })();
  opened.catch(() => { opening = false; /* reported to whoever awaits `ready` or reads */ });

  const fetchRowGroup: RowGroupFetcher = async ({ level, start, end, signal }) => {
    const open = await opened;
    if (open.unknown.length > 0) {
      throw new Error(
        `loaders.gl reader: column${open.unknown.length === 1 ? "" : "s"} ` +
          `${open.unknown.map((n) => JSON.stringify(n)).join(", ")} not in ${parquetUrl}`);
    }
    const key = `${level}:${start}:${end}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const group = open.byRowOffset.get(start);
    if (group === undefined || group.rowCount !== end - start) {
      throw new Error(
        `loaders.gl reader: the manifest's level ${level} rows [${start}, ${end}) match no row ` +
          `group of ${parquetUrl}; the manifest does not describe this file`);
    }
    // One read per row group however many plans ask for it. A camera move during a load
    // aborts the old plan and starts the new one a few microtasks later; without sharing,
    // every row group the two views have in common would be fetched again.
    let shared = inflight.get(key);
    if (shared === undefined) {
      const controller = new AbortController();
      const entry: SharedRead = {
        controller, waiters: 0, timer: undefined,
        promise: readOnce(open, group.index, key, level, start, end, controller.signal),
      };
      inflight.set(key, entry);
      entry.promise.then(
        () => { if (inflight.get(key) === entry) inflight.delete(key); },
        () => { if (inflight.get(key) === entry) inflight.delete(key); },
      );
      shared = entry;
    }
    return joinShared(key, shared, signal);
  };

  /** Wait on a shared read for one caller; the read is cancelled once no caller wants it. */
  function joinShared(key: string, entry: SharedRead, signal: AbortSignal | undefined): Promise<FeatureBatch> {
    if (entry.timer !== undefined) { clearTimeout(entry.timer); entry.timer = undefined; }
    entry.waiters += 1;
    const leave = (): void => {
      entry.waiters -= 1;
      if (entry.waiters > 0) return;
      // Not at once: the plan that supersedes this one asks for its row groups a few
      // microtasks after the abort, and joins the read if it is still there.
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        if (entry.waiters > 0) return;
        if (inflight.get(key) === entry) inflight.delete(key);
        entry.controller.abort();
      }, 0);
    };
    return new Promise<FeatureBatch>((resolve, reject) => {
      let done = false;
      const onAbort = (): void => {
        if (done) return;
        done = true;
        leave();
        reject(abortError());
      };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (batch) => {
          if (done) return;
          done = true;
          signal?.removeEventListener("abort", onAbort);
          entry.waiters -= 1;
          resolve(batch);
        },
        (e: unknown) => {
          if (done) return;
          done = true;
          signal?.removeEventListener("abort", onAbort);
          entry.waiters -= 1;
          reject(e);
        },
      );
    });
  }

  /** The one read of a row group, behind the concurrency gate. */
  async function readOnce(
    open: Awaited<typeof opened>, rowGroup: number, key: string,
    level: number, start: number, end: number, signal: AbortSignal,
  ): Promise<FeatureBatch> {
    const link = linkAbort(signal, own.signal);
    const group = { index: rowGroup };
    try {
      return await gate(async () => {
        // Checked at ISSUE time: a read no plan wants any more is never issued.
        if (link.signal.aborted) throw abortError();
        stats.inflight += 1;
        stats.peakInflight = Math.max(stats.peakInflight, stats.inflight);
        try {
          const parts: FeatureBatch[] = [];
          for await (const batch of open.source.read({
            rowGroups: [group.index], columns: open.readColumns, concurrency, signal: link.signal,
          })) {
            parts.push(recordBatchToFeatureBatch(batch as RecordBatch, open.ready.depth, {
              level,
              geometryColumn: open.ready.geometryColumn,
              vertexErrColumn: open.vertexErrColumn,
              attributes: open.attributes,
            }));
          }
          if (link.signal.aborted) throw abortError();
          const batch = parts.length === 1 ? parts[0]! : concatFeatureBatches(parts);
          if (batch.lodLevel.length !== end - start) {
            throw new Error(
              `loaders.gl reader: row group ${group.index} of ${parquetUrl} decoded to ` +
                `${batch.lodLevel.length} rows, expected ${end - start}`);
          }
          stats.completed += 1;
          cache.put(key, batch);
          return batch;
        } catch (e) {
          if (link.signal.aborted || isAbort(e)) {
            stats.aborted += 1;
            throw link.signal.aborted && !isAbort(e) ? abortError() : e;
          }
          stats.failed += 1;
          throw objectChanged(e, parquetUrl, open.ready.etag);
        } finally {
          stats.inflight -= 1;
        }
      });
    } finally {
      link.unlink();
    }
  }

  return {
    fetchRowGroup,
    ready: opened.then((o) => o.ready),
    schema: async () => arrowColumns((await opened).schema),
    stats: (): COGeoParquetFetchStats => ({
      ...stats,
      cachedRowGroups: cache.size,
      cacheBytes: cache.bytes,
      cacheEvicted: cache.evicted,
      // One read per row group, located from the footer.
      coalescedSpans: spanCount,
      source: footerSource,
      manifestUrl,
      footerBytes,
    }),
    dispose() {
      if (own.signal.aborted) return;
      own.abort();
      cache.clear();
      opened.then((o) => o.source.close(), () => undefined).catch(() => undefined);
    },
  };
}

/** A row-group read shared by the plans waiting on it. */
interface SharedRead {
  readonly promise: Promise<FeatureBatch>;
  readonly controller: AbortController;
  waiters: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** The supplied footer as an `ArrayBuffer`: copied from a view, or fetched from a URL. */
async function resolveFooter(footer: FooterInput, fetchImpl: typeof fetch, signal: AbortSignal): Promise<ArrayBuffer> {
  if (footer instanceof ArrayBuffer) return footer;
  if (typeof footer !== "string") {
    return footer.buffer.slice(footer.byteOffset, footer.byteOffset + footer.byteLength) as ArrayBuffer;
  }
  const response = await fetchImpl(footer, { signal });
  if (!response.ok) throw new Error(`could not fetch the Parquet footer from ${footer} (HTTP ${response.status})`);
  return response.arrayBuffer();
}

/** Which footer opening uses, and the `footerReason` that says so. */
interface FooterChoice {
  /** The manifest's own trimmed footer. */
  readonly fromManifest: boolean;
  readonly reason: string | null;
}

/**
 * Whether the manifest's trimmed footer can serve this reader: it must be there, with the
 * file's size, and describe every requested attribute column -- it carries only the
 * geometry, `vertex_err` and the manifest's addressed attributes (docs/FORMAT.md,
 * "Supplied footer"). A caller-supplied footer always wins.
 */
export function chooseFooter(manifest: Manifest, columns: readonly string[], callerFooter: boolean): FooterChoice {
  if (callerFooter) {
    return { fromManifest: false, reason: "a caller-supplied footer (`footer`); the file's own was not read" };
  }
  const { footer, parquet_bytes: bytes, attributes = [] } = manifest.header;
  if (footer === undefined || bytes === undefined) {
    return {
      fromManifest: false,
      reason: `the manifest carries no ${footer === undefined ? "`footer`" : "`parquet_bytes`"}, so the ` +
        "file's own footer was read; `co-geoparquet embed-footer <file.parquet>` adds it",
    };
  }
  const covered = new Set(attributes.map((a) => a.name));
  const missing = [...new Set(columns)].filter(
    (name) => name !== "geometry" && name !== "lod_level" && name !== VERTEX_ERR_COLUMN && !covered.has(name));
  if (missing.length > 0) {
    return {
      fromManifest: false,
      reason: `column${missing.length === 1 ? "" : "s"} ${missing.map((n) => JSON.stringify(n)).join(", ")} ` +
        "not in the manifest's footer, so the file's own footer was read",
    };
  }
  return { fromManifest: true, reason: null };
}

/** Standard base64 to bytes (`atob`: every browser and Node 16+). */
function decodeBase64(text: string): ArrayBuffer {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** List levels above the innermost coordinate struct -- the GeoArrow nesting depth. */
function listDepth(type: DataType): GeometryDepth | undefined {
  let depth = 0;
  let at: DataType = type;
  while (DataType.isList(at)) {
    depth += 1;
    // Non-null: a list type has exactly one child.
    at = at.children[0]!.type;
  }
  return depth <= 3 && DataType.isStruct(at) ? (depth as GeometryDepth) : undefined;
}

export interface RecordBatchToFeatureBatchOptions {
  /** The LOD level of the row group: every row of it is at this level. */
  readonly level: number;
  readonly geometryColumn: string;
  readonly vertexErrColumn: string | null;
  readonly attributes: readonly string[];
}

/**
 * One `ParquetSource` Arrow batch as a {@link FeatureBatch}: x/y and outermost-first
 * offsets, zero-based within the batch; `lodLevel` filled with `level`; `vertexErr`
 * flattened and checked against each row's vertex count; attributes as plain arrays of
 * numbers, bigints, strings, booleans and `Date`s.
 *
 * Indexes Arrow `Data` logically (arrow-js slices value and offset buffers with the data),
 * so a sliced batch converts the same as a fresh one.
 */
export function recordBatchToFeatureBatch(
  batch: RecordBatch,
  depth: GeometryDepth,
  { level, geometryColumn, vertexErrColumn, attributes }: RecordBatchToFeatureBatchOptions,
): FeatureBatch {
  const rows = batch.numRows;
  const geometryAt = batch.schema.fields.findIndex((f) => f.name === geometryColumn);
  if (geometryAt < 0) {
    throw new Error(`loaders.gl reader: a batch carries no ${JSON.stringify(geometryColumn)} column`);
  }
  // Non-null: a struct's children line up with its schema's fields.
  let node: Data = batch.data.children[geometryAt]!;
  let lo = 0;
  let hi = rows;
  // Each row's position at the current level, composed downwards to vertex indices.
  const rowAt = new Int32Array(rows + 1);
  for (let r = 0; r <= rows; r++) rowAt[r] = r;
  const offsets: Int32Array[] = [];
  for (let at = 0; at < depth; at++) {
    if (!DataType.isList(node.type)) {
      throw new Error(
        `loaders.gl reader: geometry column ${JSON.stringify(geometryColumn)} nests ${at} list ` +
          `level(s), expected ${depth}`);
    }
    const vo = node.valueOffsets as Int32Array;
    const first = vo[lo]!;
    const out = new Int32Array(hi - lo + 1);
    for (let i = 0; i <= hi - lo; i++) out[i] = vo[lo + i]! - first;
    offsets.push(out);
    for (let r = 0; r <= rows; r++) rowAt[r] = vo[rowAt[r]!]!;
    hi = vo[hi]!;
    lo = first;
    // Non-null: a list has exactly one child.
    node = node.children[0]!;
  }
  if (!DataType.isStruct(node.type)) {
    throw new Error(`loaders.gl reader: geometry column ${JSON.stringify(geometryColumn)} has no struct<x, y> coordinates`);
  }
  const coordFields = (node.type as Struct).children;
  const xData = node.children[coordFields.findIndex((f) => f.name === "x")];
  const yData = node.children[coordFields.findIndex((f) => f.name === "y")];
  if (xData === undefined || yData === undefined) {
    throw new Error(`loaders.gl reader: geometry column ${JSON.stringify(geometryColumn)} has no x/y coordinates`);
  }
  // Copied, so a cached row group does not retain the decoder's buffers.
  const x = Float64Array.from((xData.values as Float64Array).subarray(lo, hi));
  const y = Float64Array.from((yData.values as Float64Array).subarray(lo, hi));

  let vertexErr: Uint8Array | undefined;
  if (vertexErrColumn !== null) {
    const at = batch.schema.fields.findIndex((f) => f.name === vertexErrColumn);
    const data = at < 0 ? undefined : batch.data.children[at];
    if (data === undefined || !DataType.isList(data.type)) {
      throw new Error(`loaders.gl reader: the batch carries no list ${JSON.stringify(vertexErrColumn)} column`);
    }
    const vo = data.valueOffsets as Int32Array;
    for (let r = 0; r < rows; r++) {
      const values = vo[r + 1]! - vo[r]!;
      const vertices = rowAt[r + 1]! - rowAt[r]!;
      if (values !== vertices) {
        throw new Error(
          `loaders.gl reader: row ${r} has ${values} vertex_err values for ${vertices} vertices. ` +
            "The column is aligned by POSITION, so a mismatch would put every later row's errors " +
            "on the wrong vertices -- this artifact's vertex_err column does not describe its geometry.");
      }
    }
    // Non-null: a list has exactly one child.
    const child = data.children[0]!;
    vertexErr = Uint8Array.from((child.values as Uint8Array).subarray(vo[0]!, vo[rows]!));
  }

  let attributeMap: Map<string, AttributeColumn> | undefined;
  if (attributes.length > 0) {
    attributeMap = new Map();
    for (const name of attributes) {
      const vector = batch.getChild(name);
      if (vector === null) throw new Error(`loaders.gl reader: the batch carries no ${JSON.stringify(name)} column`);
      attributeMap.set(name, attributeValues(vector));
    }
  }

  return {
    lodLevel: new Uint8Array(rows).fill(level),
    x,
    y,
    offsets,
    ...(attributeMap === undefined ? {} : { attributes: attributeMap }),
    ...(vertexErr === undefined ? {} : { vertexErr }),
  };
}

const UTF8 = new TextDecoder();

/** An attribute column as plain values: numbers, bigints (64-bit integers),
 *  strings (UTF-8 and plain binary alike), booleans, `Date`s (dates and timestamps), or
 *  `null`. Anything else is passed through as Arrow gives it, for `geoarrow.ts` to
 *  accept or refuse. */
function attributeValues(vector: Vector): unknown[] {
  const type = vector.type as DataType;
  const valueType: DataType = DataType.isDictionary(type) ? type.dictionary : type;
  const asDate = DataType.isDate(valueType) || DataType.isTimestamp(valueType);
  const asText = DataType.isBinary(valueType) || DataType.isLargeBinary(valueType);
  const out = new Array<unknown>(vector.length);
  for (let i = 0; i < vector.length; i++) {
    const value: unknown = vector.get(i);
    if (value === null || value === undefined) out[i] = null;
    else if (asDate) out[i] = value instanceof Date ? value : new Date(Number(value));
    else if (asText) out[i] = UTF8.decode(value as Uint8Array);
    else out[i] = value;
  }
  return out;
}

/** A value of the kind {@link attributeValues} produces for an Arrow `type`, or `undefined`
 *  when it has no scalar decoding (a list, struct, map, decimal ...). */
export function arrowAttributeSample(type: DataType): unknown {
  const t: DataType = DataType.isDictionary(type) ? type.dictionary : type;
  if (DataType.isNull(t)) return null;
  if (DataType.isInt(t)) return t.bitWidth === 64 ? 0n : 0;
  if (DataType.isFloat(t)) return 0;
  if (DataType.isBool(t)) return false;
  if (DataType.isUtf8(t) || DataType.isLargeUtf8(t) || DataType.isBinary(t) || DataType.isLargeBinary(t)) return "";
  if (DataType.isDate(t) || DataType.isTimestamp(t)) return new Date(0);
  return undefined;
}

/** One signal that aborts when either input does, plus `unlink` to drop its listeners. */
function linkAbort(plan: AbortSignal | undefined, lifetime: AbortSignal): { signal: AbortSignal; unlink: () => void } {
  if (plan === undefined) return { signal: lifetime, unlink: () => {} };
  const linked = new AbortController();
  if (plan.aborted || lifetime.aborted) {
    linked.abort();
    return { signal: linked.signal, unlink: () => {} };
  }
  const abort = (): void => { linked.abort(); };
  plan.addEventListener("abort", abort, { once: true });
  lifetime.addEventListener("abort", abort, { once: true });
  return {
    signal: linked.signal,
    unlink: () => {
      plan.removeEventListener("abort", abort);
      lifetime.removeEventListener("abort", abort);
    },
  };
}

