/**
 * EXPERIMENTAL: the manifest path's row-group reader, backed by loaders.gl's `ParquetSource`
 * instead of hyparquet -- `COGeoParquetSource`'s `cogeoparquet.reader: "loaders.gl"`.
 *
 * It implements the same contract `hyparquet.ts`'s fetcher does ({@link COGeoParquetFetcher}:
 * `ready`, `fetchRowGroup`, `schema()`, `stats()`, `dispose()`), so the manifest still plans
 * the view (`query.ts`'s `planView`) and `view-plan.ts`'s `streamViewPlan` still drives the
 * reads, builds the Arrow batches and keeps each row group's unsimplified `part` for
 * re-thinning. Only the bytes-to-columns step changes: one
 * `ParquetSource.read({rowGroups: [g], columns, concurrency, signal})` per row group, whose
 * Arrow `RecordBatch` is flattened into the {@link FeatureBatch} shape (x/y, offsets,
 * `lodLevel`, `vertexErr`, attributes) hyparquet's `rowsToFeatureBatch` produces.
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
 * `ParquetSource` locates row groups from the Parquet footer, so unlike hyparquet's
 * footer-free manifest path this one reads it -- `stats().source` is `"footer"` and
 * `footerBytes` counts what opening read. A caller that has the serialized `FileMetaData`
 * already can pass it as `footer` (bytes, or a URL fetched through the same `fetch`); it is
 * forwarded as `parquet.footer` (with `fileByteLength`/`objectVersion.etag` only when the
 * caller supplied them too). With all three, opening sends no request for the Parquet object;
 * with the footer alone, `ParquetSource` makes one one-byte probe for the size and ETag.
 * The option needs a `@loaders.gl/tables` with visgl/loaders.gl#4725 (after 5.0.4); an older
 * one ignores it and reads the footer anyway, and `footerBytes` then shows that rather than
 * claiming 0.
 *
 * ## `@loaders.gl/tables` is an OPTIONAL peer dependency
 *
 * Reached only through a dynamic `import("./loaders-reader.js")` in `source.ts`, when a
 * source is created with `reader: "loaders.gl"`.
 */
import { DataType } from "apache-arrow";
import type { Data, RecordBatch, Struct, Vector } from "apache-arrow";
import { createDataSource } from "@loaders.gl/core";
import { convertSchemaToArrow } from "@loaders.gl/core/schema-utils";
import { ParquetLoader } from "@loaders.gl/tables/parquet";
import type { ParquetSource, ParquetSourceMetadata } from "@loaders.gl/tables/parquet";

import { DEFAULT_CONCURRENCY, abortError, createFetchStats, isAbort, limiter } from "./buffer.js";
import type { FetchLike, FetchStats } from "./buffer.js";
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

/** The `vertex_err` column's name (`hyparquet.ts`'s `VERTEX_ERR_COLUMN`, restated so this
 *  module does not load hyparquet). */
const VERTEX_ERR_COLUMN = "vertex_err";

/** Serialized Parquet `FileMetaData` thrift bytes, or a URL to fetch them from. */
export type FooterInput = ArrayBuffer | Uint8Array | string;

export interface LoadersFetcherOptions {
  readonly parquetUrl: string;
  /** The artifact's decoded manifest: the depth, bbox and `vertex_err` declaration come from
   *  its header, and its row ranges are what `fetchRowGroup` is asked for. */
  readonly manifest: Manifest;
  readonly manifestUrl?: string;
  /** Attribute columns to carry, as `HyparquetFetcherOptions.columns`. */
  readonly columns?: readonly string[];
  /** Row-group reads in flight at once, and the `concurrency` every `ParquetSource.read`
   *  is given (its own default of 1 is several times slower). Default 8. */
  readonly concurrency?: number;
  /** Decode-cache budget in bytes; default 192 MiB, as on the hyparquet reader. */
  readonly cacheBytes?: number;
  /** Also read `vertex_err` where the manifest declares a readable one. */
  readonly vertexErr?: boolean;
  /** Serialized `FileMetaData` (possibly trimmed to the columns read), or a URL to fetch it
   *  from, forwarded to `ParquetSource` as `parquet.footer`. */
  readonly footer?: FooterInput;
  /** The object's size and version, when the caller already knows them -- forwarded with
   *  `footer` as `parquet.fileByteLength` / `parquet.objectVersion.etag`. */
  readonly fileByteLength?: number;
  readonly etag?: string;
  readonly fetchImpl?: FetchLike;
}

