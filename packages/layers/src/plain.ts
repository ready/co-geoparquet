/**
 * Reading a PLAIN GeoParquet file -- one nobody built a co-geoparquet artifact for -- through
 * parquet-wasm, on the ordinary GeoArrow route.
 *
 * This is `COGeoParquetLayer`'s `missingManifest: "plain"` path, and it is deliberately not
 * the manifest path with the manifest taken away. A co-geoparquet artifact is read by planning byte
 * ranges from its manifest and decoding the geometry column alone through hyparquet
 * (`hyparquet.ts`, and see its docstring for why the footer is never touched); none of that
 * applies here, because with no manifest there is nothing to plan FROM. What is left is the
 * thing every other GeoArrow tool already does:
 *
 *     parquet-wasm -> Arrow record batches -> @geoarrow/deck.gl-geoarrow
 *
 * so that is what this module is, and it is ~250 lines rather than a second copy of the
 * read stack. The previous implementation reached the same screen by synthesizing a
 * manifest from the Parquet footer and pushing it through `hyparquet.ts`'s
 * `plain: true` mode; that shared plumbing it had no use for (span planning, the leaf page
 * walk, the `FeatureBatch` intermediate, a 192 MiB decode cache holding every row group of
 * a file that is already fully drawn) and cost the two things a plain file most obviously
 * should have had: all of its columns, and the standard route's speed. Measured on
 * `viewer/data/plain_big.parquet` (19.1 MB, 101 row groups, 2M points), whole file, same
 * local server: 1,684 ms and geometry-only, versus 249 ms and the whole table here.
 *
 * ## What this path has, and what it does not
 *
 * It reads the file WHOLE -- every row group, every row, at one level (0) -- because that
 * is what a file with no LOD ladder and no Hilbert index means. There is no viewport
 * planning, so `budget`/`maxRanges` do nothing and `onPlan` never fires; the caller is
 * warned, with the file's size, before the download starts (`layers.ts`'s `_openPlain`).
 *
 * What it DOES keep is progressive rendering, which is the whole reason it yields per row
 * group rather than handing back one table: one {@link DrawableRowGroup} per row group, in
 * ARRIVAL order, so the layer's existing per-row-group sublayer path draws the first row
 * group while the rest are still downloading (5 ms to first batch on `plain_big`, versus
 * 249 ms for the last).
 *
 * Three things a manifest-backed read has are structurally absent here, and each is
 * documented where a caller would look for it:
 *
 *   - **`vertex_err` and `simplify`.** The `vertex_err` column's meaning comes from the
 *     manifest header (`vertex_err: {encoding: "log2x8"}`), which is what says the values
 *     are log2-quantised deviations this reader may threshold. A file with no manifest
 *     declares no quantisation, so a column that happens to be called `vertex_err` holds
 *     bytes whose scale nobody stated -- thresholding them would drop real geometry at a
 *     tolerance nobody chose. So plain mode never reads it, `part` is `null` (there is
 *     nothing to re-thin from), `verticesDrawn === verticesDecoded`, and the layer pins its
 *     threshold at 0.
 *   - **ETag pinning.** parquet-wasm owns its own fetches (object_store's HTTP backend,
 *     inside the wasm module), so there is no request for this package to attach `If-Match`
 *     to and no response header for it to compare. `stats().etagEnforcement` is therefore
 *     `"unpinned"` and `ready.etag` is `null`: an artifact overwritten mid-read would be
 *     read as a mix of versions, silently, and saying so is better than implying a pin that
 *     is not there. (A co-geoparquet artifact is pinned; this is one more reason to build one.)
 *   - **`columns`.** There is nothing to select: the table IS the file, so every column
 *     comes along and `COGeoParquetLayer`'s `columns` prop is ignored. That is a feature
 *     rather than a compromise -- an attribute column picker works on a plain file with no
 *     footer step at all, because {@link PlainSource.schema} answers from metadata already
 *     in hand.
 *
 * ## Why the reads are `{offset, limit}` and not `{rowGroups}`
 *
 * parquet-wasm's `ReaderOptions` advertises a `rowGroups` selector, and in 0.6.1 it is
 * silently IGNORED: `read({rowGroups: [1]})` on a 101-row-group file returns all 2,000,000
 * rows and downloads all 19.1 MB (verified against a request-logging server). Using it
 * would therefore have read the whole file once per row group. `offset`/`limit` ARE honoured
 * and arrow-rs prunes the row groups outside the selection, so a per-row-group
 * `{offset: rowStart, limit: rowCount}` reads exactly that row group: one range request
 * each, 1.00x the file in total, measured. `batchSize` is set to the row group's own row
 * count so each read yields exactly ONE record batch -- which is what a sublayer's `data`
 * prop wants, and what makes `(level, group)` name one Arrow object.
 *
 * ## parquet-wasm is an OPTIONAL peer dependency
 *
 * Same arrangement as `hyparquet.ts`, for the same reason and by the same mechanism: the
 * import below is static, but this whole MODULE is reached only through a dynamic
 * `import("./plain.js")` in `layers.ts`, on the plain path alone. A consumer who never
 * points the layer at a manifest-less file never loads it, and therefore never needs the
 * 5.5 MB wasm binary installed. In a browser the specifier resolves through the page's
 * import map (see `viewer/index.html`); the ESM build needs its wasm instantiated once,
 * which {@link initWasm} does, while the Node build instantiates synchronously at import
 * and exposes no init function -- both are handled.
 */
