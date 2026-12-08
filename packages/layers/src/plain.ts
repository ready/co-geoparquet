/**
 * Reading a PLAIN GeoParquet file -- one nobody built a co-geoparquet artifact for -- through
 * loaders.gl's own `ParquetSource`, on the ordinary GeoArrow route.
 *
 * This is `COGeoParquetSource`'s `missingManifest: "plain"` path, and it is deliberately not
 * the manifest path with the manifest taken away. A co-geoparquet artifact is read by
 * planning row groups from its manifest and reading only those (`loaders-reader.ts`, which
 * can take the footer from the manifest instead of the file); none of that applies here, because with no manifest there is nothing to plan FROM. What is
 * left is what every other deck.gl / loaders.gl app already does:
 *
 *     @loaders.gl/tables ParquetSource -> Arrow record batches -> deck.gl layers
 *
 * so that is what this module is: a thin adapter from `ParquetSource` to the
 * {@link PlainSource} contract `source.ts` drives, not a Parquet reader of its own.
 *
 * ## What this path has, and what it does not
 *
 * It reads the file WHOLE -- every row group, every row, at one level (0) -- because that
 * is what a file with no LOD ladder and no Hilbert index means. There is no viewport
 * planning, so `budget`/`maxRanges` do nothing and `onPlan` never fires; the caller is
 * told, once the file's metadata is read and before any row group is fetched
 * (`source.ts`'s `console.warn(plainModeNotice(...))`).
 *
 * What it DOES keep is progressive rendering: one {@link DrawableRowGroup} per row group,
 * in ARRIVAL order (one `ParquetSource.read({rowGroups: [n]})` each, behind this package's
 * own concurrency gate), so the layer draws the first row group while the rest are still
 * downloading.
 *
 * Two things a manifest-backed read has are structurally absent here:
 *
 *   - **`vertex_err` and `simplify`.** The `vertex_err` column's meaning comes from the
 *     manifest header (`vertex_err: {encoding: "log2x8"}`). A file with no manifest declares
 *     no quantisation, so plain mode never thresholds it: `part` is `null`,
 *     `verticesDrawn === verticesDecoded`, and the layer pins its threshold at 0.
 *   - **`columns`.** The table IS the file, so every column comes along and the `columns`
 *     option is ignored. {@link PlainSource.schema} answers from the footer `ParquetSource`
 *     already read, with no further request.
 *
 * Object identity is NOT among them: `ParquetSource`'s `HttpFile` checks every range response
 * against the length and `ETag` the file was opened at, exactly as on the manifest path. A
 * change surfaces as `ObjectChangedError`, and `ready.etag` / `stats().etag` report the
 * `ETag` it holds (`null` when the host exposed none).
 *
 * ## Requests
 *
 * Every request goes through `fetchImpl` (when given -- auth headers, a proxy), because
 * `ParquetSource` issues its reads through the `core.fetch` it is created with. This module
 * wraps that fetch to count requests and response bytes for `stats()`.
 *
 * ## `@loaders.gl/tables` is an OPTIONAL peer dependency
 *
 * The import below is static, but this whole MODULE is reached only through a dynamic
 * `import("./plain.js")` in `source.ts`, on the plain path alone. A consumer who never opens
 * a manifest-less file never loads it, and need not install `@loaders.gl/tables`.
 */
import { DataType, Field, RecordBatch, Schema, Struct, makeData } from "apache-arrow";
import type { Data } from "apache-arrow";
import { createDataSource } from "@loaders.gl/core";
import { convertSchemaToArrow } from "@loaders.gl/core/schema-utils";
import { ParquetLoader } from "@loaders.gl/tables/parquet";
import type { ParquetSource, ParquetSourceMetadata } from "@loaders.gl/tables/parquet";

import { DEFAULT_CONCURRENCY, limiter, parquetSourceOptions, trimOverlongRanges } from "./net.js";
import type { FetchLike, FetchStats, LoaderWorkerOptions } from "./net.js";
import { createFetchStats, objectChanged } from "./net.js";
import { UnsupportedGeoParquetError, assertGeoArrowLayout } from "./layer-support.js";
import type { COGeoParquetColumn, COGeoParquetFetchStats, ReaderHandle } from "./layer-support.js";
import type { GeometryDepth, GeometryFamily } from "./geoarrow.js";
import { geoArrowType } from "./geometry-types.js";
import type { Bbox } from "./query.js";
import type { GeoMetadata } from "./geo.js";
import { geoBbox, geoColumn, geoEncoding, parseGeo } from "./geo.js";
import { arrivals } from "./arrivals.js";
import type { DrawableRowGroup } from "./view-plan.js";

