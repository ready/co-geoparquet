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
 *     probeObject            -- true byte length + the ETag every later read is pinned to
 *     planManifestGeometry   -- the Parquet metadata SYNTHESIZED from a 0.2 manifest, so the
 *                               footer is never read (see below)
 *     splitGeometrySpan      -- the page-header walk that finds the x/y leaf boundary
 *     parquetMetadataAsync   -- the footer, on the UNWRAPPED buffer, only where still needed
 *     spanBuffer / coalescedBuffer over evictingCache(rangeBuffer(...))  -- see buffer.ts
 *     parquetRead            -- one call per row group, `rowStart`/`rowEnd` = its own bounds
 *     rowsToFeatureBatch     -- hyparquet's nested JS values -> geoarrow.ts's flat arrays
 *     createDecodeCache      -- the byte-bounded per-row-group decode cache
 *
 * ## Footer-free geometry reads
 *
 * The footer used to be the source of every byte offset this module read, which meant a
 * viewer downloaded and thrift-parsed it before the first pixel: 10.40 MB for ca-buildings,
 * 3.42 MB for ca-segments -- while the manifest that exists precisely to avoid that read sat
 * in memory carrying every range the read would use. Measured over S3 on the same bytes read
 * both ways, that footer is the difference between first pixels at 699 ms / 10.61 MB and at
 * 137 ms / 218 KB.
 *
 * Manifest layout 0.2 closes the gap. It records the geometry column group's single byte
 * range per row group (`manifest.ts`'s `geometrySpan`) plus the handful of Parquet-internal
 * facts hyparquet's decoder actually asks for: the leaf chunks' `num_values`, the geometry
 * column's schema subtree (`parquet_schema`), and the compression `codec`.
 * {@link planManifestGeometry} assembles those into a `FileMetaData` hyparquet cannot tell
 * from a parsed footer, and `ready` resolves depth and bbox from the header's
 * `geometry_types`/`bbox` -- so opening an artifact costs ONE one-byte probe.
 *
 * The one fact 0.2 deliberately does not record is where GeoArrow's `x` leaf ends and `y`
 * begins inside that single range: it is one fetch either way, and Parquet page headers are
 * self-describing, so {@link splitGeometrySpan} walks them out of bytes the read was going
 * to fetch regardless. That walk needs a thrift-compact reader, and hyparquet exports its
 * own (`hyparquet/src/thrift.js`, reachable through the package's `"./src/*.js"` exports
 * entry in Node and mappable to jsdelivr's raw file in a browser -- it imports nothing, so
 * both work), which is why there is no vendored copy of it here.
 *
 * A 0.1 manifest -- every S3 artifact until it is rebuilt -- has none of those keys, so the
 * footer path stays exactly as it was, chosen per artifact and reported as
 * `stats().source` / `ready.footerReason` rather than silently.
 */
import { parquetMetadataAsync, parquetRead } from "hyparquet";
import { deserializeTCompactProtocol } from "hyparquet/src/thrift.js";
import type {
  AsyncBuffer as HyparquetAsyncBuffer,
  ColumnChunk,
  CompressionCodec,
  FileMetaData,
  ParquetType,
  RowGroup,
  SchemaElement,
} from "hyparquet";
import { compressors } from "hyparquet-compressors";

import {
  DEFAULT_CONCURRENCY,
  DEFAULT_RUN_BYTES,
  coalescedBuffer,
  createFetchStats,
  evictingCache,
  planSpansFromRanges,
  probeObject,
  rangeBuffer,
  spanBuffer,
} from "./buffer.js";
import type {
  AsyncBuffer,
  CoalescedBuffer,
  EtagEnforcement,
  FetchLike,
  FetchStats,
  IfMatchMode,
  Span,
} from "./buffer.js";
import { UnsupportedGeoParquetError } from "./layer-support.js";
import type { COGeoParquetColumn, COGeoParquetFetchStats, GeometrySource } from "./layer-support.js";
import { geometrySpan, requireField, vertexErrSpan } from "./manifest.js";
import type { Manifest, ParquetSchemaElement } from "./manifest.js";
import type { AttributeColumn, FeatureBatch, GeometryDepth } from "./geoarrow.js";
import type { Bbox } from "./query.js";
import type { RowGroupFetcher } from "./view-plan.js";

/** The columns this package's pipeline can carry on the FOOTER path: `geometry`, which
 *  every artifact has, and `lod_level`, which is OPTIONAL -- cogp writes it only when built
 *  with `lod_column=True` / `--lod-column` (docs/FORMAT.md "Output encoding"). Attribute
 *  columns a caller asked for come after these.
 *
 *  Narrowed per file by {@link readableDefaultColumns}: naming a column the file does not
 *  declare makes `parquetRead` throw, and nothing here needs `lod_level` anyway -- see
 *  below. Shared with the coalescing planner, which computes byte spans for exactly the
 *  columns `parquetRead` will select; if the two lists drifted, every read would fall
 *  outside its planned span and pass through uncoalesced (correct, just one request per
 *  column chunk instead of one per row group), so they are one list.
 *
 *  The footer-free path reads `geometry` ALONE, whether or not the file has the column:
 *  `lod_level` is not addressable from the manifest (0.2's geometry range deliberately
 *  excludes it) and does not need to be, because a row group never straddles LOD levels --
 *  the level a row group belongs to is the layer it was found in, which `RowGroupFetcher`
 *  is handed on every call. That is also why an absent `lod_level` costs a reader nothing:
 *  the level it would have carried is the one thing the manifest already says. */
export const DEFAULT_COLUMNS: readonly string[] = ["geometry", "lod_level"];

/** {@link DEFAULT_COLUMNS}, minus any this file does not declare -- in practice
 *  `lod_level` on an artifact built without it, which is every artifact built by default
 *  since the column became opt-in. */
export function readableDefaultColumns(metadata: FileMetaData): readonly string[] {
  const present = new Set(parquetColumns(metadata).map((c) => c.name));
  return DEFAULT_COLUMNS.filter((name) => present.has(name));
}

// ---- hyparquet -> FeatureBatch adapter -----------------------------------------------

/** How to read one `parquetRead` row array -- i.e. which of the requested `columns` is
 *  which. See {@link rowsToFeatureBatch}. */
export interface RowsToBatchOptions {
  /** The `columns` array that was passed to `parquetRead`, in that order; defaults to
   *  {@link DEFAULT_COLUMNS}. `"geometry"` is the geometry column, `"lod_level"` (if
   *  present -- it is an opt-in column) the LOD column, and every other entry becomes a
   *  `FeatureBatch` attribute. */
  readonly columns?: readonly string[];
  /** The LOD level of the row group being decoded, used when `columns` does not include
   *  `"lod_level"` -- the footer-free path, where the column is not addressable from the
   *  manifest, and any read of an artifact written without the column at all. Either way
   *  every row of the row group is at this level by construction, so filling it from here
   *  is not a fallback but the same answer the column would have given. */
  readonly level?: number;
  /** Which of `columns` carries the geometry; defaults to `"geometry"`, which is what cogp
   *  writes and what GeoParquet's `primary_column` defaults to. Configurable for the plain
   *  path, where the file was not written by cogp and its `geo` metadata may name any column
   *  it likes -- every OTHER requested column still becomes an attribute, so the name has to
   *  be known rather than assumed. */
  readonly geometryColumn?: string;
  /**
   * Which of `columns` carries the optional `vertex_err` column, if the read asked for one.
   * Defaults to none, i.e. the batch gets no `vertexErr`.
   *
   * Not folded into the attribute handling below, deliberately: an attribute is one value
   * per FEATURE and rides straight through to a deck.gl accessor, while this is one value
   * per VERTEX and is flattened into an array aligned with `x`/`y`, which is a different
   * shape and a different consumer ({@link simplifyBatch}).
   */
  readonly vertexErrColumn?: string | null;
}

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
 * `rows` is hyparquet's default `rowFormat: "array"` output, ordered by the `columns` array
 * that was requested. Which column sits where is therefore a property of the READ, not of
 * this module, and there are now three shapes of it: `[geometry, lod_level]` (the footer
 * path, {@link DEFAULT_COLUMNS}), `[geometry]` (footer-free), and either of those plus the
 * caller's attribute columns. Hence {@link RowsToBatchOptions} rather than a fixed
 * destructure -- every column past the two known ones is carried through as an attribute.
 */
export function rowsToFeatureBatch(
  rows: readonly unknown[][],
  depth: GeometryDepth,
  {
    columns = DEFAULT_COLUMNS, level = 0, geometryColumn = "geometry",
    vertexErrColumn = null,
  }: RowsToBatchOptions = {},
): FeatureBatch {
  const geometryAt = columns.indexOf(geometryColumn);
  if (geometryAt < 0) {
    throw new Error(
      `hyparquet: a read whose columns are [${columns.join(", ")}] carries no ` +
        `${JSON.stringify(geometryColumn)} column, so there is nothing to build a FeatureBatch from`,
    );
  }
  const lodLevelAt = columns.indexOf("lod_level");
  const vertexErrAt = vertexErrColumn === null ? -1 : columns.indexOf(vertexErrColumn);
  const attributeAt: [string, number][] = [];
  columns.forEach((name, at) => {
    if (at !== geometryAt && at !== lodLevelAt && at !== vertexErrAt) attributeAt.push([name, at]);
  });

  const lodLevel = new Uint8Array(rows.length);
  // One value per vertex, in the geometry's own leaf-vertex order -- which is the order the
  // recursion below pushes into `xs`/`ys`, so the two stay aligned with no extra structure
  // (docs/FORMAT.md's "Alignment"). hyparquet decodes `list<uint8>` to a plain JS array per
  // row, so this is one flatten, not a nested walk.
  const errs: number[] | undefined = vertexErrAt < 0 ? undefined : [];
  const offsets: number[][] = Array.from({ length: depth }, () => [0]);
  const xs: number[] = [];
  const ys: number[] = [];
  const attributeValues = attributeAt.map(() => new Array<unknown>(rows.length));
  function recurse(node: unknown, atLevel: number): void {
    if (atLevel === depth) {
      const point = node as { x: number; y: number };
      xs.push(point.x);
      ys.push(point.y);
      return;
    }
    for (const child of node as Iterable<unknown>) recurse(child, atLevel + 1);
    // Non-null: `offsets` has one entry per level below `depth`, and `atLevel < depth` here.
    const count = atLevel + 1 === depth ? xs.length : offsets[atLevel + 1]!.length - 1;
    offsets[atLevel]!.push(count);
  }
  for (let i = 0; i < rows.length; i++) {
    // Non-null: `i` indexes `rows` directly.
    const row = rows[i]!;
    lodLevel[i] = lodLevelAt < 0 ? level : Number(row[lodLevelAt]);
    const before = xs.length;
    recurse(row[geometryAt], 0);
    if (errs !== undefined) {
      const list = row[vertexErrAt];
      // A row whose list length disagrees with its geometry's vertex count would silently
      // shift every LATER row's errors onto the wrong vertices -- the whole column is one
      // flat array keyed by position. Loud is the only safe answer.
      const values = list == null ? [] : (list as ArrayLike<number>);
      if (values.length !== xs.length - before) {
        throw new Error(
          `hyparquet: row ${i} has ${values.length} vertex_err values for ` +
            `${xs.length - before} vertices. The column is aligned by POSITION, so a ` +
            "mismatch would put every later row's errors on the wrong vertices -- this " +
            "artifact's vertex_err column does not describe its geometry.",
        );
      }
      for (let v = 0; v < values.length; v++) errs.push(Number(values[v]));
    }
    for (let k = 0; k < attributeAt.length; k++) {
      attributeValues[k]![i] = row[attributeAt[k]![1]];
    }
  }
  const attributes: Map<string, AttributeColumn> | undefined = attributeAt.length === 0
    ? undefined
    : new Map(attributeAt.map(([name], k) => [name, attributeValues[k]!] as const));
  return {
    lodLevel,
    x: Float64Array.from(xs),
    y: Float64Array.from(ys),
    offsets: offsets.map((a) => Int32Array.from(a)),
    ...(attributes === undefined ? {} : { attributes }),
    ...(errs === undefined ? {} : { vertexErr: Uint8Array.from(errs) }),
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

/**
 * Which column carries the geometry of a PLAIN GeoParquet file, and how deeply it nests --
 * or a {@link UnsupportedGeoParquetError} saying why the file cannot be drawn.
 *
 * The plain path (`COGeoParquetLayer`'s `missingManifest: "plain"`) has no manifest to
 * consult, so the file's own `geo` metadata is the only thing that can answer either
 * question, and unlike {@link depthFromParquet} -- whose `undefined` means "the file does
 * not say, fall back to the configured `depth`" -- there is nothing to fall back TO here:
 * a plain file was not built for this reader and nobody configured anything about it. So
 * this throws instead of returning `undefined`, with the two cases separated because they
 * need different fixes:
 *
 *   - no readable `geo` metadata: the file may not be GeoParquet at all;
 *   - a `geo` encoding that is not one of the six GeoArrow ones -- in practice `wkb`, which
 *     is GeoParquet's own default and therefore what most files in the wild carry. These
 *     layers have no WKB support anywhere in their stack (see
 *     `layer-support.ts#assertRenderableEncoding` for the same finding on the manifest
 *     side), so this is a hard no rather than a slow path.
 *
 * The column NAME matters as much as the depth: `primary_column` is `"geometry"` by
 * GeoParquet convention and in every cogp artifact, but a plain file may call it anything,
 * and both the `parquetRead` column list and {@link rowsToFeatureBatch}'s attribute
 * splitting need the real name.
 */
export function plainGeometry(
  metadata: GeoCarryingMetadata,
  parquetUrl: string,
): { readonly column: string; readonly depth: GeometryDepth } {
  const geo = geoMetadata(metadata);
  if (geo === null) throw new UnsupportedGeoParquetError(parquetUrl, null);
  const column = geo.primary_column ?? "geometry";
  const encoding = geo.columns?.[column]?.encoding;
  const depth = encoding === undefined ? undefined : GEOARROW_DEPTH[encoding.toLowerCase()];
  if (depth === undefined) throw new UnsupportedGeoParquetError(parquetUrl, encoding ?? null);
  return { column, depth };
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

/** The top-level columns a Parquet file carries, from its footer -- what a UI offering a
 *  column picker needs, and the only reason the footer is still read for a 0.2 artifact
 *  (lazily, and only if something asks). Group columns (a GeoArrow geometry, a struct, a
 *  list) report `nested: true` and no physical type. */
export function parquetColumns(metadata: FileMetaData): COGeoParquetColumn[] {
  const schema = metadata.schema;
  const out: COGeoParquetColumn[] = [];
  let at = 1; // index 0 is the root element
  const rootChildren = schema[0]?.num_children ?? 0;
  for (let c = 0; c < rootChildren && at < schema.length; c++) {
    const size = schemaSubtreeSize(schema, at);
    const element = schema[at]!;
    const nested = (element.num_children ?? 0) > 0;
    out.push({
      name: element.name,
      nested,
      // A group column's "type" is meaningless; a leaf's is its physical Parquet type.
      ...(nested || element.type === undefined ? {} : { type: element.type }),
    });
    at += size;
  }
  return out;
}

// ---- the Parquet metadata a 0.2 manifest replaces the footer with ----------------------

/**
 * GeoArrow list-nesting depth per GeoJSON-style geometry type name, as manifest layout
 * 0.2's `header.geometry_types` carries them. Same depths as {@link GEOARROW_DEPTH}, keyed
 * by the other of the two naming conventions this format touches: `geo` metadata says
 * `"multipolygon"`, a manifest header says `"MultiPolygon"`.
 */
const DEPTH_BY_GEOMETRY_TYPE: Readonly<Record<string, GeometryDepth>> = {
  point: 0,
  multipoint: 1, linestring: 1,
  multilinestring: 2, polygon: 2,
  multipolygon: 3,
};

/** GeoArrow nesting depth implied by a manifest header's `geometry_types`, or `undefined`
 *  when it says nothing this reader recognises (an absent key, an empty list, or a type
 *  these layers cannot render such as `GeometryCollection`). A list naming several types
 *  takes the deepest, since the column has to be nested deeply enough for all of them. */
export function depthForGeometryTypes(types: readonly string[] | undefined): GeometryDepth | undefined {
  if (types === undefined) return undefined;
  let deepest: GeometryDepth | undefined;
  for (const type of types) {
    const depth = DEPTH_BY_GEOMETRY_TYPE[type.toLowerCase()];
    if (depth === undefined) continue;
    if (deepest === undefined || depth > deepest) deepest = depth;
  }
  return deepest;
}

/** Size in elements of the depth-first subtree rooted at `i`. A Parquet schema is a
 *  flattened depth-first tree in which a group element is followed immediately by its
 *  `num_children` subtrees, so this is the only way to find where one column ends. */
function schemaSubtreeSize(schema: readonly { readonly num_children?: number }[], i: number): number {
  const children = schema[i]?.num_children ?? 0;
  let size = 1;
  for (let c = 0; c < children; c++) size += schemaSubtreeSize(schema, i + size);
  return size;
}

/** One leaf of a schema subtree: its full `path_in_schema` and its physical type, plus how
 *  many REPEATED ancestors it has -- which IS the GeoArrow nesting depth (Point 0,
 *  LineString 1, Polygon 2, MultiPolygon 3), read off the physical layout rather than
 *  taken on trust from a header key. */
interface SchemaLeaf {
  readonly path: string[];
  readonly type: string;
  readonly repeated: number;
}

/** Every leaf of `elements` (a depth-first schema subtree), in order. */
function schemaLeaves(elements: readonly ParquetSchemaElement[]): SchemaLeaf[] {
  const leaves: SchemaLeaf[] = [];
  const walk = (at: number, prefix: readonly string[], repeated: number): number => {
    const element = elements[at];
    if (element === undefined) return at + 1;
    const path = [...prefix, element.name];
    const nextRepeated = repeated + (element.repetition_type === "REPEATED" ? 1 : 0);
    const children = element.num_children ?? 0;
    if (children === 0) {
      if (element.type !== undefined) leaves.push({ path, type: element.type, repeated });
      return at + 1;
    }
    let next = at + 1;
    for (let c = 0; c < children; c++) next = walk(next, path, nextRepeated);
    return next;
  };
  let at = 0;
  while (at < elements.length) at = walk(at, [], 0);
  return leaves;
}

/** Every top-level element of a depth-first schema subtree (i.e. the columns it declares). */
function schemaTopLevel(elements: readonly ParquetSchemaElement[]): ParquetSchemaElement[] {
  const out: ParquetSchemaElement[] = [];
  for (let at = 0; at < elements.length; at += schemaSubtreeSize(elements, at)) {
    out.push(elements[at]!);
  }
  return out;
}

/** The immediate children of the element at index 0 of a depth-first schema list. */
function schemaChildren(elements: readonly ParquetSchemaElement[]): ParquetSchemaElement[] {
  const out: ParquetSchemaElement[] = [];
  let at = 1;
  const children = elements[0]?.num_children ?? 0;
  for (let c = 0; c < children && at < elements.length; c++) {
    out.push(elements[at]!);
    at += schemaSubtreeSize(elements, at);
  }
  return out;
}

/** How a manifest's `parquet_schema` was read: the columns it declares, and the full
 *  element list to hand hyparquet (which always needs a root element at index 0). */
interface InterpretedSchema {
  readonly schema: readonly ParquetSchemaElement[];
  readonly columns: readonly ParquetSchemaElement[];
}

/**
 * Decide whether a manifest's `parquet_schema` already carries the Parquet file's ROOT
 * element, and produce the element list hyparquet wants either way.
 *
 * 0.2 describes the key as "the geometry column's Parquet schema subtree", and a producer
 * copying that subtree verbatim out of the footer reasonably keeps the root ahead of it --
 * pyarrow's footer has one, named `schema`, and it is element 0 of the file's schema list.
 * cogp's writer does exactly that. A producer that copies only the geometry column's own
 * subtree is equally within the description. Both are accepted, because guessing wrong is
 * not subtle: hyparquet's `getSchemaPath` starts at element 0 and follows `num_children`,
 * so reading a rooted list as rootless makes the root itself look like the geometry column
 * and `columns: ["geometry"]` then fails validation outright.
 *
 * The two readings are scored rather than sniffed by name alone: a list whose columns
 * include one called `geometry` (what GeoParquet's `primary_column` defaults to, and what
 * every cogp artifact uses) is the right reading; failing that, the reading that declares
 * exactly ONE column carrying leaves is preferred, since `parquet_schema` describes one
 * column; and a remaining tie goes to the rooted reading when element 0 is named `schema`,
 * Parquet's own convention for the root.
 */
function interpretSchema(elements: readonly ParquetSchemaElement[]): InterpretedSchema {
  const first = elements[0];
  const asForest: InterpretedSchema = {
    schema: [
      { name: "schema", repetition_type: "REQUIRED", num_children: schemaTopLevel(elements).length },
      ...elements,
    ],
    columns: schemaTopLevel(elements),
  };
  const rootedColumns = (first?.num_children ?? 0) > 0 ? schemaChildren(elements) : [];
  if (rootedColumns.length === 0) return asForest;
  const asRooted: InterpretedSchema = { schema: elements, columns: rootedColumns };

  const score = (candidate: InterpretedSchema): number => {
    if (candidate.columns.some((c) => c.name === "geometry")) return 3;
    const withLeaves = candidate.columns.filter(
      (c) => c.type !== undefined || (c.num_children ?? 0) > 0,
    );
    return withLeaves.length === 1 ? 2 : 1;
  };
  const rooted = score(asRooted);
  const forest = score(asForest);
  if (rooted !== forest) return rooted > forest ? asRooted : asForest;
  return first?.name === "schema" ? asRooted : asForest;
}

/** The `vertex_err` column's name and the one quantisation this reader understands
 *  (docs/FORMAT.md: "A reader that does not recognise the `encoding` string must not
 *  interpret the column"). */
export const VERTEX_ERR_COLUMN = "vertex_err";
export const VERTEX_ERR_ENCODING = "log2x8";

/**
 * Whether a manifest header declares a `vertex_err` column THIS reader can decode.
 *
 * Two ways to say no, and they are not the same: an artifact built without the column has
 * no key at all (the common case, and a plain no-op), while an artifact written by a later
 * cogp with a different quantisation has a key naming an `encoding` string this build has
 * never heard of -- and thresholding those values against a `log2x8` code would drop real
 * geometry at a scale nobody chose. Both answer `false`; only the second is worth a
 * reader's attention, and neither is worth failing over, since un-thinned geometry is
 * always a correct answer.
 */
export function readableVertexErr(header: Manifest["header"]): boolean {
  const declared = header.vertex_err;
  if (declared === null || typeof declared !== "object") return false;
  return (declared as { encoding?: unknown }).encoding === VERTEX_ERR_ENCODING;
}

/**
 * The Parquet schema subtree for `vertex_err: list<uint8>`, synthesized from the GEOMETRY
 * subtree in the same manifest header.
 *
 * 0.2's `parquet_schema` declares the geometry column alone -- deliberately, so those ~300
 * bytes do not grow with every optional column (docs/FORMAT.md's "`vertex_err`" is explicit
 * that this is the trade). But hyparquet assembles a `list<...>` from the schema TREE:
 * `schema.js#getSchemaPath` walks `num_children`, and `rowgroup.js#assembleAsync` reads the
 * repetition types to decide where one row's list ends. So the column's bytes are
 * addressable from the manifest while its shape is not, and the shape has to come from
 * somewhere.
 *
 * It comes from the geometry subtree in the same header, not from a hardcoded template.
 * Both columns are written by one pyarrow call in one writer, so the list-level NAMES
 * (`list`/`element`, versus the older `array`/`item` some writers emit) and the
 * OPTIONAL/REPEATED/REQUIRED pattern are whatever that writer uses -- and mirroring them is
 * how this stays right for a file this reader has never seen, rather than right for the
 * files it was tested against. Only the leaf differs, and only in ways the format fixes:
 * INT32 physical with a UINT_8 converted type and the matching `INTEGER(8, unsigned)`
 * logical type, which is how `uint8` is spelled in Parquet.
 *
 * Returns `undefined` when the geometry subtree does not have the two levels this pattern
 * needs to be read off (a Point artifact, whose geometry is a bare struct with no list at
 * all -- and which never carries the column anyway, since a point is its own geometry).
 */
function synthesizeVertexErrSubtree(
  geometryColumn: ParquetSchemaElement,
  geometryChildren: readonly ParquetSchemaElement[],
): ParquetSchemaElement[] | undefined {
  // The geometry column's own first two levels: `optional group geometry (List)` then
  // `repeated group list`. A depth-0 (Point) geometry has neither.
  const listLevel = geometryChildren[0];
  if (listLevel === undefined || (geometryColumn.num_children ?? 0) === 0) return undefined;
  const elementName = geometryChildren[1]?.name ?? "element";
  return [
    {
      name: VERTEX_ERR_COLUMN,
      repetition_type: geometryColumn.repetition_type ?? "OPTIONAL",
      num_children: 1,
      ...(geometryColumn.converted_type === undefined
        ? {} : { converted_type: geometryColumn.converted_type }),
      ...(geometryColumn.logical_type === undefined
        ? {} : { logical_type: geometryColumn.logical_type }),
    },
    {
      name: listLevel.name,
      repetition_type: listLevel.repetition_type ?? "REPEATED",
      num_children: 1,
    },
    {
      name: elementName,
      // `uint8` in Parquet is a physical INT32 narrowed by its converted/logical type; both
      // are written, because hyparquet's own decode reads `converted_type` and a future one
      // may prefer the logical form.
      type: "INT32",
      repetition_type: "REQUIRED",
      converted_type: "UINT_8",
      logical_type: { type: "INTEGER", bitWidth: 8, isSigned: false },
    },
  ];
}

const PARQUET_TYPES: readonly string[] = [
  "BOOLEAN", "INT32", "INT64", "INT96", "FLOAT", "DOUBLE", "BYTE_ARRAY", "FIXED_LEN_BYTE_ARRAY",
];
const COMPRESSION_CODECS: readonly string[] = [
  "UNCOMPRESSED", "SNAPPY", "GZIP", "LZO", "BROTLI", "LZ4", "ZSTD", "LZ4_RAW",
];

/** Page types in Parquet's thrift enum order (hyparquet's `constants.js#PageTypes`). Only
 *  the two data-page kinds carry row values; a dictionary page's `num_values` counts
 *  DICTIONARY entries, so counting it would end the walk early. */
const PAGE_TYPES: readonly string[] = ["DATA_PAGE", "INDEX_PAGE", "DICTIONARY_PAGE", "DATA_PAGE_V2"];

/**
 * Split one row group's geometry byte range into its leaf column chunks, by walking the
 * Parquet page headers inside it.
 *
 * A 0.2 manifest records the geometry column group as ONE range because that is the one
 * fetch a reader makes: cogp writes the GeoArrow `x` and `y` leaves adjacently, so
 * `[byte_offset_geom, +byte_length_geom)` covers both. hyparquet, though, decodes two
 * columns and wants each one's `data_page_offset` and `total_compressed_size`.
 *
 * That boundary does not need to be recorded, because Parquet pages are self-describing: a
 * page header is a thrift-compact struct carrying its own `compressed_page_size`, and the
 * header's own length falls out of parsing it. So summing (header bytes +
 * `compressed_page_size`) until the leaf's `num_values` -- which the manifest DOES record --
 * have been accounted for lands exactly on the next leaf's first byte. One walk per row
 * group, over bytes the read has already fetched (the caller hands in the span itself, and
 * `spanBuffer` shares that one fetch with the leaf reads that follow).
 *
 * The last leaf takes the remainder rather than being walked: its size is the span's own
 * length minus everything before it, so walking it would only be a chance to disagree with
 * the manifest.
 *
 * Throws rather than guessing on any inconsistency. A boundary that is wrong by one byte
 * does not produce slightly-wrong geometry -- it produces a thrift parse failure deep inside
 * the decoder, with a message that says nothing about the manifest.
 *
 * @param span the row group's whole geometry byte range, as fetched
 * @param numValues Parquet `num_values` of EACH leaf chunk (equal across leaves by
 *                  construction -- x and y hold one value per coordinate)
 * @param leafCount how many leaf columns share the range (2 for GeoArrow, 1 for WKB)
 * @returns `leafCount` byte sizes, in file order, summing to `span.byteLength`
 */
export function splitGeometrySpan(
  span: ArrayBuffer,
  numValues: number,
  leafCount: number,
): number[] {
  if (leafCount <= 1) return [span.byteLength];
  const view = new DataView(span);
  const reader = { view, offset: 0 };
  const sizes: number[] = [];
  for (let leaf = 0; leaf < leafCount - 1; leaf++) {
    const from = reader.offset;
    let values = 0;
    while (values < numValues) {
      if (reader.offset >= view.byteLength) {
        throw new Error(
          `hyparquet: the geometry span ran out after ${values} of ${numValues} values while ` +
            `walking leaf ${leaf}'s page headers (${span.byteLength} bytes). Either the ` +
            "manifest's `num_values` does not describe this file, or its geometry range does.",
        );
      }
      const header = deserializeTCompactProtocol(reader);
      const type = PAGE_TYPES[Number(header["field_1"])];
      const compressedSize = Number(header["field_3"]);
      if (!Number.isFinite(compressedSize) || compressedSize < 0) {
        throw new Error(
          `hyparquet: page header at byte ${from} of the geometry span declares no usable ` +
            "compressed size -- this range is not a Parquet column chunk",
        );
      }
      reader.offset += compressedSize;
      // A DATA_PAGE's count lives in `data_page_header.num_values` (thrift field 5.1), a
      // DATA_PAGE_V2's in `data_page_header_v2.num_values` (field 8.1); see hyparquet's
      // `column.js#parquetHeader` for the same mapping.
      if (type === "DATA_PAGE") values += Number(header["field_5"]?.field_1 ?? 0);
      else if (type === "DATA_PAGE_V2") values += Number(header["field_8"]?.field_1 ?? 0);
    }
    if (values !== numValues) {
      throw new Error(
        `hyparquet: leaf ${leaf}'s pages account for ${values} values, but the manifest ` +
          `declares num_values ${numValues} -- a page boundary does not fall where the ` +
          "manifest says the leaf ends, so x and y cannot be split from this range",
      );
    }
    sizes.push(reader.offset - from);
  }
  const remainder = span.byteLength - reader.offset;
  if (remainder <= 0) {
    throw new Error(
      `hyparquet: walking ${leafCount - 1} of ${leafCount} geometry leaves consumed the whole ` +
        `${span.byteLength}-byte range, leaving nothing for the last one`,
    );
  }
  sizes.push(remainder);
  return sizes;
}

/**
 * Everything hyparquet needs to read a 0.2 artifact's geometry without its Parquet footer.
 *
 * `metadata` is a `FileMetaData` hyparquet cannot distinguish from a parsed footer, EXCEPT
 * that it describes the geometry column only (that is the whole point) and that each row
 * group's leaf offsets are placeholders until {@link resolveLeaves} has walked that row
 * group's page headers. Nothing reads them before then: `resolveLeaves` is awaited before
 * every `parquetRead`.
 */
export interface ManifestGeometryPlan {
  /** Synthesized footer. Mutated in place by {@link resolveLeaves}, per row group. */
  readonly metadata: FileMetaData;
  /** One byte span per row group, ready for `spanBuffer` -- `planSpans`' answer, without
   *  the footer read that normally produces it. */
  readonly spans: readonly Span[];
  /** Name of the geometry column, i.e. what to pass as `parquetRead`'s `columns`. */
  readonly geometryColumn: string;
  /**
   * Name of the `vertex_err` column when this plan reads it too, or `null` -- which covers
   * every artifact built without the column, every reader that did not ask for one, and any
   * artifact whose quantisation this build does not recognise. Non-null means {@link spans}
   * are the WIDENED ranges and {@link leafCount} includes its leaf.
   */
  readonly vertexErrColumn: string | null;
  /** Leaf chunks each row group's span holds: 2 for GeoArrow (x, y), 1 for WKB, plus one
   *  more when {@link vertexErrColumn} is non-null -- in FILE order, `vertex_err` first. */
  readonly leafCount: number;
  /** GeoArrow nesting depth, cross-checked between `geometry_types` and the schema. */
  readonly depth: GeometryDepth | undefined;
  /** `[west, south, east, north]` from the header, or `null` if it carries none. */
  readonly bbox: Bbox | null;
  /**
   * Walk the page headers of the row group starting at file row `rowStart` and patch its
   * leaf chunks' offsets and sizes into {@link metadata}.
   *
   * Memoized per row group and safe to call concurrently (a statewide plan resolves ~100 of
   * them at once): the second caller awaits the first's walk rather than repeating it.
   */
  resolveLeaves(rowStart: number, file: AsyncBuffer): Promise<void>;
}

/** Either the Parquet metadata synthesized from a manifest, or the reason a reader has to
 *  fall back to the footer. A fallback is normal -- every 0.1 artifact takes it -- so it is
 *  a value with an explanation, not an error. */
export type ManifestGeometryResult =
  | { readonly kind: "manifest"; readonly plan: ManifestGeometryPlan }
  | { readonly kind: "footer"; readonly reason: string };

const footerFallback = (reason: string): ManifestGeometryResult => ({ kind: "footer", reason });

/**
 * Synthesize the Parquet metadata hyparquet needs to read a manifest layout 0.2 artifact's
 * geometry, or say why this manifest cannot support that.
 *
 * ## What hyparquet actually reads, and where each piece comes from
 *
 * Established by reading hyparquet 1.29's own source rather than its type declarations,
 * because the type is far wider than the contract:
 *
 *   - `schema` -- walked into a tree by `schema.js#getSchemaPath`, which starts at element 0
 *     and follows `num_children`. So the geometry subtree gets a ROOT element prepended,
 *     whose `num_children` is the number of top-level columns the subtree declares.
 *     `read.js#prepareParquetRead` also validates the requested `columns` against that
 *     root's children by name, and `rowgroup.js#assembleAsync` uses the tree to assemble
 *     `struct`/`list` columns -- which is why the subtree is copied from the written file's
 *     footer rather than reconstructed: repetition types drive the assembly.
 *   - `row_groups[i].num_rows` -- `plan.js#parquetPlanGroups` sums these to derive each row
 *     group's first FILE row, which is how `rowStart`/`rowEnd` select one. So the manifest's
 *     row groups must tile the file contiguously in row order, and this checks it.
 *   - `row_groups[i].columns[k].meta_data` -- `path_in_schema` (to find the leaf's schema
 *     path), `dictionary_page_offset || data_page_offset` and `total_compressed_size` (the
 *     byte range to slice), `num_values`, `type` and `codec` (the page decoder's inputs).
 *     Offsets come from 0.2's geometry range plus {@link splitGeometrySpan}'s page walk;
 *     `type` from the schema subtree's leaves; `codec` from the header.
 *   - `num_rows`, `version`, `metadata_length` -- present for shape only. `version` and
 *     `metadata_length` are never read on any decode path (grepped); `num_rows` is not
 *     either, but a `FileMetaData` without it would be a lie.
 *
 * Everything else a real footer carries -- statistics, encodings, key/value metadata,
 * offset and column indexes, every non-geometry column -- is absent, and nothing on the
 * read path asks for it.
 *
 * ## Why a fallback rather than a failure
 *
 * A 0.1 manifest is missing all four of 0.2's header keys, and the S3-hosted artifacts stay
 * 0.1 until they are rebuilt. Every check below therefore returns a REASON, which the
 * fetcher reports as `ready.footerReason` / `stats().source` -- the artifact still renders,
 * through exactly the code path it used before. The one exception is a header that
 * CONTRADICTS itself (`geometry_types` disagreeing with the schema subtree's own nesting),
 * which throws: reading it either way round is silently wrong geometry, and there is no
 * honest way to choose.
 */
export function planManifestGeometry(
  manifest: Manifest,
  {
    runBytes = DEFAULT_RUN_BYTES,
    vertexErr: wantVertexErr = false,
  }: { readonly runBytes?: number; readonly vertexErr?: boolean } = {},
): ManifestGeometryResult {
  const header = manifest.header;

  const rawSchema = header.parquet_schema;
  if (!Array.isArray(rawSchema) || rawSchema.length === 0) {
    return footerFallback(
      "this manifest has no `parquet_schema` header key, so the Parquet schema hyparquet " +
        "needs to assemble the geometry column can only come from the footer (manifest " +
        `layout ${header.version ?? "0.1"}; 0.2 and later carry it)`,
    );
  }
  if (rawSchema.some((e) => typeof e?.name !== "string")) {
    return footerFallback("this manifest's `parquet_schema` has an element with no `name`");
  }
  const { schema: elements, columns } = interpretSchema(rawSchema);
  const geometryElement = columns.find((e) => e.name === "geometry")
    ?? columns.find((e) => e.type !== undefined || (e.num_children ?? 0) > 0);
  if (geometryElement === undefined) {
    return footerFallback("this manifest's `parquet_schema` declares no columns");
  }
  // Leaf paths are relative to the ROOT element, which is what `path_in_schema` is, so the
  // walk starts below index 0 and every path is prefixed by its column's name.
  const leaves = schemaLeaves(elements.slice(1)).filter((leaf) => leaf.path[0] === geometryElement.name);
  if (leaves.length === 0) {
    return footerFallback(
      `this manifest's \`parquet_schema\` gives column "${geometryElement.name}" no leaf ` +
        "elements (every element would need a physical `type`)",
    );
  }
  const badType = leaves.find((leaf) => !PARQUET_TYPES.includes(leaf.type));
  if (badType !== undefined) {
    return footerFallback(
      `this manifest's \`parquet_schema\` declares unknown physical type ` +
        `${JSON.stringify(badType.type)} for ${badType.path.join(".")}`,
    );
  }

  const rawCodec = header.codec;
  if (typeof rawCodec !== "string" || rawCodec === "") {
    return footerFallback(
      "this manifest has no `codec` header key, so the compression of the geometry column " +
        "chunks is unknown and only the footer can say (manifest layout 0.2 and later " +
        "record it rather than assuming zstd)",
    );
  }
  const codec = rawCodec.toUpperCase();
  if (!COMPRESSION_CODECS.includes(codec)) {
    return footerFallback(`this manifest declares unknown \`codec\` ${JSON.stringify(rawCodec)}`);
  }

  // Depth: the schema subtree is the physical truth (a leaf's REPEATED ancestor count IS
  // the GeoArrow nesting depth), and `geometry_types` is what the header claims. Where both
  // speak they must agree -- an artifact that contradicts itself cannot be rendered either
  // way, so it is louder to say so than to pick one and draw nonsense.
  const schemaDepthRaw = leaves[0]!.repeated;
  const schemaDepth: GeometryDepth | undefined =
    schemaDepthRaw === 0 || schemaDepthRaw === 1 || schemaDepthRaw === 2 || schemaDepthRaw === 3
      ? schemaDepthRaw
      : undefined;
  const declaredDepth = depthForGeometryTypes(header.geometry_types);
  if (declaredDepth !== undefined && schemaDepth !== undefined && declaredDepth !== schemaDepth) {
    throw new Error(
      `gpqm: this manifest's geometry_types ${JSON.stringify(header.geometry_types)} imply ` +
        `GeoArrow nesting depth ${declaredDepth}, but its parquet_schema nests ` +
        `${leaves[0]!.path.join(".")} ${schemaDepth} level(s) deep. The artifact contradicts ` +
        "itself; rebuild it rather than rendering one of the two answers.",
    );
  }
  const depth = declaredDepth ?? schemaDepth;

  // ---- the optional `vertex_err` column -------------------------------------------------
  // Asked for AND available, or nothing: an absent (or unrecognised) optional column is a
  // NO-OP, never a fallback to the footer. That distinction is load-bearing -- the layer
  // asks for the column by default, so a fallback here would make every artifact without it
  // pay for a footer read it has never needed.
  //
  // "Available" is four conditions, all checked before a byte is planned:
  //   - the header declares a quantisation this build understands ({@link readableVertexErr});
  //   - the geometry is GeoArrow, i.e. more than one leaf. On a WKB artifact the manifest's
  //     `num_values` is the ROW count rather than the vertex count (docs/FORMAT.md says so
  //     explicitly), so the page walk that splits the leaves inside one range has no
  //     stopping condition for the `vertex_err` leaf -- and these layers cannot draw WKB
  //     anyway;
  //   - the geometry subtree has the list levels the column's own shape is mirrored from
  //     (see {@link synthesizeVertexErrSubtree}) -- which excludes a Point artifact, which
  //     never carries the column;
  //   - EVERY row group of every layer declares `byte_length_verr`. All-or-nothing per
  //     artifact, because `leafCount` and the synthesized schema are per PLAN: a mixture
  //     would mean two different page-walk shapes inside one read.
  const geometryElementAt = elements.findIndex((e) => e === geometryElement);
  const verrSubtree = wantVertexErr && readableVertexErr(header) && leaves.length > 1
    ? synthesizeVertexErrSubtree(
      geometryElement,
      geometryElementAt < 0 ? [] : schemaChildren(elements.slice(geometryElementAt)),
    )
    : undefined;
  let verrEverywhere = verrSubtree !== undefined;
  let verrRowGroups = 0;
  for (const layer of manifest.layers) {
    if (!verrEverywhere) break;
    for (let group = 0; group < layer.rowGroupCount; group++) {
      try {
        if (vertexErrSpan(layer, group) === undefined) { verrEverywhere = false; break; }
        verrRowGroups += 1;
      } catch { verrEverywhere = false; break; }
    }
  }
  const verr = verrEverywhere && verrRowGroups > 0 ? verrSubtree : undefined;
  // The subtree goes at index 1, immediately after the root and ahead of the geometry
  // column -- which is where it sits in the file, since cogp writes it as the column
  // immediately before `geometry`. Leaf ORDER is what makes this matter: `splitGeometrySpan`
  // walks the leaves in file order, taking the remainder for the last, so `vertex_err` has
  // to be first in the list its own chunk starts.
  const allElements: ParquetSchemaElement[] = verr === undefined
    ? [...elements]
    : [
      { ...elements[0]!, num_children: (elements[0]!.num_children ?? 0) + 1 },
      ...verr,
      ...elements.slice(1),
    ];
  const allLeaves: SchemaLeaf[] = verr === undefined
    ? leaves
    : [
      // Non-null: `synthesizeVertexErrSubtree` always produces exactly three elements, the
      // last of which is the leaf.
      { path: [VERTEX_ERR_COLUMN, verr[1]!.name, verr[2]!.name], type: "INT32", repeated: 1 },
      ...leaves,
    ];

  // Every (layer, row group), in FILE order, which is the order hyparquet's row_groups
  // array has to be in. Layers are written coarsest-first and their rows do not interleave,
  // so this is normally already sorted -- sorting anyway costs nothing and is what makes
  // the contiguity check below meaningful rather than an assumption.
  interface Entry { readonly rowStart: number; readonly rowCount: number; readonly numValues: number; readonly span: readonly [number, number] }
  const entries: Entry[] = [];
  for (let level = 0; level < manifest.layers.length; level++) {
    const layer = manifest.layers[level]!;
    let rowStart: Float64Array;
    let rowCount: Float64Array;
    try {
      rowStart = requireField(layer, "row_start", "number");
      rowCount = requireField(layer, "row_count", "number");
    } catch (e) {
      return footerFallback(
        `layer ${level} of this manifest does not declare row_start/row_count as numbers ` +
          `(${e instanceof Error ? e.message : String(e)})`,
      );
    }
    const numValuesField = layer.fields.get("num_values");
    if (leaves.length > 1 && numValuesField === undefined) {
      return footerFallback(
        `layer ${level} of this manifest does not declare \`num_values\`, which is what ` +
          `splits the ${leaves.length} geometry leaves inside one byte range without the ` +
          "footer (manifest layout 0.2 and later declare it)",
      );
    }
    for (let group = 0; group < layer.rowGroupCount; group++) {
      let span: readonly [number, number];
      try {
        span = geometrySpan(layer, group);
        // One contiguous range for both columns. The `vertex_err` chunk ends exactly where
        // the geometry span begins (asserted by the writer, per row group), so asking for
        // the column widens this range rather than adding a request.
        if (verr !== undefined) {
          const verrRange = vertexErrSpan(layer, group);
          // Non-null: `verrEverywhere` above checked every row group of every layer.
          span = [verrRange![0], span[1]];
        }
      } catch (e) {
        return footerFallback(e instanceof Error ? e.message : String(e));
      }
      const numValues = Number(numValuesField?.values[group] ?? rowCount[group]!);
      entries.push({ rowStart: rowStart[group]!, rowCount: rowCount[group]!, numValues, span });
    }
  }
  if (entries.length === 0) {
    return footerFallback("this manifest declares no row groups");
  }
  entries.sort((a, b) => a.rowStart - b.rowStart);
  let expected = 0;
  for (const entry of entries) {
    if (entry.rowStart !== expected) {
      return footerFallback(
        `this manifest's row groups do not tile the file: a row group starts at row ` +
          `${entry.rowStart} where row ${expected} was expected. hyparquet derives every row ` +
          "group's first file row by summing row counts, so a gap or an overlap would shift " +
          "every later row group's rows with no error -- the footer is the only safe source",
      );
    }
    expected += entry.rowCount;
  }

  // ---- the synthesized footer ----
  // `interpretSchema` already put the root at index 0, with the right `num_children`; the
  // cast is the one place a producer's JSON becomes hyparquet's typed schema, and every
  // field it reads has been validated above (leaf `type`s against Parquet's own list,
  // `num_children` by the tree walk that found the leaves in the first place).
  const schema = allElements as readonly SchemaElement[] as SchemaElement[];
  const rowGroups: RowGroup[] = entries.map((entry) => {
    // Leaf 0 provisionally owns the whole range and the rest are empty at its end, so a
    // read that somehow reached the decoder before `resolveLeaves` would fail loudly rather
    // than read the wrong bytes. `resolveLeaves` replaces all of them.
    const columns: ColumnChunk[] = allLeaves.map((leaf, k) => ({
      // `file_offset`, `encodings` and `total_uncompressed_size` are required by
      // hyparquet's TYPES and read by nothing on its decode path (grepped across
      // `src/*.js`: only `metadata.js`, which produces them, mentions them at all -- page
      // decompression uses the PAGE header's own uncompressed size, not the chunk's). They
      // are here for shape; the four fields below them are the contract.
      file_offset: BigInt(k === 0 ? entry.span[0] : entry.span[1]),
      meta_data: {
        type: leaf.type as ParquetType,
        encodings: [],
        total_uncompressed_size: 0n,
        path_in_schema: leaf.path,
        codec: codec as CompressionCodec,
        num_values: BigInt(entry.numValues),
        total_compressed_size: BigInt(k === 0 ? entry.span[1] - entry.span[0] : 0),
        data_page_offset: BigInt(k === 0 ? entry.span[0] : entry.span[1]),
      },
    }));
    return {
      columns,
      total_byte_size: BigInt(entry.span[1] - entry.span[0]),
      num_rows: BigInt(entry.rowCount),
    };
  });
  const metadata: FileMetaData = {
    // Parquet format version of the file, not of the manifest. Never read on any decode
    // path; 2 because that is what every writer cogp uses emits.
    version: 2,
    schema,
    num_rows: BigInt(expected),
    row_groups: rowGroups,
    metadata_length: 0,
  };

  const byRowStart = new Map(entries.map((entry, i) => [entry.rowStart, i] as const));
  const walked = new Map<number, Promise<void>>();
  const plan: ManifestGeometryPlan = {
    metadata,
    spans: planSpansFromRanges(entries.map((e) => e.span), { runBytes }),
    geometryColumn: geometryElement.name,
    vertexErrColumn: verr === undefined ? null : VERTEX_ERR_COLUMN,
    leafCount: allLeaves.length,
    ...(depth === undefined ? { depth: undefined } : { depth }),
    bbox: headerBbox(header.bbox),
    resolveLeaves(rowStart: number, file: AsyncBuffer): Promise<void> {
      const i = byRowStart.get(rowStart);
      if (i === undefined) {
        return Promise.reject(new Error(
          `hyparquet: no manifest row group starts at file row ${rowStart}; the fetcher was ` +
            "asked for a row range that is not a row group's own bounds",
        ));
      }
      if (allLeaves.length <= 1) return Promise.resolve();
      const already = walked.get(i);
      if (already) return already;
      const entry = entries[i]!;
      // The span is exactly one planned span, so `spanBuffer` answers this with the SAME
      // fetch the leaf reads below it will share -- the walk costs no request of its own.
      const promise = Promise.resolve(file.slice(entry.span[0], entry.span[1])).then((span) => {
        const sizes = splitGeometrySpan(span, entry.numValues, allLeaves.length);
        const chunks = rowGroups[i]!.columns;
        let at = entry.span[0];
        for (let k = 0; k < sizes.length; k++) {
          const meta = chunks[k]!.meta_data!;
          chunks[k]!.file_offset = BigInt(at);
          meta.data_page_offset = BigInt(at);
          meta.total_compressed_size = BigInt(sizes[k]!);
          at += sizes[k]!;
        }
      });
      walked.set(i, promise);
      // A failed walk must not be memoized as failed forever: a torn-off range read (a
      // superseded plan) is routine, and the next plan that wants this row group has to be
      // able to try again. Same rule `evictingCache` applies to failed byte reads.
      promise.catch(() => { if (walked.get(i) === promise) walked.delete(i); });
      return promise;
    },
  };
  return { kind: "manifest", plan };
}

/** `[west, south, east, north]` from a manifest header's `bbox`, or `null` if it carries
 *  none or carries something unusable -- in which case a caller framing the artifact should
 *  keep its camera rather than guess (same contract as {@link bboxFromParquet}). */
function headerBbox(bbox: unknown): Bbox | null {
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
 * (201 MB) holds the largest single view measured with room to spare -- a statewide
 * California buildings plan at the viewer's unlimited budget is 512 row groups, 103.90 MB
 * fetched and 140.42 MB decoded, against 1.70 MB / 2.16 MB for the same view at the default
 * 5,000-row budget -- and is comfortably less than a tab's budget.
 */
export const CACHE_BYTE_BUDGET = 192 * 1024 * 1024;

/**
 * Rough retained size of a decoded batch, for bounding the cache by bytes not entries.
 *
 * Exact for the geometry arrays, an ESTIMATE for attribute columns: those arrive from
 * hyparquet as ordinary JS arrays of boxed values, whose real cost (a pointer slot plus a
 * heap object per element, plus UTF-16 characters for a string) is not something JS can
 * measure. 8 bytes per slot plus, for a string column, twice the first non-null value's
 * length per row is close enough for a cache budget -- the number that matters is that an
 * attribute-carrying batch is charged MORE than a geometry-only one, so requesting
 * attributes shrinks the cache's row-group capacity rather than silently overrunning the
 * budget it was given.
 */
function batchBytes(batch: FeatureBatch): number {
  let n = batch.x.byteLength + batch.y.byteLength + batch.lodLevel.byteLength;
  for (const o of batch.offsets) n += o.byteLength;
  for (const column of batch.attributes?.values() ?? []) n += attributeBytes(column);
  return n;
}

function attributeBytes(column: AttributeColumn): number {
  if (ArrayBuffer.isView(column)) return column.byteLength;
  let perRow = 8;
  for (let i = 0; i < column.length; i++) {
    const value = column[i];
    if (value === null || value === undefined) continue;
    if (typeof value === "string") perRow += 2 * value.length;
    break;
  }
  return column.length * perRow;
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

/** What {@link HyparquetFetcher.ready} resolves to once the object has been probed (and, on
 *  the footer path, its footer read) -- everything a caller needs to frame and describe the
 *  artifact. */
export interface HyparquetReady {
  /** The Parquet metadata reads are planned from: `parquetMetadataAsync`'s parse of the real
   *  footer on the footer path, or the geometry-only `FileMetaData` synthesized from the
   *  manifest on the footer-free one (see {@link planManifestGeometry}). `source` says
   *  which, and it matters: the synthesized value describes the geometry column and nothing
   *  else. A caller that wants the file's full schema should call
   *  {@link HyparquetFetcher.schema}, which reads the footer if it has not been read. */
  readonly metadata: FileMetaData;
  /** GeoArrow nesting depth of the `geometry` column (0 Point .. 3 MultiPolygon). */
  readonly depth: GeometryDepth;
  /** `[west, south, east, north]` -- from the manifest header's `bbox` on the footer-free
   *  path, from the file's GeoParquet `geo` metadata on the footer path, or `null` if
   *  neither says. A caller framing the artifact should keep its camera in that case. */
  readonly bbox: Bbox | null;
  /** True entity size, from a Range response rather than HEAD (see `probeObject`). */
  readonly byteLength: number;
  /** The object version every range read is pinned to, or `null` if the host exposes no
   *  `ETag` and reads therefore proceed unpinned. */
  readonly etag: string | null;
  /** Rows in each of the file's row groups, in file order -- read off whichever
   *  `FileMetaData` this path produced, so it is the manifest's row-group tiling on the
   *  footer-free path and the footer's own on the other two. What the plain path needs to
   *  describe a manifest-less file (`layer-support.ts`'s `plainManifest`). */
  readonly rowGroupRows: readonly number[];
  /** Where the byte offsets came from. `"manifest"` means no footer was read at all. */
  readonly source: GeometrySource;
  /** Why the footer was read, or `null` when it was not. Worth surfacing rather than
   *  hiding: for a 0.1 artifact it names the missing header key, i.e. exactly what a
   *  rebuild would fix. */
  readonly footerReason: string | null;
}

/** Rows in each row group, in file order, from whichever `FileMetaData` a read path
 *  produced -- a real footer's or one synthesized from a manifest. `num_rows` is an int64
 *  thrift field, so it can arrive as a BigInt; normalised here rather than at every use. */
function rowGroupRows(metadata: FileMetaData): number[] {
  return (metadata.row_groups ?? []).map((group) => Number(group.num_rows));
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
  /**
   * The artifact's decoded manifest, which is what makes footer-free reads possible.
   *
   * With a manifest layout 0.2 manifest and no attribute `columns`, every byte offset comes
   * from the manifest and the Parquet footer is never fetched (see the module docstring and
   * {@link planManifestGeometry}). With a 0.1 manifest, or with none supplied at all, the
   * footer path runs exactly as it always has -- `ready.footerReason` says which and why.
   */
  readonly manifest?: Manifest;
  /** Where {@link manifest} was fetched from, for {@link HyparquetStats.manifestUrl}. Purely
   *  informational -- nothing is read from it -- and worth carrying because with a
   *  `parquetUrl` the manifest is FOUND rather than named (`layer-support.ts`'s
   *  `companionManifestUrl`), so a HUD otherwise cannot say which one it got. */
  readonly manifestUrl?: string;
  /**
   * Read this file as ORDINARY GeoParquet: no manifest, no LOD ladder, no viewport
   * planning -- every row group, whole file.
   *
   * The escape hatch for a `.parquet` a user has in hand that nobody built an artifact for
   * (`COGeoParquetLayer`'s `missingManifest: "plain"`, which is the only intended caller).
   * The footer is REQUIRED here and read up front: with no manifest it is the only source
   * of row-group offsets, row counts and the `geo` metadata that says how the geometry is
   * encoded -- so this is the one path where `stats().footerBytes` is unavoidably non-zero
   * and `stats().source` is `"plain"`.
   *
   * Mutually exclusive with {@link manifest}: a manifest means there is a plan, which is
   * the opposite of what this asks for. Passing both throws rather than picking one.
   *
   * A 2 GB file WILL be downloaded in its entirety. This exists so a plain GeoParquet shows
   * up at all rather than failing, not as a substitute for building an artifact.
   */
  readonly plain?: boolean;
  /** Range reads in flight at once. See `buffer.ts`'s module docstring for why the default
   *  is 8 and why 16-32 is right behind an HTTP/2 CDN. */
  readonly concurrency?: number;
  /** Decode-cache budget in bytes; defaults to {@link CACHE_BYTE_BUDGET} (192 MiB). */
  readonly cacheBytes?: number;
  /**
   * ATTRIBUTE columns to carry through to every {@link FeatureBatch}, e.g.
   * `["class", "height"]` -- geometry is implicit and always read, so this is a list of
   * EXTRAS, not the full column list (which is what it used to mean).
   *
   * Empty (the default) is the footer-free path. Non-empty needs the file's own schema to
   * locate the attribute chunks, so it reads the footer once, and the coalesced span per row
   * group widens to cover those chunks as well as the geometry -- see
   * {@link HyparquetFetcher.schema} for discovering what a file offers, and
   * `geoarrow.ts#buildRecordBatch` for how the columns reach a deck.gl accessor.
   *
   * Read once, when the fetcher is constructed: build a new fetcher to change it.
   */
  readonly columns?: readonly string[];
  /**
   * Also read the optional `vertex_err` column, so every {@link FeatureBatch} carries the
   * per-vertex Douglas-Peucker importance `geoarrow.ts`'s `simplifyBatch` thins geometry by.
   *
   * A NO-OP on any artifact that does not have the column, which is most of them: nothing
   * fails, no footer is read, and the batches simply have no `vertexErr`. That is why
   * `COGeoParquetLayer` can pass this unconditionally (its `simplify` prop is on by
   * default) -- see {@link readableVertexErr} for the four conditions "has it" means.
   *
   * On the footer-free path the cost is a WIDER range per row group, not another request:
   * the column's chunk ends exactly where the geometry span begins, so one range fetches
   * both (~1.2 B/vertex compressed on real building footprints). On the footer path the
   * column is read by name alongside the geometry.
   *
   * Defaults to `false`, so a caller that never mentions it reads exactly the bytes it read
   * before this option existed.
   */
  readonly vertexErr?: boolean;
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
  /** Resolves once the object has been probed (and its footer read, where the footer is
   *  needed); rejects if it cannot be. Safe to await many times, and awaited internally by
   *  `fetchRowGroup`, so a caller never has to sequence the two. */
  readonly ready: Promise<HyparquetReady>;
  /**
   * The file's own top-level columns, for a UI that offers a column picker.
   *
   * This is the one thing a manifest cannot answer, so it READS THE FOOTER -- once, lazily,
   * and only if something calls it. A viewer that never opens its attribute panel therefore
   * never pays for it, which is the whole point of calling it out as a separate method
   * rather than folding the schema into `ready`.
   */
  schema(): Promise<readonly COGeoParquetColumn[]>;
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
 *      read is pinned to. On the footer-free path this is the ONLY read `ready` performs.
 *   2. Where the byte offsets come from, which is the one thing that differs between the
 *      two paths:
 *        - a manifest layout 0.2 `manifest` and no attribute `columns`:
 *          {@link planManifestGeometry} synthesizes the metadata and plans the spans, and
 *          nothing is fetched;
 *        - otherwise `parquetMetadataAsync` on the UNWRAPPED cache-and-abort buffer.
 *          Necessarily unwrapped: the footer is what the coalescing wrapper plans FROM. (It
 *          would pass through anyway -- the footer lies outside every column-chunk span --
 *          but the ordering is the point.)
 *   3. `spanBuffer`/`coalescedBuffer` over `evictingCache(rangeBuffer(...))`.
 *   4. Per row group: the leaf-boundary page walk where there is one
 *      ({@link ManifestGeometryPlan.resolveLeaves}, over bytes step 5 fetches anyway), then
 *      `parquetRead` with that row group's own `rowStart`/`rowEnd`.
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
 *
 * The same latch is handed to the two MEMO layers (`buffer.ts`'s `ForeignAbortOptions`), and
 * that is not redundant: they share one in-flight read between plans, so the plan that
 * supersedes another routinely waits on a promise tied to the dead plan's signal. Without
 * the latch there, the replacement plan dies of an abort that was never its own -- observed
 * against S3 on every load, and invisible locally. `stats().retriedAfterForeignAbort` counts
 * those re-issues.
 */
export function createHyparquetFetcher(options: HyparquetFetcherOptions): HyparquetFetcher {
  const {
    parquetUrl, manifest, manifestUrl = null, plain = false,
    concurrency = DEFAULT_CONCURRENCY, cacheBytes = CACHE_BYTE_BUDGET,
    columns: attributeColumns = [], runBytes = DEFAULT_RUN_BYTES, depth: fallbackDepth,
    vertexErr: wantVertexErr = false, ifMatch = "auto", fetchImpl,
  } = options;
  if (plain && manifest !== undefined) {
    throw new Error(
      "createHyparquetFetcher: `plain` reads a file with NO manifest, so supplying `manifest` " +
        "as well is contradictory -- drop one. (`plain` is COGeoParquetLayer's " +
        '`missingManifest: "plain"` path; a manifest means there is a plan to follow.)',
    );
  }

  const cache = createDecodeCache({ cacheBytes });
  /** Zeroed until the probe resolves; replaced (not mutated) so `etag` is correct from the
   *  first read onwards. `stats()` reads through this box. */
  let stats: FetchStats = createFetchStats(null);
  let spans: readonly Span[] = [];
  let source: GeometrySource = "footer";
  /** Bytes the footer read asked for -- 0 on the footer-free path, which is the number the
   *  0.2 rebuild of an artifact removes (10.40 MB for ca-buildings). */
  let footerBytes = 0;

  /** Aborted by {@link HyparquetFetcher.dispose}: outranks the current plan's signal, so a
   *  disposed fetcher issues nothing even if the last plan it saw is still live. */
  const own = new AbortController();
  /** The most recent plan's signal (see the "Cancellation" section above). */
  let planSignal: AbortSignal | undefined;
  /** The signal a read issued RIGHT NOW belongs to: this fetcher's own once disposed,
   *  otherwise the latest plan's. Handed to `rangeBuffer` (which reads it per issue) and to
   *  both memo layers (which read it per rejection, to tell a superseded plan's abort from
   *  the current plan's -- see `buffer.ts`'s `ForeignAbortOptions`). */
  const currentSignal = (): AbortSignal | undefined =>
    (own.signal.aborted ? own.signal : planSignal);

  /** The probe and the raw cache-and-abort buffer: needed by both paths, and by
   *  {@link HyparquetFetcher.schema} even when neither path read a footer. */
  const probed = (async (): Promise<{ byteLength: number; etag: string | null; base: AsyncBuffer }> => {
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
      signal: currentSignal,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    }), { signal: currentSignal, stats });
    return { byteLength: pin.byteLength, etag: pin.etag, base };
  })();
  probed.catch(() => { /* surfaced through `ready`, `schema()` or `fetchRowGroup` */ });

  /** The Parquet footer, fetched and parsed AT MOST ONCE and only where something needs it:
   *  the footer read path, or a `schema()` call. Counted separately from `stats.bytes` (via
   *  a wrapper that sees exactly the footer reader's own slices) so a caller can show what
   *  it cost. */
  let footerOnce: Promise<FileMetaData> | undefined;
  const footer = (): Promise<FileMetaData> => (footerOnce ??= (async () => {
    const { base } = await probed;
    const counted: AsyncBuffer = {
      byteLength: base.byteLength,
      slice: (start, end) => {
        footerBytes += (end ?? base.byteLength) - start;
        return base.slice(start, end);
      },
    };
    return parquetMetadataAsync(counted);
  })());

  const opened = (async (): Promise<{
    ready: HyparquetReady;
    file: HyparquetAsyncBuffer;
    geometry: ManifestGeometryPlan | null;
    readColumns: readonly string[];
    geometryColumn: string;
    /** The `vertex_err` column this read carries, or `null` -- see
     *  {@link HyparquetFetcherOptions.vertexErr}. */
    vertexErrColumn: string | null;
  }> => {
    const { byteLength, etag, base } = await probed;

    // ---- plain GeoParquet: no manifest, so no plan and no choice about the footer -------
    if (plain) {
      source = "plain";
      const metadata = await footer();
      // Before any span is planned: a WKB (or non-geo) file cannot be drawn at all, and
      // finding that out after downloading it would be the worst possible order.
      const { column, depth } = plainGeometry(metadata, parquetUrl);
      // Geometry plus whatever attributes the caller asked for -- and NOT `lod_level`, even
      // where the file happens to have such a column: a plain file has no LOD ladder, so
      // every row belongs to the one level this path reads (0), and reading a stray
      // `lod_level` column would make `selectLevel` filter most of the file away.
      // `vertex_err` is read by NAME here, since the footer is already in hand and says
      // whether the file has such a column. A plain file has no manifest and therefore no
      // declared quantisation, so a column that happens to be called `vertex_err` is taken
      // at face value -- the same trust a plain read already extends to the file's `geo`
      // metadata. Asking for it on a file without one is a no-op, not a `parquetRead` throw.
      const verrColumn = wantVertexErr && parquetColumns(metadata)
        .some((c) => c.name === VERTEX_ERR_COLUMN) ? VERTEX_ERR_COLUMN : null;
      const readColumns = [...new Set([
        column, ...(verrColumn === null ? [] : [verrColumn]), ...attributeColumns])];
      const file = coalescedBuffer(base, metadata, readColumns,
        { runBytes, signal: currentSignal, stats });
      spans = file.spans;
      return {
        ready: {
          metadata, depth, bbox: bboxFromParquet(metadata), byteLength, etag,
          rowGroupRows: rowGroupRows(metadata), source: "plain",
          footerReason:
            "this file has no companion manifest, so it is being read as ordinary " +
            "GeoParquet: the footer is the only source of row-group offsets, and every row " +
            "group is read",
        },
        file,
        geometry: null,
        readColumns,
        geometryColumn: column,
        vertexErrColumn: verrColumn,
      };
    }

    // Three ways to end up on the footer path, and a caller deserves to know which.
    const planned: ManifestGeometryResult = manifest === undefined
      ? {
        kind: "footer",
        reason:
          "no `manifest` was supplied to createHyparquetFetcher, so the Parquet footer is " +
          "the only source of byte offsets",
      }
      : attributeColumns.length > 0
        ? {
          kind: "footer",
          reason:
            `attribute columns [${attributeColumns.join(", ")}] were requested, and only the ` +
            "file's own footer says where their column chunks are",
        }
        : planManifestGeometry(manifest, { runBytes, vertexErr: wantVertexErr });

    if (planned.kind === "manifest") {
      const plan = planned.plan;
      source = "manifest";
      // `stats` is the object `probed` installed above (it is awaited at the top of this
      // closure), which is the one `stats()` reports and `rangeBuffer` counts into.
      const file: CoalescedBuffer = spanBuffer(base, plan.spans, { signal: currentSignal, stats });
      spans = file.spans;
      const derived = plan.depth ?? fallbackDepth;
      if (derived === undefined) {
        throw new Error(
          `cannot determine the geometry nesting depth of ${parquetUrl}: its manifest declares ` +
            "no usable `geometry_types`, its `parquet_schema` nests deeper than MultiPolygon, " +
            "and no `depth` was configured. Pass `depth` if you know the artifact's shape.",
        );
      }
      return {
        ready: {
          metadata: plan.metadata, depth: derived, bbox: plan.bbox,
          byteLength, etag, rowGroupRows: rowGroupRows(plan.metadata),
          source: "manifest", footerReason: null,
        },
        file,
        geometry: plan,
        // Geometry FIRST, `vertex_err` second -- the order the two are named in, not the
        // order they sit in the file. `rowsToFeatureBatch` finds each by name, and
        // `planSpans` is not involved on this path (the spans came from the manifest), so
        // nothing here depends on the order; naming geometry first keeps the array the same
        // shape it has always had for every read that does not want the column.
        readColumns: plan.vertexErrColumn === null
          ? [plan.geometryColumn]
          : [plan.geometryColumn, plan.vertexErrColumn],
        geometryColumn: plan.geometryColumn,
        vertexErrColumn: plan.vertexErrColumn,
      };
    }

    source = "footer";
    const metadata = await footer();
    // Whatever is read is also what spans are planned for, so the two cannot drift (see
    // {@link DEFAULT_COLUMNS}); attribute chunks widen each row group's span to cover them.
    // Deduplicated because a caller naming `geometry` or `lod_level` among its attribute
    // columns is asking for something already read -- `parquetRead` would then produce two
    // row entries for one column, and `rowsToFeatureBatch` an attribute duplicating
    // `lodLevel`.
    //
    // `lod_level` is dropped from the request when the file does not declare it (the
    // default since it became opt-in): `parquetRead` validates every requested name
    // against the schema and throws otherwise, and a caller asking for the LOD column of
    // an artifact that has none still gets the right answer -- `rowsToFeatureBatch` fills
    // `lodLevel` from the row group's own layer. Any OTHER missing name is left in and
    // still throws: that is a caller asking for a column that does not exist.
    //
    // `vertex_err` is treated the same way and for the same reason: an OPTIONAL column,
    // read by name when the file declares one and silently skipped when it does not, so a
    // caller that always asks for it (which the layer does) never turns an artifact without
    // it into a failure. The footer is already in hand here, so the file itself answers
    // "does it have one" -- no manifest header key needed.
    const fileColumns = new Set(parquetColumns(metadata).map((c) => c.name));
    const verrColumn = wantVertexErr && fileColumns.has(VERTEX_ERR_COLUMN)
      ? VERTEX_ERR_COLUMN : null;
    const wanted = [...new Set([
      ...DEFAULT_COLUMNS, ...(verrColumn === null ? [] : [verrColumn]), ...attributeColumns])];
    const hasLodLevel = readableDefaultColumns(metadata).includes("lod_level");
    const readColumns = wanted.filter((name) => name !== "lod_level" || hasLodLevel);
    const file = coalescedBuffer(base, metadata, readColumns,
      { runBytes, signal: currentSignal, stats });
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
        byteLength, etag, rowGroupRows: rowGroupRows(metadata),
        source: "footer", footerReason: planned.reason,
      },
      file,
      geometry: null,
      readColumns,
      geometryColumn: "geometry",
      vertexErrColumn: verrColumn,
    };
  })();
  // A `ready` nobody awaits (e.g. a layer torn down before its first plan) must not become
  // an unhandled rejection; every real consumer still sees the failure through its own
  // `await`, or through `fetchRowGroup`.
  opened.catch(() => { /* reported to whoever awaits `ready` or calls `fetchRowGroup` */ });

  const fetchRowGroup: RowGroupFetcher = async ({ level, start, end, signal }) => {
    const { ready, file, geometry, readColumns, geometryColumn, vertexErrColumn } = await opened;
    // Latched before any read is issued, so the reads this call triggers are cancellable by
    // the plan that asked for them.
    if (signal !== undefined) planSignal = signal;

    // `streamViewPlan` calls this once per row group, so `[start, end)` are that row
    // group's own row bounds -- the same key every view that selects it produces.
    const key = `${level}:${start}:${end}`;
    const cached = cache.get(key);
    if (cached) return cached;

    // On the footer-free path the two GeoArrow leaves' boundary inside the manifest's one
    // geometry range is found by walking page headers -- over the span this read is about
    // to fetch anyway, so it costs no request of its own.
    if (geometry !== null) await geometry.resolveLeaves(start, file);

    let rows: unknown[][] | undefined;
    await parquetRead({
      file,
      metadata: ready.metadata,
      columns: [...readColumns],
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
    const batch = rowsToFeatureBatch(
      rows, ready.depth, { columns: readColumns, level, geometryColumn, vertexErrColumn });
    cache.put(key, batch);
    return batch;
  };

  return {
    fetchRowGroup,
    ready: opened.then((o) => o.ready),
    schema: async () => parquetColumns(await footer()),
    stats: () => ({
      ...stats,
      cachedRowGroups: cache.size,
      cacheBytes: cache.bytes,
      cacheEvicted: cache.evicted,
      coalescedSpans: spans.length,
      source,
      manifestUrl,
      footerBytes,
    }),
    dispose() {
      own.abort();
      cache.clear();
    },
  };
}

export type { EtagEnforcement, FetchStats, IfMatchMode };