import { DataType, Field, RecordBatch, Schema, Struct, makeData, tableFromIPC } from "apache-arrow";
import type { Data } from "apache-arrow";
import initWasm, { ParquetFile } from "parquet-wasm";

import { DEFAULT_CONCURRENCY, limiter, probeObject } from "./buffer.js";
import type { FetchLike, FetchStats } from "./buffer.js";
import { createFetchStats } from "./buffer.js";
import { UnsupportedGeoParquetError } from "./layer-support.js";
import type { COGeoParquetColumn, COGeoParquetFetchStats, COGeoParquetSource } from "./layer-support.js";
import type { GeometryDepth, GeometryFamily } from "./geoarrow.js";
import type { Bbox } from "./query.js";
import type { DrawableRowGroup } from "./view-plan.js";

/**
 * The six GeoArrow encodings a GeoParquet `geo` metadata block can name, and what each one
 * means to this renderer: how deeply the column nests, the `ARROW:extension:name` a
 * deck.gl-geoarrow layer looks for, and which sublayer family draws it.
 *
 * The extension name is taken from the ENCODING and not derived from the depth, which is
 * the one thing a depth-keyed table gets wrong: `multipoint` nests exactly as deeply as
 * `linestring` (depth 1) and `multilinestring` as deeply as `polygon` (depth 2), so a
 * depth-derived name would tag a bag of points `geoarrow.linestring` and draw it as a path.
 * A co-geoparquet artifact never carries either encoding -- `co-geoparquet build` writes point / linestring /
 * polygon / multipolygon -- which is why `geoarrow.ts`'s depth-keyed table is enough there
 * and not here.
 */
const GEOARROW_ENCODINGS: ReadonlyMap<
  string,
  { readonly depth: GeometryDepth; readonly extensionName: string; readonly family: GeometryFamily }
> = new Map([
  ["point", { depth: 0, extensionName: "geoarrow.point", family: "Point" }],
  ["linestring", { depth: 1, extensionName: "geoarrow.linestring", family: "LineString" }],
  ["multipoint", { depth: 1, extensionName: "geoarrow.multipoint", family: "Point" }],
  ["polygon", { depth: 2, extensionName: "geoarrow.polygon", family: "Polygon" }],
  ["multilinestring", { depth: 2, extensionName: "geoarrow.multilinestring", family: "LineString" }],
  ["multipolygon", { depth: 3, extensionName: "geoarrow.multipolygon", family: "MultiPolygon" }],
] as const);

/** The shape of a GeoParquet `geo` metadata block, as far as this module reads it. */
export interface GeoMetadataBlock {
  readonly primary_column?: string | undefined;
  readonly columns?: Record<string, { readonly encoding?: string; readonly bbox?: unknown } | undefined> | undefined;
}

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
 *     `@geoarrow/deck.gl-geoarrow` has no WKB support anywhere in its stack (see
 *     `layer-support.ts`'s `assertRenderableEncoding` for the same finding on the manifest
 *     side), so this is a hard no rather than a slow path.
 *
 * Called before a single row group is fetched, which is the point: finding out that a 2 GB
 * file cannot be drawn after downloading it would be the worst possible order.
 */