/** What the file's `geo` metadata says about its geometry column. */
export interface PlainGeometry {
  /** The column's own name -- `"geometry"` by GeoParquet convention, but a plain file may
   *  call it anything, and the name is what locates it in the table. */
  readonly column: string;
  readonly depth: GeometryDepth;
  /** The `geo` encoding string, verbatim and lower-cased. */
  readonly encoding: string;
  readonly extensionName: string;
  readonly family: GeometryFamily;
}

/**
 * Which column carries a plain GeoParquet's geometry and how it is encoded -- or an
 * {@link UnsupportedGeoParquetError} saying why the file cannot be drawn.
 *
 * The file's own `geo` metadata is the only thing that can answer: there is no manifest to
 * consult and nobody configured anything about this file, so unlike the manifest path there
 * is nothing to fall back TO. Hence a throw rather than an `undefined`, with the two cases
 * separated because they need different fixes:
 *
 *   - no readable `geo` metadata at all: the file may not be GeoParquet in any sense;
 *   - a `geo` encoding that is not one of the six GeoArrow ones -- in practice `wkb`, which
 *     is GeoParquet's own DEFAULT and therefore what most files in the wild carry.
 *     These layers have no WKB decoder (see
 *     `layer-support.ts`'s `assertRenderableEncoding` for the same finding on the manifest
 *     side), so this is a hard no rather than a slow path.
 *
 * Called before a single row group is fetched, which is the point: finding out that a 2 GB
 * file cannot be drawn after downloading it would be the worst possible order.
 */
export function plainGeometry(geo: GeoMetadata | null, parquetUrl: string): PlainGeometry {
  if (geo === null || typeof geo !== "object") throw new UnsupportedGeoParquetError(parquetUrl, null);
  const column = geoColumn(geo);
  const encoding = geoEncoding(geo);
  const found = geoArrowType(encoding);
  if (found === undefined) throw new UnsupportedGeoParquetError(parquetUrl, encoding ?? null);
  const { depth, extensionName, family } = found;
  // Non-null: `geoArrowType` returned a row, so `encoding` named one.
  return { column, encoding: encoding!.toLowerCase(), depth, extensionName, family };
}

/** What {@link PlainSource.ready} resolves to -- the {@link ReaderHandle} contract
 *  plus the two things only this path knows: which column the file calls its geometry, and
 *  which GeoArrow encoding it is in. */
export interface PlainReady {
  readonly depth: GeometryDepth;
  readonly bbox: Bbox | null;
  readonly byteLength: number;
  /** The `ETag` reads are checked against, or `null` when the host exposed none (see the
   *  module docstring). */
  readonly etag: string | null;
  readonly rowGroupRows: readonly number[];
  readonly source: "plain";
  readonly footerReason: string;
  /** loaders.gl's metadata stays inside the loaders.gl source; `null` keeps the
   *  {@link ReaderHandle} shape without exposing a third-party type. */
  readonly metadata: null;
  readonly geometryColumn: string;
  readonly encoding: string;
}

/** A manifest-less GeoParquet, open and ready to stream. Satisfies
 *  {@link ReaderHandle} -- so `COGeoParquetSource` drives it through that contract and
 *  a HUD reads `ready`/`schema()`/`stats()` off it exactly as on the manifest path -- plus
 *  {@link stream}, which replaces `view-plan.ts`'s `streamViewPlan` on this path. */
export interface PlainSource extends ReaderHandle {
  readonly ready: Promise<PlainReady>;
  /**
   * Every row group of the file, as one drawable Arrow batch each, in ARRIVAL order.
   *
   * The same contract `streamViewPlan` has, so the layer's consumer loop is unchanged:
   * `level` is always 0, `group` is the row-group index, and the reads are dispatched up
   * front (gated by `concurrency`) rather than per pull, so a consumer that spends a frame
   * drawing between items never gates the network.
   *
   * `signal` cancels: no further read is issued, reads in flight are aborted, and the
   * generator ENDS rather than throwing -- a superseded
   * view is expected, and the layer discards a stale generation's results anyway.
   */
  stream(signal?: AbortSignal): AsyncGenerator<DrawableRowGroup, void, void>;
  /** The Arrow schema {@link stream}'s batches carry -- the file's own, from the footer
   *  `ParquetSource` already read, with the geometry field tagged as {@link tagGeometry} tags
   *  it. Costs no request. */
  arrowSchema(): Promise<Schema>;
}

