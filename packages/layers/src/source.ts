/**
 * `COGeoParquetSource`: the reader as a loaders.gl v5 `DataSource`.
 *
 * One object, built from a Parquet URL, that owns everything needed to read it: the
 * companion-manifest probe, the manifest vs plain routing, and (behind them) hyparquet or
 * loaders.gl's `ParquetSource`. `createDataSource(url, [COGeoParquetSourceLoader])` from `@loaders.gl/core`
 * builds one, as does {@link createCOGeoParquetSource}.
 *
 * This module must stay importable under plain Node and must not make an optional peer
 * mandatory: it imports `@loaders.gl/core` and `apache-arrow` and this package's own
 * dependency-free modules, and reaches `hyparquet.ts` / `plain.ts` only through dynamic
 * `import()` (type imports are erased).
 *
 * ## Opening
 *
 * The constructor does no I/O. The first method that needs the artifact calls the private
 * `open()`, which is memoised: probe `<name>.gpqm` -> read and check the manifest and build
 * the hyparquet fetcher (manifest path), or open the file through `ParquetSource` (plain path),
 * or reject with `MissingManifestError` (`missingManifest: "error"`). A failure is reported
 * once through `core.onError` and the rejected promise is kept, so every later call rejects
 * with the same error object.
 *
 * `cogeoparquet.reader: "loaders.gl"` (experimental) swaps the manifest path's hyparquet
 * fetcher for `loaders-reader.ts`, which implements the same fetcher contract over
 * `ParquetSource` (also reached by dynamic `import()`); planning, streaming and re-thinning
 * are unchanged.
 *
 * All HTTP on the manifest path goes through `DataSource.fetch` (the resolved `core.fetch`).
 * On the plain path `ParquetSource` issues its reads through that same fetch (plain.ts wraps it
 * to count requests), so auth headers and a proxy apply there too.
 */
import { DataSource, createScanQueryMetadata, explainTableQuery } from "@loaders.gl/core/loader-utils";
import type {
  ColumnarPredicate,
  ColumnarPredicateProperty,
  ColumnarPredicateValue,
  CoreAPI,
  DataSourceOptions,
  GetFeaturesParameters,
  LoaderOptions,
  ScanQueryMetadata,
  ScanQueryMetadataOptions,
  SourceLoader,
  TableQueryCapabilities,
  TableQueryExplain,
  VectorSource,
  VectorSourceData,
  VectorSourceLayer,
  VectorSourceMetadata,
} from "@loaders.gl/core/loader-utils";
import type { Schema } from "@loaders.gl/core/schema";
import { convertArrowToSchema } from "@loaders.gl/core/schema-utils";
import { DataType, Field, RecordBatch, Schema as ArrowSchema, Struct, Table, makeData, vectorFromArray } from "apache-arrow";
import type { Data } from "apache-arrow";
// Type-only: erased at compile time, so hyparquet is not loaded by importing this module.
import type { SchemaElement } from "hyparquet";

import { createFetchStats } from "./buffer.js";
import type { FetchLike } from "./buffer.js";
import {
  attributeFieldType,
  buildRecordBatch,
  qMinForZoom,
  thinningLicensed,
  vertexListKindFromTypes,
} from "./geoarrow.js";
import type { FeatureBatch } from "./geoarrow.js";
import { EXTENSION_NAME_BY_DEPTH } from "./geometry-types.js";
import type { GeometryDepth } from "./geometry-types.js";
// Type-only: erased at compile time, so neither hyparquet nor `@loaders.gl/tables` is loaded by
// importing this module.
import type { HyparquetReady } from "./hyparquet.js";
import type { LoadersReady } from "./loaders-reader.js";
import { readManifest } from "./io.js";
import {
  DEFAULT_BUDGET,
  DEFAULT_MAX_RANGES,
  DEFAULT_SIMPLIFY,
  assertRenderableEncoding,
  planParquetSource,
  plainManifest,
  plainModeNotice,
  plainPlan,
} from "./layer-support.js";
import type {
  COGeoParquetColumn,
  COGeoParquetFetchStats,
  COGeoParquetFetcher,
  GeometrySource,
  MissingManifestMode,
} from "./layer-support.js";
import { featureCapGuard } from "./manifest.js";
import type { Manifest } from "./manifest.js";
import type { PlainReady, PlainSource } from "./plain.js";
import { planView } from "./query.js";
import type { Bbox, ViewPlan } from "./query.js";
import { PlanAbortedError, buildRowGroupBatch, streamViewPlan } from "./view-plan.js";
import type { DrawableRowGroup, SimplifyOptions } from "./view-plan.js";
import { VERSION } from "./version.js";

export { DEFAULT_BUDGET, DEFAULT_MAX_RANGES, DEFAULT_SIMPLIFY };

/** Options for {@link COGeoParquetSource}: the standard `DataSourceOptions` (`core.fetch`,
 *  `core.onError`, ...) plus this source's own namespace. */