/** What {@link LoadersFetcher.ready} resolves to. */
export interface LoadersReady {
  readonly depth: GeometryDepth;
  readonly bbox: Bbox | null;
  readonly byteLength: number;
  /** Always `null`: `ParquetSource` sends no `If-Match`, so reads are UNPINNED. */
  readonly etag: null;
  readonly rowGroupRows: readonly number[];
  /** Always `"footer"`: row groups are located from a Parquet footer (read by
   *  `ParquetSource`, or supplied as `footer`), never from the manifest's byte ranges. */
  readonly source: "footer";
  readonly footerReason: string;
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
    vertexErr: wantVertexErr = false, footer, fileByteLength, etag, fetchImpl,
  } = options;

  const stats: FetchStats = createFetchStats(null);
  const cache = createDecodeCache({ cacheBytes });
  const gate = limiter(concurrency);
  /** Aborted by {@link LoadersFetcher.dispose}; linked into every read's signal. */
  const own = new AbortController();
  let footerBytes = 0;
  let spanCount = 0;
  /** True while the source is opening: what crosses the wire then is the probe and the
   *  footer, and is counted as {@link footerBytes}. */
  let opening = true;

  const base = (fetchImpl ?? (globalThis.fetch as unknown as FetchLike)) as unknown as typeof fetch;
  const counted: typeof fetch = async (input, init) => {
    stats.requests += 1;
    const duringOpen = opening;
    const response = await base(input, init);
    // A HEAD's Content-Length is the object's, not bytes transferred.
    if ((init?.method ?? "GET").toUpperCase() !== "HEAD") {
      const length = Number(response.headers.get("content-length") ?? 0);
      if (Number.isFinite(length)) {
        stats.bytes += length;
        if (duringOpen) footerBytes += length;
      }
    }
    return response;
  };

  const opened = (async () => {
    const footerBuffer = footer === undefined ? undefined : await resolveFooter(footer, counted, own.signal);
    if (footerBuffer !== undefined && typeof footer === "string") footerBytes += footerBuffer.byteLength;
    const parquet: Record<string, unknown> = {};
    if (footerBuffer !== undefined) {
      parquet["footer"] = footerBuffer;
      if (fileByteLength !== undefined) parquet["fileByteLength"] = fileByteLength;
      if (etag !== undefined) parquet["objectVersion"] = { etag };
    }
    const sourceOptions = {
      core: { fetch: counted },
      ...(footerBuffer === undefined ? {} : { parquet }),
    };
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
      throw e;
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
    // Deduplicated, and never the geometry, `lod_level` (filled from the level, as on the
    // hyparquet reader) or `vertex_err` (a per-vertex column, not an attribute).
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
    const ready: LoadersReady = {
      depth,
      bbox: bboxFrom(manifest.header.bbox) ?? geoBbox(geo, geometryColumn),
      byteLength: metadata.fileByteLength,
      etag: null,
      rowGroupRows: metadata.rowGroups.map((g) => g.rowCount),
      source: "footer",
      footerReason: footerBuffer === undefined
        ? "read through loaders.gl's ParquetSource (`reader: \"loaders.gl\"`), which locates row " +
          "groups from the Parquet footer and reads it itself; pass `footer` to supply it"
        : "read through loaders.gl's ParquetSource with a caller-supplied footer (`footer`); " +
          "`footerBytes` counts what opening still read, which is 0 only where the installed " +
          "@loaders.gl/tables honours `parquet.footer`",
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
    const link = linkAbort(signal, own.signal);
    try {
      return await gate(async () => {
        // Checked at ISSUE time: a read whose plan was superseded while queued is never issued.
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
          throw e;
        } finally {
          stats.inflight -= 1;
        }
      });
    } finally {
      link.unlink();
    }
  };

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
      source: "footer",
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
 * One `ParquetSource` Arrow batch as the {@link FeatureBatch} hyparquet's
 * `rowsToFeatureBatch` would have produced for the same rows: x/y and outermost-first
 * offsets, zero-based within the batch; `lodLevel` filled with `level`; `vertexErr`
 * flattened and checked against each row's vertex count; attributes as plain arrays of the
 * value kinds hyparquet decodes to.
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

/** An attribute column as hyparquet would decode it: numbers, bigints (64-bit integers),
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