export interface PlainSourceOptions {
  /** The Parquet file. Must serve HTTP Range requests; cross-origin it must also allow the
   *  `Range` header and expose `Content-Range` via CORS . */
  readonly parquetUrl: string;
  /** Row-group reads in flight at once; defaults to `net.ts`'s
   *  {@link DEFAULT_CONCURRENCY}. Each is one range request. */
  readonly concurrency?: number;
  /** Every request goes through it (`ParquetSource`'s `core.fetch`): inject it for auth
   *  headers or a proxy. Defaults to the global `fetch`. */
  readonly fetchImpl?: FetchLike;
  /** Where `ParquetSource` decodes: `core.worker`, `parquet.workerUrl` (see `net.ts`). */
  readonly workers?: LoaderWorkerOptions;
}

/** Number of COORDINATES a geometry column holds, by descending its list levels to the
 *  innermost `struct<x, y>`. What a HUD's "vertices drawn" figure counts, and on this path
 *  also its "decoded" figure, since nothing is thinned. */
function coordCount(data: Data): number {
  let at: Data = data;
  while (DataType.isList(at.type)) {
    // Non-null: a list Data always has exactly one child.
    at = at.children[0]!;
  }
  return at.length;
}

/**
 * The same batch with `ARROW:extension:name` on its geometry field.
 *
 * `native-geometry.ts` and `familyForRecordBatch` find the geometry column by exactly that
 * tag; untagged, no sublayer could draw it. loaders.gl 5.0.3+ already tags the column from the file's `geo`
 * metadata, so this is usually a no-op rewrite -- kept so the tag always matches what
 * {@link plainGeometry} decided, and so a reader that hands back an untagged column (as
 * parquet-wasm 0.6, the previous reader, did) still draws.
 *
 * Fields are rebuilt, the column data is not: this is O(columns) and copies no values.
 *
 * The tag is then CHECKED against the column's physical Arrow type
 * (`layer-support.ts`'s {@link assertGeoArrowLayout}), because on this path the two come
 * from independent places: the shape from the file's Parquet schema, the name from its
 * `geo` metadata, and a file whose producer disagreed with itself would otherwise be
 * stamped consistent here and fail deep inside a deck.gl layer instead.
 *
 * Exported for its own test: the refusal is worth pinning down without a fixture or an
 * HTTP listener, which everything else on this path needs.
 */
export function tagGeometry(batch: RecordBatch, column: string, extensionName: string): RecordBatch {
  const fields = tagFields(batch.schema, column, extensionName);
  const data = makeData({
    type: new Struct(fields),
    length: batch.numRows,
    children: batch.data.children,
  });
  const tagged = new RecordBatch(new Schema(fields, batch.schema.metadata), data);
  assertGeoArrowLayout(tagged);
  return tagged;
}

/** `schema`'s fields with `ARROW:extension:name` written on the geometry column's. */
function tagFields(schema: Schema, column: string, extensionName: string): Field[] {
  return schema.fields.map((field) => field.name !== column
    ? field
    : Field.new({
      name: field.name,
      type: field.type,
      nullable: field.nullable,
      metadata: new Map([...field.metadata, ["ARROW:extension:name", extensionName]]),
    }));
}

/** One top-level column of the table, for a column picker. `type` is the ARROW type here
 *  (the Parquet physical type is not surfaced here), and `nested` is
 *  what `geoarrow.ts`'s `buildRecordBatch` would refuse to carry as an attribute -- a
 *  GeoArrow geometry, a struct, a list, a map. Shared with `loaders-reader.ts`. */
export function arrowColumns(schema: Schema): COGeoParquetColumn[] {
  return schema.fields.map((field) => {
    const nested = DataType.isList(field.type) || DataType.isFixedSizeList(field.type) ||
      DataType.isStruct(field.type) || DataType.isMap(field.type) ||
      DataType.isUnion(field.type);
    return { name: field.name, type: String(field.type), nested };
  });
}