export type COGeoParquetSourceOptions = DataSourceOptions & {
  cogeoparquet?: {
    /** What to do when there is no `<name>.gpqm` beside the Parquet: read it as plain
     *  GeoParquet (`"plain"`, the default) or reject with `MissingManifestError`. */
    missingManifest?: MissingManifestMode;
    /** Passthrough attribute columns, fixed for the life of the source. Default `[]`, which
     *  is the footer-free read. */
    columns?: readonly string[];
    /** Range reads in flight at once. */
    concurrency?: number;
    /** Decode-cache budget in bytes (manifest path). */
    cacheBytes?: number;
    /** EXPERIMENTAL. Which library reads row groups on the manifest path: `"hyparquet"`
     *  (the default; footer-free on a layout 0.2 manifest) or `"loaders.gl"`
     *  (`@loaders.gl/tables`' `ParquetSource`, which reads the Parquet footer unless `footer`
     *  supplies it). The plain path always uses `ParquetSource`. */
    reader?: ManifestReader;
    /** EXPERIMENTAL, `reader: "loaders.gl"` only: the file's serialized Parquet
     *  `FileMetaData` (thrift bytes, possibly trimmed to the columns read), or a URL to fetch
     *  them from through this source's `fetch`, forwarded to `ParquetSource` as
     *  `parquet.footer` so it never reads the header or footer. Needs a `@loaders.gl/tables`
     *  with visgl/loaders.gl#4725 (after 5.0.4); an older one ignores it and reads the footer. */
    footer?: ArrayBuffer | Uint8Array | string;
    /** EXPERIMENTAL, with `footer`: the Parquet object's size in bytes, forwarded as
     *  `parquet.fileByteLength`. With `etag` too, opening sends no request for the object;
     *  without both, `ParquetSource` makes a one-byte probe to learn them. */
    fileByteLength?: number;
    /** EXPERIMENTAL, with `footer`: the Parquet object's ETag, forwarded as
     *  `parquet.objectVersion.etag`. Every range response must carry it, so a replaced object
     *  fails with a stale-footer error instead of decoding against old offsets. */
    etag?: string;
  };
};

/** The row-group reader behind the manifest path; see `cogeoparquet.reader`. */
export type ManifestReader = "hyparquet" | "loaders.gl";

/** Options for {@link COGeoParquetSource.explain}, `read` and `query`. On the plain path
 *  (no manifest) `boundingBox`, `zoom`, `budget`, `maxRanges`, `maxDilation` and `simplify`
 *  are ignored: the plan is the whole file, and `explain` says so (`spatial.support:
 *  "none"`). */
export interface COGeoParquetReadOptions {
  /** `[[west, south], [east, north]]`, loaders.gl's form. Omitted plans the artifact's
   *  own bbox. */
  readonly boundingBox?: [[number, number], [number, number]];
  /** Map zoom. With `simplify` it sets the thinning threshold (`qMinForZoom`), which on a
   *  `level_codes` artifact also caps how far down the LOD ladder is planned. Omitted
   *  thins nothing. */
  readonly zoom?: number;
  /** Rows expected on screen; default {@link DEFAULT_BUDGET}, the layer's default. */
  readonly budget?: number;
  /** Cap on the viewport's Hilbert ranges; default {@link DEFAULT_MAX_RANGES}. */
  readonly maxRanges?: number;
  /** See `PlanViewOptions.maxDilation`; omitted uses `planView`'s default. */
  readonly maxDilation?: number;
  /** Thinning tolerance in screen pixels, or `false` for none; default
   *  {@link DEFAULT_SIMPLIFY}. A no-op on an artifact whose header declares no
   *  `vertex_err`. */
  readonly simplify?: number | false;
  /** Narrow the attribute columns to these, which must all be among the source's own
   *  (`cogeoparquet.columns`, or the file's columns on the plain path). The geometry (and,
   *  on the manifest path, `lod_level`) is always kept. */
  readonly columns?: readonly string[];
  readonly signal?: AbortSignal;
}

/** What {@link COGeoParquetSource.explain} returns: loaders.gl's `TableQueryExplain`
 *  (whose `plan` is the backend-neutral `TableQueryPlan`) plus this source's own plan. */
export type COGeoParquetExplain = TableQueryExplain & Readonly<{
  source: "cogeoparquet";
  spatial: Readonly<{
    /** Whether a `boundingBox` was given. */
    enabled: boolean;
    /** `"pushdown"` on the manifest path; `"none"` on the plain path, which reads the
     *  whole file whatever the viewport. */
    support: "pushdown" | "none";
  }>;
  /** The row groups a read with these options fetches: level, picked groups, ranges,
   *  planned and estimated rows. */
  viewPlan: ViewPlan;
  /** The thinning a read with these options applies -- what to pass to
   *  {@link COGeoParquetSource.readRowGroups} and {@link COGeoParquetSource.rebuild}. */
  simplify: SimplifyOptions;
}>;

/** Projection narrows the decoded batches; predicates and limits are not offered. */
const TABLE_QUERY_CAPABILITIES: TableQueryCapabilities = Object.freeze({
  projection: "pushdown",
  predicate: "unsupported",
  limit: "unsupported",
  streaming: true,
  cancellation: true,
});

/** The Arrow metadata key each `read()` batch carries its provenance under. */
const PROVENANCE_KEY = "cogeoparquet.provenance";

/** The artifact, opened: which reader serves it, and what opening it learned. `manifest`
 *  is the real manifest on the manifest path and `plainManifest(rowGroupRows)` on the plain
 *  one, so planning code sees one shape. */