export function plainGeometry(geo: GeoMetadataBlock | null, parquetUrl: string): PlainGeometry {
  if (geo === null || typeof geo !== "object") throw new UnsupportedGeoParquetError(parquetUrl, null);
  const column = geo.primary_column ?? "geometry";
  const encoding = geo.columns?.[column]?.encoding;
  const found = encoding === undefined ? undefined : GEOARROW_ENCODINGS.get(encoding.toLowerCase());
  if (found === undefined) throw new UnsupportedGeoParquetError(parquetUrl, encoding ?? null);
  return { column, encoding: encoding!.toLowerCase(), ...found };
}

/** `[west, south, east, north]` the file covers, from its `geo` metadata -- what frames it
 *  on load. `null` when it carries no readable bbox, in which case the caller should keep
 *  the camera where it is rather than guess. */
export function plainBbox(geo: GeoMetadataBlock | null, column: string): Bbox | null {
  const bbox = geo?.columns?.[column]?.bbox;
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((v) => Number.isFinite(v))) return null;
  const [west, south, east, north] = bbox as number[];
  // Non-null: length was just checked to be exactly 4.
  return [west!, south!, east!, north!];
}

/** What {@link PlainSource.ready} resolves to -- the {@link COGeoParquetSource} contract
 *  plus the two things only this path knows: which column the file calls its geometry, and
 *  which GeoArrow encoding it is in. */
export interface PlainReady {
  readonly depth: GeometryDepth;
  readonly bbox: Bbox | null;
  readonly byteLength: number;
  /** Always `null`: reads on this path are UNPINNED (see the module docstring). */
  readonly etag: null;
  readonly rowGroupRows: readonly number[];
  readonly source: "plain";
  readonly footerReason: string;
  /** parquet-wasm's `ParquetMetaData` is a wasm handle rather than a plain object, and is
   *  freed with this source, so it is deliberately not surfaced. `null` keeps the
   *  {@link COGeoParquetSource} shape without handing out a pointer. */
  readonly metadata: null;
  readonly geometryColumn: string;
  readonly encoding: string;
}

/** A manifest-less GeoParquet, open and ready to stream. Satisfies
 *  {@link COGeoParquetSource} -- so `COGeoParquetLayer` reports it through `onFetcher` and
 *  a HUD reads `ready`/`schema()`/`stats()` off it exactly as on the manifest path -- plus
 *  {@link stream}, which replaces `view-plan.ts`'s `streamViewPlan` on this path. */
export interface PlainSource extends COGeoParquetSource {
  readonly ready: Promise<PlainReady>;
  /**
   * Every row group of the file, as one drawable Arrow batch each, in ARRIVAL order.
   *
   * The same contract `streamViewPlan` has, so the layer's consumer loop is unchanged:
   * `level` is always 0, `group` is the row-group index, and the reads are dispatched up
   * front (gated by `concurrency`) rather than per pull, so a consumer that spends a frame
   * drawing between items never gates the network.
   *
   * `signal` cancels: no further read is issued, results already in flight are dropped and
   * their wasm tables freed, and the generator ENDS rather than throwing -- a superseded
   * view is expected, and the layer discards a stale generation's results anyway.
   */
  stream(signal?: AbortSignal): AsyncGenerator<DrawableRowGroup, void, void>;
}

export interface PlainSourceOptions {
  /** The Parquet file. Must serve HTTP Range requests; cross-origin it must also allow the
   *  `Range` header and expose `Content-Range` via CORS -- for parquet-wasm's own reads as
   *  well as this module's size probe. */
  readonly parquetUrl: string;
  /** Row-group reads in flight at once; defaults to `buffer.ts`'s
   *  {@link DEFAULT_CONCURRENCY}. Each is one range request. */
  readonly concurrency?: number;
  /** Used for the size probe only -- parquet-wasm's own fetches are inside the wasm module
   *  and cannot be redirected. Injectable for auth headers or a proxy; the probe is the one
   *  request this module makes itself. */
  readonly fetchImpl?: FetchLike;
}

/** The wasm instantiation, once per process. The ESM build's default export is an async
 *  init that fetches `parquet_wasm_bg.wasm` beside itself and is idempotent; the Node build
 *  instantiates at import time and its `default` is the CommonJS namespace object, which is
 *  not callable -- hence the `typeof` test rather than a build-specific import path. */