/** `true` for the error a read throws when its signal aborts it, or when the source is
 *  closed under it -- an expected end, not a failure. */
function isAbort(e: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (e instanceof Error && e.name === "AbortError");
}

/**
 * Open a manifest-less GeoParquet file for reading.
 *
 * Returns immediately; `ready` resolves once loaders.gl has read the file's footer and its
 * `geo` metadata has been checked -- and REJECTS, before any row group is fetched, if the
 * geometry is something these layers cannot draw.
 *
 * `COGeoParquetSource` (`missingManifest: "plain"`) is the intended caller; the whole-file
 * notice (`layer-support.ts`'s `plainModeNotice`) is printed by `source.ts` once this
 * `ready` resolves.
 *
 * @deprecated Use `createCOGeoParquetSource` / `COGeoParquetSourceLoader` from the main entry
 * point, which route a manifest-less file through this module when `missingManifest` is
 * `"plain"`. This subpath stays for one more release.
 */
export function openPlainParquet(options: PlainSourceOptions): PlainSource {
  const { parquetUrl, concurrency = DEFAULT_CONCURRENCY, fetchImpl, workers } = options;

  const stats: FetchStats = createFetchStats(null);
  const gate = limiter(concurrency);
  let disposed = false;
  let spanCount = 0;
  /** Aborted by {@link dispose}, so reads still in flight stop rather than run on. */
  const closing = new AbortController();

  // Every request ParquetSource makes, counted on its way through.
  const base = trimOverlongRanges((fetchImpl ?? (globalThis.fetch as unknown as FetchLike)) as unknown as typeof fetch);
  const counted: typeof fetch = async (input, init) => {
    stats.requests += 1;
    const response = await base(input, init);
    const length = Number(response.headers.get("content-length") ?? 0);
    if (Number.isFinite(length)) stats.bytes += length;
    return response;
  };

  const opened = (async (): Promise<{
    ready: PlainReady;
    source: ParquetSource;
    geometry: PlainGeometry;
    schema: Schema;
  }> => {
    const source = await createDataSource(
      parquetUrl, [ParquetLoader], parquetSourceOptions(counted, workers) as never) as unknown as ParquetSource;
    if (disposed) {
      await source.close();
      throw new Error("plain: the source was disposed before it finished opening");
    }
    let metadata: ParquetSourceMetadata;
    try {
      metadata = await source.getMetadata();
    } catch (e) {
      await source.close();
      throw objectChanged(e, parquetUrl, null);
    }
    const etag = metadata.objectVersion?.etag ?? null;
    stats.etag = etag;
    stats.etagEnforcement = etag === null ? "unpinned" : "response-etag";
    // Absent, or present and unparseable, both parse to `null`: "this file does not say",
    // which `plainGeometry` turns into the no-`geo` refusal.
    const geo = parseGeo(metadata.keyValueMetadata["geo"]);
    let geometry: PlainGeometry;
    try {
      // Before any row group is fetched -- a WKB or non-geo file cannot be drawn at all.
      geometry = plainGeometry(geo, parquetUrl);
    } catch (e) {
      await source.close();
      throw e;
    }
    const rowGroupRows = metadata.rowGroups.map((group) => group.rowCount);
    spanCount = rowGroupRows.length;
    const schema = convertSchemaToArrow(metadata.schema);
    return {
      ready: {
        depth: geometry.depth,
        bbox: geoBbox(geo, geometry.column),
        byteLength: metadata.fileByteLength,
        etag,
        rowGroupRows,
        source: "plain",
        footerReason:
          "this file has no companion manifest, so it is being read as ordinary GeoParquet " +
          "through loaders.gl's ParquetSource: the file's own footer is the only source of " +
          "row-group offsets, and every row group is read",
        metadata: null,
        geometryColumn: geometry.column,
        encoding: geometry.encoding,
      },
      source,
      geometry,
      schema,
    };
  })();
  // A `ready` nobody awaits (a layer torn down before its first load) must not become an
  // unhandled rejection; every real consumer still sees the failure through its own await.
  opened.catch(() => { /* reported to whoever awaits `ready`, `schema()` or `stream()` */ });

  /** One row group, read and tagged. Not memoized: plain mode reads the file once and the
   *  layer keeps every batch it drew, so a cache would hold a second copy of the file. */
  const readGroup = async (
    group: number,
    open: Awaited<typeof opened>,
    signal: AbortSignal,
  ): Promise<DrawableRowGroup | null> => {
    stats.inflight += 1;
    stats.peakInflight = Math.max(stats.peakInflight, stats.inflight);
    try {
      const batches: RecordBatch[] = [];
      // `concurrency` always: ParquetSource's own default of 1 sizes its decode-worker pool
      // at one, which serialises the row groups this module reads in parallel.
      for await (const batch of open.source.read({ rowGroups: [group], concurrency, signal })) {
        batches.push(batch as RecordBatch);
      }
      if (signal.aborted || disposed) {
        stats.aborted += 1;
        return null;
      }
      // One batch per row group is ParquetSource's default; more would mean a row group
      // split mid-way, which a sublayer's single `data` batch cannot carry.
      const first = batches[0];
      if (first === undefined || batches.length !== 1) {
        throw new Error(
          `plain: expected one record batch for row group ${group} of ${parquetUrl}, ` +
            `got ${batches.length}`);
      }
      stats.completed += 1;
      const batch = tagGeometry(first, open.geometry.column, open.geometry.extensionName);
      const geometryData = batch.data.children[
        batch.schema.fields.findIndex((f) => f.name === open.geometry.column)
      ];
      const vertices = geometryData === undefined ? 0 : coordCount(geometryData);
      return {
        level: 0,
        group,
        rows: batch.numRows,
        batch,
        part: null,
        verticesDecoded: vertices,
        verticesDrawn: vertices,
      };
    } catch (e) {
      if (isAbort(e, signal)) {
        stats.aborted += 1;
        return null;
      }
      stats.failed += 1;
      throw objectChanged(e, parquetUrl, open.ready.etag);
    } finally {
      stats.inflight -= 1;
    }
  };

  async function* stream(signal?: AbortSignal): AsyncGenerator<DrawableRowGroup, void, void> {
    const open = await opened;
    const groups = open.ready.rowGroupRows.length;
    if (groups === 0 || signal?.aborted) return;

    // A row group with no rows is legal, and there is nothing to draw for one.
    const wanted: number[] = [];
    for (let group = 0; group < groups; group++) {
      // Non-null: `group` indexes the array its own length came from.
      if (open.ready.rowGroupRows[group]! > 0) wanted.push(group);
    }
    if (wanted.length === 0) return;

    // One signal for the reads: the caller's, or this source being disposed.
    const reads = signal === undefined ? closing.signal : AbortSignal.any([signal, closing.signal]);

    // An abort ENDS the stream rather than throwing: the file is read once, and a cancelled
    // read is simply one the layer will not draw. `gate` bounds the concurrency.
    const stream = arrivals<DrawableRowGroup>({ signal, stopped: () => disposed, onAbort: () => undefined });
    for (const group of wanted) {
      stream.track(gate(async () => {
        // Checked at ISSUE time: a read whose plan has been superseded is never issued.
        if (reads.aborted || disposed) return null;
        return readGroup(group, open, reads);
      }));
    }
    yield* stream.drain();
  }

  return {
    ready: opened.then((o) => o.ready),
    stream,
    schema: async () => arrowColumns((await opened).schema),
    arrowSchema: async () => {
      const open = await opened;
      return new Schema(
        tagFields(open.schema, open.geometry.column, open.geometry.extensionName), open.schema.metadata);
    },
    stats: (): COGeoParquetFetchStats => ({
      ...stats,
      cachedRowGroups: 0,
      cacheBytes: 0,
      cacheEvicted: 0,
      // One read per row group.
      coalescedSpans: spanCount,
      source: "plain",
      manifestUrl: null,
      // ParquetSource reads the footer itself and does not report its size separately;
      // its requests are in `requests`/`bytes`. Reported as 0 rather than guessed at.
      footerBytes: 0,
    }),
    /** Stop reading: reads in flight are aborted, queued ones are never issued, and the
     *  loaders.gl source is closed once it has opened. */
    dispose() {
      if (disposed) return;
      disposed = true;
      closing.abort();
      opened.then((o) => o.source.close(), () => undefined).catch(() => undefined);
    },
  };
}