type Opened =
  | {
    readonly kind: "manifest";
    readonly manifest: Manifest;
    readonly fetcher: COGeoParquetFetcher;
    readonly parquetUrl: string;
  } & (
    | { readonly reader: "hyparquet"; readonly ready: HyparquetReady }
    | { readonly reader: "loaders.gl"; readonly ready: LoadersReady }
  )
  | {
    readonly kind: "plain";
    readonly manifest: Manifest;
    readonly plain: PlainSource;
    readonly parquetUrl: string;
    readonly ready: PlainReady;
  };

/** What both readers have for {@link COGeoParquetSource.getTelemetry} and `close()`. */
interface ReaderHandle {
  stats(): COGeoParquetFetchStats;
  dispose(): void;
}

const DEFAULT_OPTIONS = {
  cogeoparquet: { missingManifest: "plain", columns: [], reader: "hyparquet" },
} as const satisfies COGeoParquetSourceOptions;

/** The name `read()` gives the geometry field on the manifest path (`geoarrow.ts`'s
 *  `buildRecordBatch`). */
const MANIFEST_GEOMETRY_COLUMN = "geometry";

function closedError(): Error {
  return new Error("COGeoParquetSource: the source is closed");
}

/** A Parquet URL as a loaders.gl v5 vector source. See the module docstring. */
export class COGeoParquetSource
  extends DataSource<string, COGeoParquetSourceOptions>
  implements VectorSource {
  private opening: Promise<Opened> | null = null;
  private handle: ReaderHandle | null = null;
  private closed = false;
  private readonly lifetime = new AbortController();

  /** Projection only; see {@link TABLE_QUERY_CAPABILITIES}. */
  readonly tableQueryCapabilities: TableQueryCapabilities = TABLE_QUERY_CAPABILITIES;

  constructor(data: string, options: COGeoParquetSourceOptions, coreApi?: CoreAPI) {
    super(data, options, DEFAULT_OPTIONS, coreApi);
  }

  /** One layer: the artifact. `boundingBox` is the manifest's (or the file's `geo`) bbox
   *  as `[[w, s], [e, n]]`; `formatSpecificMetadata` is what opening learned. */
  async getMetadata(options: { formatSpecificMetadata?: boolean } = {}): Promise<VectorSourceMetadata> {
    const opened = await this.open();
    const { ready } = opened;
    const layer: VectorSourceLayer = {
      name: this.name,
      title: this.name,
      crs: ["EPSG:4326"],
      ...(ready.bbox === null ? {} : { boundingBox: bboxToBoundingBox(ready.bbox) }),
    };
    const metadata: VectorSourceMetadata = { name: this.name, title: this.name, keywords: [], layers: [layer] };
    if (options.formatSpecificMetadata) metadata.formatSpecificMetadata = formatSpecificMetadata(opened);
    return metadata;
  }

  /** The loaders.gl `Schema` of what reads yield. Never reads the Parquet footer itself:
   *  on the manifest path it is `lod_level` and the geometry field (tagged
   *  `ARROW:extension:name`), known from the manifest, then the `columns` attributes typed
   *  from the Parquet schema opening already has (the manifest's own, or the footer when
   *  `columns` made opening read it); on the plain path it is the file's own schema, from
   *  the metadata `ParquetSource` read when opening. */
  async getSchema(): Promise<Schema> {
    return convertArrowToSchema(await this.arrowSchema(await this.open()));
  }

  /** The file's top-level columns, for a column picker. On the manifest path this reads the
   *  Parquet footer once, lazily -- an app that never asks never pays for it. */
  async getColumns(): Promise<readonly COGeoParquetColumn[]> {
    const opened = await this.open();
    return opened.kind === "manifest" ? opened.fetcher.schema() : opened.plain.schema();
  }

  /** Query-panel discovery: columns and their roles, bounds, row count and capabilities.
   *  Reads no row group. */
  async getQueryMetadata(options: ScanQueryMetadataOptions = {}): Promise<ScanQueryMetadata> {
    throwIfAborted(options.signal);
    const opened = await this.open();
    const schema = convertArrowToSchema(await this.arrowSchema(opened));
    throwIfAborted(options.signal);
    const { ready } = opened;
    const fileRows = ready.rowGroupRows.reduce((sum, rows) => sum + rows, 0);
    const rowCount = opened.kind === "manifest" ? opened.manifest.header.rows ?? fileRows : fileRows;
    const geometryColumn = opened.kind === "plain" ? opened.ready.geometryColumn : MANIFEST_GEOMETRY_COLUMN;
    return createScanQueryMetadata({
      sourceType: "cogeoparquet",
      queryType: "table",
      execution: { status: "supported", method: "read" },
      name: this.name,
      schema,
      columnRoles: opened.kind === "manifest"
        ? { [geometryColumn]: "geometry", lod_level: "attribute" }
        : { [geometryColumn]: "geometry" },
      capabilities: {
        table: this.tableQueryCapabilities,
        bounds: opened.kind === "manifest" ? "pushdown" : "unsupported",
      },
      spatial: {
        ...(ready.bbox === null
          ? {}
          : { bounds: { minimum: [ready.bbox[0], ready.bbox[1]], maximum: [ready.bbox[2], ready.bbox[3]] } }),
        coordinateReferenceSystems: ["EPSG:4326"],
      },
      statistics: { rowCount, byteLength: ready.byteLength },
    });
  }

  /**
   * Plan a read without reading: which row groups `read(options)` would fetch
   * (`viewPlan`), at what thinning (`simplify`), and the loaders.gl table-query
   * explanation. Fetches nothing beyond opening the source. Throws when `columns` names a
   * column the source does not carry.
   */
  async explain(options: COGeoParquetReadOptions = {}): Promise<COGeoParquetExplain> {
    throwIfAborted(options.signal);
    const opened = await this.open();
    const columns = await this.columnLists(opened);
    throwIfAborted(options.signal);
    const output = outputColumns(columns, options.columns);
    const table = explainTableQuery<ColumnarPredicateValue, ColumnarPredicateProperty, ColumnarPredicate>(
      [...columns.fixed, ...columns.attributes],
      options.columns === undefined ? {} : { columns: output },
      this.tableQueryCapabilities,
    );
    const qMin = this.qMinFor(opened, options);
    return Object.freeze({
      ...table,
      source: "cogeoparquet" as const,
      spatial: Object.freeze({
        enabled: options.boundingBox !== undefined,
        support: opened.kind === "manifest" ? "pushdown" as const : "none" as const,
      }),
      viewPlan: this.planFor(opened, options, qMin),
      simplify: simplifyOptions(opened, qMin),
    });
  }

  /**
   * Advanced: fetch a plan's row groups and yield each one, built and thinned at
   * `simplify`, in ARRIVAL order -- with the unsimplified `part` kept so
   * {@link rebuild} can re-thin it without refetching. What `COGeoParquetLayer` consumes;
   * {@link read} is a thin map over it.
   *
   * On the plain path `plan` is ignored (the whole file is read) and `part` is `null`.
   * Aborting `signal` ends iteration with an error `isPlanAborted` accepts; `close()`
   * ends it with the "source is closed" error. Either way no further read is issued.
   */
  async *readRowGroups(
    plan: ViewPlan,
    options: { readonly simplify?: SimplifyOptions; readonly signal?: AbortSignal } = {},
  ): AsyncGenerator<DrawableRowGroup, void, void> {
    const opened = await this.open();
    // A local controller, always: aborting it in `finally` is what stops the rest of the
    // plan when the consumer leaves early (`break`, `return`, a throw in its loop body) --
    // `streamViewPlan` dispatches every read before its first yield. Reads that already
    // completed are unaffected, and late rejections after an abort are dropped. A read that
    // ran to completion has nothing left to cancel and is NOT aborted: every request carries
    // its own read's signal (see `hyparquet.ts`'s "Cancellation"), so this affects no other
    // read on the source either way, but an abort here would still be counted and reported
    // as a cancellation that never happened.
    const { signal, unlink, abort } = linkSignals(options.signal, this.lifetime.signal);
    let completed = false;
    try {
      if (opened.kind === "manifest") {
        yield* streamViewPlan(
          opened.manifest, plan, undefined, opened.fetcher.fetchRowGroup, signal, options.simplify ?? {});
      } else {
        yield* opened.plain.stream(signal);
        // the plain stream ENDS on abort rather than throwing; a caller of this method
        // must be able to tell a cancelled read from a complete one, as on the manifest path.
        if (signal.aborted) throw new PlanAbortedError();
      }
      completed = true;
    } catch (error) {
      if (this.closed) throw closedError();
      throw error;
    } finally {
      unlink();
      if (!completed) abort();
    }
  }

  /** Advanced: rebuild `item`'s batch at another thinning, from the `part` it carries --
   *  no request, no decode. Returns `item` itself when it has no `part` (plain path). */
  rebuild(item: DrawableRowGroup, simplify: SimplifyOptions): DrawableRowGroup {
    if (item.part === null) return item;
    return buildRowGroupBatch(item.level, item.group, item.part, undefined, simplify);
  }

  /**
   * One GeoArrow-tagged `RecordBatch` per planned row group, in arrival order. Each batch's
   * Arrow metadata carries `cogeoparquet.provenance`: JSON `{level, group, rows,
   * verticesDecoded, verticesDrawn}`. `columns` projects the attributes.
   */
  async *read(options: COGeoParquetReadOptions = {}): AsyncGenerator<RecordBatch, void, void> {
    const explained = await this.explain(options);
    const opened = await this.open();
    const keep = options.columns === undefined ? null : new Set(explained.outputColumns);
    // What `getSchema()` announces for the attributes; see `conformBatch`.
    const announced = opened.kind === "manifest" ? this.attributeFields(opened) : [];
    const arrivals = this.readRowGroups(explained.viewPlan, {
      simplify: explained.simplify,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    for await (const item of arrivals) yield tagBatch(item, conformBatch(item.batch, announced), keep);
  }

  /** {@link read}, collected into one Arrow `Table`. */
  async query(options: COGeoParquetReadOptions = {}): Promise<Table> {
    const batches: RecordBatch[] = [];
    for await (const batch of this.read(options)) batches.push(batch);
    if (batches.length > 0) return new Table(batches);
    // Nothing planned: an empty table that still has the schema a read would have had.
    const opened = await this.open();
    const schema = await this.arrowSchema(opened);
    if (options.columns === undefined) return new Table(schema);
    const keep = new Set(outputColumns(await this.columnLists(opened), options.columns));
    return new Table(new ArrowSchema(schema.fields.filter((f) => keep.has(f.name)), schema.metadata));
  }

  /** `boundingBox`, `zoom` and `signal` mapped onto {@link query}. `format` must be
   *  `'arrow'` (the default) and `crs`/`requestCrs`, when given, `'EPSG:4326'`; `layers` is
   *  ignored -- the source has one. */
  async getFeatures(parameters: GetFeaturesParameters): Promise<VectorSourceData> {
    const format = parameters.format ?? "arrow";
    if (format !== "arrow") {
      throw new Error(`COGeoParquetSource: unsupported format '${format}'; only 'arrow' is supported`);
    }
    // Reprojection is out of scope: coordinates are lon/lat, and so must the box be.
    for (const crs of [parameters.crs, parameters.requestCrs]) {
      if (crs !== undefined && crs !== "EPSG:4326") {
        throw new Error(`COGeoParquetSource: unsupported crs '${String(crs)}'; only 'EPSG:4326' is supported`);
      }
    }
    return this.query({
      boundingBox: parameters.boundingBox,
      ...(parameters.zoom === undefined ? {} : { zoom: parameters.zoom }),
      ...(parameters.signal === undefined ? {} : { signal: parameters.signal }),
    });
  }

  /** A snapshot of the wire and cache counters. Answers before opening (all zero) and after
   *  `close()` (the last counts). */
  getTelemetry(): COGeoParquetFetchStats {
    return this.handle?.stats() ?? idleStats();
  }

  /** Stop: abort the open if it is still in flight, cancel the reader's in-flight reads and
   *  drop its caches. Every later call rejects; `getTelemetry()` still answers. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    this.handle?.dispose();
  }

  /** The memoised open. See the module docstring. */
  private open(): Promise<Opened> {
    if (this.closed) return Promise.reject(closedError());
    return (this.opening ??= this.openOnce().catch((error: unknown) => {
      // A close() during the open is the caller stopping, not the artifact failing.
      if (this.closed) throw closedError();
      throw this.reportError(error, "COGeoParquetSource: failed to open");
    }));
  }

  private async openOnce(): Promise<Opened> {
    const signal = this.lifetime.signal;
    const parquetUrl = this.url;
    const {
      missingManifest = "plain", columns = [], concurrency, cacheBytes, reader = "hyparquet", footer,
      fileByteLength, etag,
    } = this.options.cogeoparquet ?? {};
    if (reader !== "hyparquet" && reader !== "loaders.gl") {
      throw new Error(`COGeoParquetSource: unknown reader ${JSON.stringify(reader)}; expected "hyparquet" or "loaders.gl"`);
    }
    const fetchImpl = this.fetchLike;

    const planned = await planParquetSource(parquetUrl, { missingManifest, fetchImpl, signal });
    this.throwIfClosed();

    if (planned.kind === "manifest") {
      const manifest = await readManifest(planned.manifestUrl, { fetch: fetchImpl, signal });
      this.throwIfClosed();
      assertRenderableEncoding(manifest.header);
      if (reader === "loaders.gl") {
        const { createLoadersFetcher } = await import("./loaders-reader.js");
        this.throwIfClosed();
        const fetcher = createLoadersFetcher({
          parquetUrl,
          manifestUrl: planned.manifestUrl,
          manifest,
          ...(columns.length === 0 ? {} : { columns }),
          ...(concurrency === undefined ? {} : { concurrency }),
          ...(cacheBytes === undefined ? {} : { cacheBytes }),
          ...(footer === undefined ? {} : { footer }),
          ...(fileByteLength === undefined ? {} : { fileByteLength }),
          ...(etag === undefined ? {} : { etag }),
          // As on the hyparquet reader: a no-op without the column.
          vertexErr: true,
          fetchImpl,
        });
        this.handle = fetcher;
        const ready = await settle(fetcher.ready, fetcher);
        this.throwIfClosed();
        return { kind: "manifest", reader, manifest, fetcher, parquetUrl, ready };
      }
      const { createHyparquetFetcher } = await import("./hyparquet.js");
      this.throwIfClosed();
      const fetcher = createHyparquetFetcher({
        parquetUrl,
        manifestUrl: planned.manifestUrl,
        manifest,
        ...(columns.length === 0 ? {} : { columns }),
        ...(concurrency === undefined ? {} : { concurrency }),
        ...(cacheBytes === undefined ? {} : { cacheBytes }),
        // Always: a no-op on an artifact without the column, and what lets `simplify` be
        // toggled later without re-opening (see `HyparquetFetcherOptions.vertexErr`).
        vertexErr: true,
        fetchImpl,
      });
      this.handle = fetcher;
      const ready = await settle(fetcher.ready, fetcher);
      this.throwIfClosed();
      return { kind: "manifest", reader, manifest, fetcher, parquetUrl, ready };
    }

    const { openPlainParquet } = await import("./plain.js");
    this.throwIfClosed();
    const plain = openPlainParquet({
      parquetUrl,
      ...(concurrency === undefined ? {} : { concurrency }),
      fetchImpl,
    });
    this.handle = plain;
    const ready = await settle(plain.ready, plain);
    this.throwIfClosed();
    console.warn(plainModeNotice(parquetUrl));
    return { kind: "plain", manifest: plainManifest(ready.rowGroupRows), plain, parquetUrl, ready };
  }

  /** The full Arrow schema of what a read yields, before projection. */
  private async arrowSchema(opened: Opened): Promise<ArrowSchema> {
    if (opened.kind === "plain") return opened.plain.arrowSchema();
    const base = buildRecordBatch(opened.ready.depth, emptyBatch(opened.ready.depth)).schema;
    return new ArrowSchema([...base.fields, ...this.attributeFields(opened)]);
  }

  /** The `columns` attributes as {@link buildRecordBatch} will type them, from the Parquet
   *  schema opening already holds (`ready.metadata`: the manifest's addressed-attribute
   *  schema on the footer-free path, the footer on the other). Each type comes from
   *  `geoarrow.ts`'s own inference applied to a value of the kind hyparquet decodes that
   *  column to, so it cannot disagree with a batch. A column with no scalar decoding (a
   *  group, JSON, raw fixed-length bytes) is left out: a read of it throws anyway. */
  private attributeFields(opened: Extract<Opened, { kind: "manifest" }>): Field[] {
    // The loaders.gl reader answers from the Arrow schema it read; a sample it cannot give
    // (no such column, or no scalar decoding) is left out, as below.
    const sampleOf: (name: string) => unknown = opened.reader === "loaders.gl"
      ? (name) => {
        const sample = opened.ready.attributeSamples.get(name);
        return sample === undefined ? NOT_SCALAR : sample;
      }
      : (() => {
        const elements = topLevelElements(opened.ready.metadata.schema);
        return (name: string) => {
          const element = elements.find((e) => e.name === name);
          return element === undefined ? NOT_SCALAR : decodedSample(element);
        };
      })();
    const fields: Field[] = [];
    for (const name of this.options.cogeoparquet?.columns ?? []) {
      const sample = sampleOf(name);
      if (sample === NOT_SCALAR) continue;
      fields.push(Field.new({ name, type: attributeFieldType(name, sample), nullable: true }));
    }
    return fields;
  }

  /** Columns every read carries (`fixed`) and the attributes a read may narrow. */
  private async columnLists(opened: Opened): Promise<ColumnLists> {
    if (opened.kind === "manifest") {
      return { fixed: ["lod_level", MANIFEST_GEOMETRY_COLUMN], attributes: [...(this.options.cogeoparquet?.columns ?? [])] };
    }
    const geometry = opened.ready.geometryColumn;
    const names = (await opened.plain.arrowSchema()).fields.map((f) => f.name);
    return { fixed: [geometry], attributes: names.filter((n) => n !== geometry) };
  }

  /** The `vertex_err` threshold these options imply -- `COGeoParquetLayer._qMinNow`'s rule,
   *  with `zoom` in place of the viewport's: `0` on the plain path, on an artifact whose
   *  header licenses no thinning, for `simplify: false` or a non-positive tolerance, and
   *  when no usable `zoom` is given. */
  private qMinFor(opened: Opened, options: COGeoParquetReadOptions): number {
    if (opened.kind === "plain") return 0;
    if (!thinningLicensed(opened.manifest.header)) return 0;
    const simplify = options.simplify ?? DEFAULT_SIMPLIFY;
    if (simplify === false || !(simplify > 0)) return 0;
    const { zoom } = options;
    if (typeof zoom !== "number" || !Number.isFinite(zoom)) return 0;
    return qMinForZoom(zoom, simplify);
  }

  /** `planView` over the requested box (the artifact's bbox, else the world, when none),
   *  or the whole-file plan on the plain path. */
  private planFor(opened: Opened, options: COGeoParquetReadOptions, qMin: number): ViewPlan {
    if (opened.kind === "plain") return plainPlan(opened.manifest);
    const bbox: Bbox = options.boundingBox === undefined
      ? opened.ready.bbox ?? WORLD_BBOX
      : [options.boundingBox[0][0], options.boundingBox[0][1], options.boundingBox[1][0], options.boundingBox[1][1]];
    return planView(opened.manifest, bbox, options.budget ?? DEFAULT_BUDGET, {
      maxRanges: options.maxRanges ?? DEFAULT_MAX_RANGES,
      qMin,
      ...(options.maxDilation === undefined ? {} : { maxDilation: options.maxDilation }),
    });
  }

  private throwIfClosed(): void {
    if (this.closed) throw closedError();
  }

  /** `DataSource.fetch` as this package's {@link FetchLike}. Read through `this.fetch` on
   *  every call, so `setProps` with a new `core.fetch` takes effect. The init is rebuilt
   *  field by field because under `exactOptionalPropertyTypes` a `headers: undefined` is not
   *  a `RequestInit`. */
  private readonly fetchLike: FetchLike = (url, init) => {
    const request: RequestInit = {};
    if (init?.method !== undefined) request.method = init.method;
    if (init?.headers !== undefined) request.headers = init.headers;
    if (init?.signal !== undefined) request.signal = init.signal;
    if (init?.cache !== undefined) request.cache = init.cache;
    return this.fetch(url, request);
  };
}

/** Build a {@link COGeoParquetSource}. Does no I/O. */
export function createCOGeoParquetSource(
  url: string,
  options: COGeoParquetSourceOptions = {},
  coreApi?: CoreAPI,
): COGeoParquetSource {
  return new COGeoParquetSource(url, options, coreApi);
}

/** The `SourceLoader` descriptor, for `createDataSource(url, [COGeoParquetSourceLoader])`. */
export const COGeoParquetSourceLoader: SourceLoader<COGeoParquetSource, LoaderOptions & COGeoParquetSourceOptions> = {
  name: "COGeoParquet",
  id: "cogeoparquet",
  module: "cogeoparquet",
  version: VERSION,
  category: "geometry",
  encoding: "parquet",
  format: "geoparquet",
  extensions: ["parquet"],
  mimeTypes: ["application/vnd.apache.parquet"],
  binary: true,
  worker: false,
  type: "cogeoparquet",
  fromUrl: true,
  fromBlob: false,
  options: {},
  defaultOptions: DEFAULT_OPTIONS,
  testURL: (url: string) => /\.parquet($|[?#])/i.test(url),
  createDataSourceSync: createCOGeoParquetSource,
};

// ---- helpers ----------------------------------------------------------------------------

function bboxToBoundingBox([west, south, east, north]: Bbox): [[number, number], [number, number]] {
  return [[west, south], [east, north]];
}

/** Today's `ready` payload plus the geometry column and its encoding, as `read()` names
 *  them: on the manifest path the field is always `geometry`, tagged by depth, and the
 *  decoded `manifest` rides along; on the plain path it is the file's own column and `geo`
 *  encoding. */
function formatSpecificMetadata(opened: Opened): Record<string, unknown> {
  const { ready } = opened;
  const common = {
    depth: ready.depth,
    bbox: ready.bbox,
    byteLength: ready.byteLength,
    etag: ready.etag,
    rowGroupRows: ready.rowGroupRows,
    source: ready.source satisfies GeometrySource,
    footerReason: ready.footerReason,
  };
  return opened.kind === "plain"
    ? { ...common, geometryColumn: opened.ready.geometryColumn, encoding: opened.ready.encoding }
    : {
      ...common,
      geometryColumn: MANIFEST_GEOMETRY_COLUMN,
      encoding: EXTENSION_NAME_BY_DEPTH[opened.ready.depth].slice("geoarrow.".length),
      // The decoded manifest (the same object reads plan against), for a caller that draws
      // or inspects the LOD ladder -- `COGeoParquetLayer` hands it to `onPlan`. Manifest
      // path only: the plain path's synthetic one-level manifest describes no real file.
      manifest: opened.manifest,
    };
}

/** A zero-row {@link FeatureBatch} of the given depth -- enough for `buildRecordBatch` to
 *  produce the schema a manifest-path read yields. */
function emptyBatch(depth: GeometryDepth): FeatureBatch {
  return {
    lodLevel: new Uint8Array(0),
    x: new Float64Array(0),
    y: new Float64Array(0),
    offsets: Array.from({ length: depth }, () => new Int32Array([0])),
  };
}

/** Telemetry before anything has been opened: every counter zero. `source` is what the
 *  hyparquet fetcher reports before its own open resolves. */
function idleStats(): COGeoParquetFetchStats {
  return {
    ...createFetchStats(null),
    cachedRowGroups: 0,
    cacheBytes: 0,
    cacheEvicted: 0,
    coalescedSpans: 0,
    source: "footer",
    manifestUrl: null,
    footerBytes: 0,
  };
}

/** `ready`, disposing `handle` when it rejects: a reader that failed to open must not keep
 *  its in-flight reads or caches. `handle` stays set, so telemetry still answers. */
async function settle<T>(ready: Promise<T>, handle: ReaderHandle): Promise<T> {
  try {
    return await ready;
  } catch (error) {
    handle.dispose();
    throw error;
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new PlanAbortedError();
}

/** A local signal that aborts when either input does or when `abort()` is called, and a
 *  way to stop listening -- so a long-lived source does not collect a listener per read on
 *  its lifetime signal. */
function linkSignals(
  caller: AbortSignal | undefined,
  lifetime: AbortSignal,
): { signal: AbortSignal; unlink: () => void; abort: () => void } {
  const linked = new AbortController();
  const abort = (): void => { linked.abort(); };
  if (caller?.aborted || lifetime.aborted) {
    linked.abort();
    return { signal: linked.signal, unlink: () => {}, abort };
  }
  caller?.addEventListener("abort", abort, { once: true });
  lifetime.addEventListener("abort", abort, { once: true });
  return {
    signal: linked.signal,
    unlink: () => {
      caller?.removeEventListener("abort", abort);
      lifetime.removeEventListener("abort", abort);
    },
    abort,
  };
}

/** The whole world, for planning an artifact that declares no bbox. */
const WORLD_BBOX: Bbox = [-180, -90, 180, 90];

interface ColumnLists {
  readonly fixed: readonly string[];
  readonly attributes: readonly string[];
}

/** The columns a read with `requested` yields, in schema order; throws on a name the
 *  source does not carry. */
function outputColumns(lists: ColumnLists, requested: readonly string[] | undefined): string[] {
  if (requested === undefined) return [...lists.fixed, ...lists.attributes];
  const unknown = requested.filter((name) => !lists.attributes.includes(name) && !lists.fixed.includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `COGeoParquetSource: column${unknown.length === 1 ? "" : "s"} ${unknown.map((n) => `'${n}'`).join(", ")} ` +
        `not in the source's columns [${lists.attributes.join(", ")}]; a read may only narrow ` +
        "the `cogeoparquet.columns` the source was created with",
    );
  }
  const wanted = new Set(requested);
  return [...lists.fixed, ...lists.attributes.filter((name) => wanted.has(name))];
}

/** The layer's `_simplifyOptions`: the threshold plus, from the manifest header, whether
 *  the vertex lists are rings or lines and the `feature_cap` hide guard. */
function simplifyOptions(opened: Opened, qMin: number): SimplifyOptions {
  if (opened.kind === "plain") return { qMin };
  const lists = vertexListKindFromTypes(opened.manifest.header.geometry_types);
  const hideGuard = featureCapGuard(opened.manifest);
  return {
    qMin,
    ...(lists === undefined ? {} : { lists }),
    ...(hideGuard === undefined ? {} : { hideGuard }),
  };
}

/**
 * `batch` with every attribute that `geoarrow.ts` typed `Null` -- which it does for a row
 * group whose values are ALL null, having no value to infer from -- rebuilt as an all-null
 * column of the type `announced` gives it (the type `getSchema()` reports). Without this a
 * read's batches disagree on that field's type, and `query()`'s `new Table(batches)`
 * throws ("Table and inner RecordBatch schemas must be equivalent"). Returns `batch` itself
 * when nothing needed changing. Exported for its test.
 */
export function conformBatch(batch: RecordBatch, announced: readonly Field[]): RecordBatch {
  let changed = false;
  const fields: Field[] = [];
  const children: Data[] = [];
  batch.schema.fields.forEach((field, i) => {
    // Non-null: a struct's children line up with its schema's fields.
    const child = batch.data.children[i]!;
    const want = announced.find((f) => f.name === field.name);
    if (want !== undefined && DataType.isNull(field.type) && !DataType.isNull(want.type)) {
      changed = true;
      fields.push(Field.new({ name: field.name, type: want.type, nullable: true, metadata: field.metadata }));
      // Non-null: one input array, one output chunk.
      children.push(vectorFromArray(new Array<null>(batch.numRows).fill(null), want.type).data[0]! as Data);
    } else {
      fields.push(field);
      children.push(child);
    }
  });
  if (!changed) return batch;
  const data = makeData({ type: new Struct(fields), length: batch.numRows, nullCount: 0, children });
  return new RecordBatch(new ArrowSchema(fields, batch.schema.metadata), data, new Map(batch.metadata));
}

/** `batch` (`item`'s, possibly conformed) with `item`'s provenance in the batch metadata,
 *  projected to `keep` when given. */
function tagBatch(item: DrawableRowGroup, batch: RecordBatch, keep: ReadonlySet<string> | null): RecordBatch {
  const metadata = new Map(batch.metadata);
  metadata.set(PROVENANCE_KEY, JSON.stringify({
    level: item.level,
    group: item.group,
    rows: item.rows,
    verticesDecoded: item.verticesDecoded,
    verticesDrawn: item.verticesDrawn,
  }));
  if (keep === null) return new RecordBatch(batch.schema, batch.data, metadata);
  const fields: Field[] = [];
  const children: Data[] = [];
  batch.schema.fields.forEach((field, i) => {
    if (!keep.has(field.name)) return;
    fields.push(field);
    // Non-null: a struct's children line up with its schema's fields.
    children.push(batch.data.children[i]!);
  });
  const data = makeData({ type: new Struct(fields), length: batch.numRows, nullCount: 0, children });
  return new RecordBatch(new ArrowSchema(fields, batch.schema.metadata), data, metadata);
}

/** Marks a Parquet column hyparquet does not decode to a scalar. */
const NOT_SCALAR: unique symbol = Symbol("not scalar");

/** The top-level elements of a depth-first Parquet schema (its root's children). */
function topLevelElements(schema: readonly SchemaElement[]): SchemaElement[] {
  const out: SchemaElement[] = [];
  const skip = (at: number): number => {
    let next = at + 1;
    for (let k = 0; k < (schema[at]?.num_children ?? 0); k++) next = skip(next);
    return next;
  };
  for (let at = 1; at < schema.length; at = skip(at)) out.push(schema[at]!);
  return out;
}

/**
 * A value of the kind hyparquet 1.x decodes a flat column of `element`'s type to -- the
 * branches of its `convert.js`, in its order -- or {@link NOT_SCALAR}. Only the KIND
 * matters (`geoarrow.ts` types an attribute by its first non-null value's `typeof`).
 */
function decodedSample(element: SchemaElement): unknown {
  if ((element.num_children ?? 0) > 0) return NOT_SCALAR;
  const { type, converted_type: ctype, logical_type: ltype } = element;
  if (ctype === "DECIMAL") return 0;
  if (ctype === undefined && type === "INT96") return new Date(0);
  if (ctype === "DATE" || ctype === "TIMESTAMP_MILLIS" || ctype === "TIMESTAMP_MICROS") return new Date(0);
  if (ctype === "JSON" || ctype === "BSON" || ctype === "INTERVAL") return NOT_SCALAR;
  if (ltype?.type === "GEOMETRY" || ltype?.type === "GEOGRAPHY") return NOT_SCALAR;
  if (ltype?.type === "UUID") return "";
  if (ctype === "UTF8" || ltype?.type === "STRING" || type === "BYTE_ARRAY") return "";
  if (ctype === "UINT_64" || (ltype?.type === "INTEGER" && ltype.bitWidth === 64 && !ltype.isSigned)) return 0n;
  if (ctype === "UINT_32" || (ltype?.type === "INTEGER" && ltype.bitWidth === 32 && !ltype.isSigned)) return 0;
  if (ltype?.type === "FLOAT16") return 0;
  if (ltype?.type === "TIMESTAMP") return new Date(0);
  switch (type) {
    case "BOOLEAN": return false;
    case "INT32": case "FLOAT": case "DOUBLE": return 0;
    case "INT64": return 0n;
    default: return NOT_SCALAR;
  }
}