let wasmReady: Promise<unknown> | undefined;
function ensureWasm(): Promise<unknown> {
  return (wasmReady ??= typeof initWasm === "function"
    ? (initWasm as () => Promise<unknown>)()
    : Promise.resolve(null));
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
 * parquet-wasm 0.6 does NOT apply GeoParquet `geo` metadata to the Arrow schema it
 * produces: the geometry column comes back correctly shaped (`List<Struct<{x, y}>>` for a
 * linestring, verified) but with EMPTY field metadata, and
 * `@geoarrow/deck.gl-geoarrow`'s auto-inference finds a geometry column by exactly that
 * tag (`utils/utils.ts: findGeometryColumnIndex`). Untagged, every sublayer would draw
 * nothing and say nothing about why. So the tag is written here, from the file's own `geo`
 * encoding -- the same source deck.gl would have got it from had parquet-wasm applied it.
 *
 * Fields are rebuilt, the column data is not: this is O(columns) and copies no values.
 */
function tagGeometry(batch: RecordBatch, column: string, extensionName: string): RecordBatch {
  const fields = batch.schema.fields.map((field) => field.name !== column
    ? field
    : Field.new({
      name: field.name,
      type: field.type,
      nullable: field.nullable,
      metadata: new Map([...field.metadata, ["ARROW:extension:name", extensionName]]),
    }));
  const data = makeData({
    type: new Struct(fields),
    length: batch.numRows,
    children: batch.data.children,
  });
  return new RecordBatch(new Schema(fields, batch.schema.metadata), data);
}

/** One top-level column of the table, for a column picker. `type` is the ARROW type here
 *  (the Parquet physical type is not surfaced by parquet-wasm's metadata), and `nested` is
 *  what `geoarrow.ts`'s `buildRecordBatch` would refuse to carry as an attribute -- a
 *  GeoArrow geometry, a struct, a list, a map. */
function columnsOf(schema: Schema): COGeoParquetColumn[] {
  return schema.fields.map((field) => {
    const nested = DataType.isList(field.type) || DataType.isFixedSizeList(field.type) ||
      DataType.isStruct(field.type) || DataType.isMap(field.type) ||
      DataType.isUnion(field.type);
    return { name: field.name, type: String(field.type), nested };
  });
}

/**
 * Open a manifest-less GeoParquet file for reading.
 *
 * Returns immediately; `ready` resolves once the file has been sized, its Parquet metadata
 * read (by parquet-wasm, over ranges) and its `geo` metadata checked -- and REJECTS, before
 * any row group is fetched, if the geometry is something these layers cannot draw.
 *
 * `COGeoParquetLayer`'s `missingManifest: "plain"` is the intended caller; the whole-file
 * warning lives there, with the size this `ready` reports.
 */
export function openPlainParquet(options: PlainSourceOptions): PlainSource {
  const { parquetUrl, concurrency = DEFAULT_CONCURRENCY, fetchImpl } = options;

  /** Unpinned by construction: `createFetchStats(null)` sets `etagEnforcement` to
   *  `"unpinned"`, which is the honest answer here (module docstring). */
  const stats: FetchStats = createFetchStats(null);
  const gate = limiter(concurrency);

  let disposed = false;
  /** Row-group reads in flight, so {@link dispose} can free the wasm file handle only once
   *  nothing is reading through it -- freeing it under a live read is a wasm trap, not an
   *  exception. */
  let inflight = 0;
  /** Row groups the file turned out to have, for `stats().coalescedSpans` -- one read per
   *  row group, and one range request per read. `0` until `ready` resolves. */
  let spanCount = 0;
  let file: ParquetFile | undefined;
  const freeIfIdle = (): void => {
    if (!disposed || inflight > 0 || file === undefined) return;
    file.free();
    file = undefined;
  };

  const opened = (async (): Promise<{
    ready: PlainReady;
    parquet: ParquetFile;
    rowStarts: readonly number[];
    geometry: PlainGeometry;
    schema: Schema;
    compressedBytes: readonly number[];
  }> => {
    // The size probe is this module's own single request, and it comes first: it is what
    // the whole-file warning quotes, and a URL that cannot be sized fails here with a
    // message naming the URL rather than inside wasm.
    const pin = await probeObject(parquetUrl, fetchImpl === undefined ? {} : { fetchImpl });
    await ensureWasm();
    const parquet = await ParquetFile.fromUrl(parquetUrl);
    if (disposed) {
      parquet.free();
      throw new Error("plain: the source was disposed before it finished opening");
    }
    file = parquet;
    const metadata = parquet.metadata();
    let geo: GeoMetadataBlock | null = null;
    try {
      const raw = metadata.fileMetadata().keyValueMetadata().get("geo");
      geo = raw === undefined ? null : (JSON.parse(raw) as GeoMetadataBlock);
    } catch {
      // Absent, or present and unparseable: both are "this file does not say", which
      // `plainGeometry` turns into the no-`geo` refusal.
      geo = null;
    }
    // Before any row group is fetched -- a WKB or non-geo file cannot be drawn at all.
    const geometry = plainGeometry(geo, parquetUrl);

    const groups = metadata.numRowGroups();
    const rowGroupRows: number[] = [];
    const rowStarts: number[] = [];
    const compressedBytes: number[] = [];
    let at = 0;
    for (let i = 0; i < groups; i++) {
      const group = metadata.rowGroup(i);
      const rows = Number(group.numRows());
      rowStarts.push(at);
      rowGroupRows.push(rows);
      compressedBytes.push(Number(group.compressedSize()));
      at += rows;
    }

    spanCount = groups;

    // A zero-row read: the whole Arrow schema, for `schema()` and for the geometry tag, at
    // the cost of no bytes at all (measured -- the metadata parquet-wasm has already read
    // is enough). Done here rather than lazily so a column picker needs no separate step.
    const schema = tableFromIPC((await parquet.read({ limit: 0 })).intoIPCStream()).schema;

    return {
      ready: {
        depth: geometry.depth,
        bbox: plainBbox(geo, geometry.column),
        byteLength: pin.byteLength,
        etag: null,
        rowGroupRows,
        source: "plain",
        footerReason:
          "this file has no companion manifest, so it is being read as ordinary GeoParquet " +
          "through parquet-wasm: the file's own metadata is the only source of row-group " +
          "offsets, and every row group is read",
        metadata: null,
        geometryColumn: geometry.column,
        encoding: geometry.encoding,
      },
      parquet,
      rowStarts,
      geometry,
      schema,
      compressedBytes,
    };
  })();
  // A `ready` nobody awaits (a layer torn down before its first load) must not become an
  // unhandled rejection; every real consumer still sees the failure through its own await.
  opened.catch(() => { /* reported to whoever awaits `ready`, `schema()` or `stream()` */ });

  /** One row group, read and tagged. Not memoized: plain mode reads the file once and the
   *  layer keeps every batch it drew (`state.rowGroups`), so a decode cache on top would
   *  hold a second copy of a file that is already entirely in memory. */
  const readGroup = async (
    group: number,
    open: Awaited<typeof opened>,
    signal?: AbortSignal,
  ): Promise<DrawableRowGroup | null> => {
    // Non-null: `group` indexes the arrays `opened` built from the same row-group count.
    const rows = open.ready.rowGroupRows[group]!;
    const offset = open.rowStarts[group]!;
    stats.requests += 1;
    stats.bytes += open.compressedBytes[group]!;
    stats.inflight += 1;
    stats.peakInflight = Math.max(stats.peakInflight, stats.inflight);
    inflight += 1;
    let table: Awaited<ReturnType<ParquetFile["read"]>> | undefined;
    try {
      // `batchSize: rows` so the read yields exactly ONE record batch -- see the module
      // docstring on why the selection is `{offset, limit}` and not `{rowGroups}`.
      table = await open.parquet.read({ offset, limit: rows, batchSize: Math.max(1, rows) });
      if (signal?.aborted || disposed) {
        table.free();
        stats.aborted += 1;
        return null;
      }
      // `intoIPCStream` consumes the wasm table (wasm-bindgen takes `self` by value), so
      // it must not be `free()`d afterwards -- doing so traps with "null pointer passed to
      // rust".
      const decoded = tableFromIPC(table.intoIPCStream());
      table = undefined;
      stats.completed += 1;
      // Exactly one batch, by construction (`batchSize` is the row group's own row count)
      // -- and `stream` never calls this for a row group with no rows, which is the only
      // way `batches` could be empty.
      const first = decoded.batches[0];
      if (first === undefined) {
        throw new Error(
          `plain: parquet-wasm returned no record batch for row group ${group} ` +
            `(${rows} rows) of ${parquetUrl}`);
      }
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
        // No manifest, so no declared `vertex_err` quantisation and nothing to thin --
        // see the module docstring.
        part: null,
        verticesDecoded: vertices,
        verticesDrawn: vertices,
      };
    } catch (e) {
      table?.free();
      stats.failed += 1;
      throw e;
    } finally {
      stats.inflight -= 1;
      inflight -= 1;
      freeIfIdle();
    }
  };

  async function* stream(signal?: AbortSignal): AsyncGenerator<DrawableRowGroup, void, void> {
    const open = await opened;
    const groups = open.ready.rowGroupRows.length;
    if (groups === 0 || signal?.aborted) return;

    // A row group with no rows is pathological but legal, and there is nothing to draw for
    // one -- reading it would only ask parquet-wasm for an empty batch.
    const wanted: number[] = [];
    for (let group = 0; group < groups; group++) {
      // Non-null: `group` indexes the array its own length came from.
      if (open.ready.rowGroupRows[group]! > 0) wanted.push(group);
    }
    if (wanted.length === 0) return;

    const queue: DrawableRowGroup[] = [];
    let outstanding = wanted.length;
    let failure: { readonly error: unknown } | undefined;
    let wake: (() => void) | undefined;
    const notify = (): void => {
      const resume = wake;
      wake = undefined;
      resume?.();
    };
    const onAbort = (): void => { notify(); };
    signal?.addEventListener("abort", onAbort);

    try {
      // Dispatched up front and handed out FIFO, exactly as `view-plan.ts`'s `streamParts`
      // does and for the same reason: an async generator is pull-driven, so issuing the
      // reads per pull would serialise a 101-row-group file behind the consumer's own
      // render loop. `gate` is what bounds the concurrency instead.
      for (const group of wanted) {
        void gate(async () => {
          // Checked at ISSUE time, not only at dispatch: the whole value of the gate is
          // that a read whose plan has been superseded is never issued at all.
          if (signal?.aborted || disposed) return null;
          return readGroup(group, open, signal);
        }).then((item) => {
          if (item !== null) queue.push(item);
        }, (error: unknown) => {
          if (failure === undefined && !(signal?.aborted ?? false)) failure = { error };
        }).finally(() => {
          outstanding -= 1;
          notify();
        });
      }

      for (;;) {
        // An abort ENDS the stream rather than throwing: unlike a manifest-backed plan
        // there is nothing partial to distinguish from a failure -- the file is read once,
        // and a cancelled read is simply one the layer will not draw.
        if (signal?.aborted || disposed) return;
        if (failure !== undefined) throw failure.error;
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (outstanding === 0) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      // Also runs when the consumer abandons the stream early (a `break`, or a layer that
      // went away): the listener must not outlive the generator.
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    ready: opened.then((o) => o.ready),
    stream,
    schema: async () => columnsOf((await opened).schema),
    stats: (): COGeoParquetFetchStats => ({
      ...stats,
      // No decode cache on this path: the layer holds the Arrow batches it drew, and a
      // second copy of an already-resident file would buy nothing.
      cachedRowGroups: 0,
      cacheBytes: 0,
      cacheEvicted: 0,
      // One read per row group, and each read is one range request -- so `requests` should
      // stay at exactly this figure for a completed read.
      coalescedSpans: spanCount,
      source: "plain",
      manifestUrl: null,
      // parquet-wasm reads the file's footer itself, inside the wasm module, so those bytes
      // are not observable here. Reported as 0 rather than guessed at; the `source` says
      // plainly that this is not a footer-free read.
      footerBytes: 0,
    }),
    /**
     * Stop reading and release the wasm file handle.
     *
     * Two things it deliberately does NOT do, both because parquet-wasm owns its fetches.
     * It cannot CANCEL a read already in flight -- there is no signal to pass into
     * object_store -- so reads issued before this call run to completion and their results
     * are dropped (`stats().aborted` counts them); only reads still queued behind the
     * concurrency gate are actually never issued. And it does not free the wasm handle
     * immediately when a read is still using it: freeing a `ParquetFile` under a live read
     * TRAPS the wasm module ("RuntimeError: unreachable", reproduced directly), which is an
     * uncatchable async exception rather than an error, so the free is deferred to whenever
     * the last read settles.
     */
    dispose() {
      disposed = true;
      freeIfIdle();
    },
  };
}
