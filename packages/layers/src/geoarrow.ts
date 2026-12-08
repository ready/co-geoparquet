/**
 * Thin GeoArrow adapter.
 *
 * `@geoarrow/deck.gl-geoarrow` (peer dependency; see package.json) already knows how to
 * turn a GeoArrow Point/LineString/Polygon/MultiPolygon Arrow column into deck.gl
 * primitives -- including converting our separated (`struct<x,y>`) coordinate encoding
 * to the interleaved form deck.gl actually draws with (see that package's
 * `utils/utils.ts: convertStructToFixedSizeList`, confirmed by reading its compiled
 * source: `isGeomSeparate`/`convertStructToFixedSizeList` explicitly handle
 * `Struct<{x,y}>` coordinates, not just `FixedSizeList`). So this module does NOT
 * reimplement geometry parsing or drawing.
 *
 * What it IS responsible for is the part no generic GeoArrow-consuming layer can know:
 *
 *   1. Building the nested `apache-arrow` `Data`/`RecordBatch` of the correct shape from
 *      flat coordinate + offset arrays, at whichever depth docs/FORMAT.md's "Output
 *      encoding" describes (0 = Point, 1 = LineString, 2 = Polygon, 3 = MultiPolygon).
 *   2. Selecting which features belong at a given `lod_level` -- co-geoparquet's own semantics,
 *      not something any GeoArrow layer has an opinion about.
 *
 * Both operate on {@link FeatureBatch}, the reader-neutral shape `loaders-reader.ts` builds
 * from a decoded row range of the `geometry` column -- deliberately not a loaders.gl or
 * Arrow type, so this module needs no Parquet reader of its own. See `view-plan.ts` for the
 * piece that stitches this together with `query.ts`'s `planView`.
 *
 * ## A type/runtime mismatch in `@geoarrow/geoarrow-js` worth flagging
 *
 * `@geoarrow/geoarrow-js`'s TS types (`ga.data.PointData` etc.) declare `Point = Coord =
 * InterleavedCoord = FixedSizeList<Float>` -- i.e. the TYPES only admit the interleaved
 * coordinate encoding. But its RUNTIME `isPoint`/`isLineString`/`isPolygon` checks (read
 * from the compiled `dist/geoarrow.cjs`) explicitly accept `Struct` (separated) coords
 * too, matching children named among `x`/`y`/`z`/`m`. Our `struct<x,y>` output is
 * therefore runtime-valid GeoArrow that the library's own TS types cannot express: a
 * `Data<Struct<{x,y}>>` does not structurally satisfy `ga.data.PointData` and cannot be
 * passed to a `getPosition?: ga.data.PointData | ga.data.MultiPointData` prop without a
 * cast. This module's own exported functions return the precise `Data<Struct<...>>` /
 * `Data<List<...>>` types rather than lying via `ga.data.*`; callers handing a built
 * geometry column to an explicit `getPosition`/`getPath`/`getPolygon` accessor need a
 * cast at that seam (documented at the call site in `layers.ts`). Auto-inference (not
 * passing those accessors at all, letting the layer find the `geometry` column itself)
 * does not hit this mismatch, since it works off `ARROW:extension:name` field metadata,
 * not the narrower static type.
 */
import type { DataType } from "apache-arrow";
import {
  Bool, Field, Float64, Int64, List, Null, RecordBatch, Schema, Struct, Uint8, Utf8,
  makeData, vectorFromArray,
} from "apache-arrow";
import type { Data } from "apache-arrow";
import { ORDER } from "./mercator.js";

/** GeoArrow list-nesting depth of the `geometry` column: 0 = Point, 1 = LineString,
 *  2 = Polygon, 3 = MultiPolygon. Matches docs/FORMAT.md's "Output encoding". */
import type { GeometryDepth, VertexListKind } from "./geometry-types.js";
import { EXTENSION_NAME_BY_DEPTH, geoArrowType } from "./geometry-types.js";

export type { GeometryDepth, GeometryFamily, VertexListKind } from "./geometry-types.js";
export { EXTENSION_NAME_BY_DEPTH, FAMILY_BY_DEPTH } from "./geometry-types.js";

/**
 * Decoded columns for one batch of features, in the shape any Parquet reader hands back
 * for a `geometry: struct<x,y>` column of the given nesting depth, plus the `lod_level`
 * column every feature-grain row carries (docs/FORMAT.md "Output encoding").
 *
 * `offsets` is ordered OUTERMOST first, matching how a reader would name them: for depth
 * 3 (MultiPolygon) that's `[partOffsetsPerFeature, ringOffsetsPerPart,
 * vertexOffsetsPerRing]`; for depth 2 (Polygon) `[ringOffsetsPerFeature,
 * vertexOffsetsPerRing]`; for depth 1 (LineString) `[vertexOffsetsPerFeature]`; for depth
 * 0 (Point) it is empty and `x`/`y` already hold exactly one coordinate per feature.
 * Every offsets array is standard Arrow-style: length (itemCount + 1), zero-based within
 * this batch, monotone non-decreasing.
 */
export interface FeatureBatch {
  readonly lodLevel: Uint8Array;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly offsets: readonly Int32Array[];
  /**
   * Passthrough ATTRIBUTE columns a caller asked to carry (`createLoadersFetcher({ columns })`
   * in `loaders-reader.ts`), one entry per column, each aligned with
   * `lodLevel` -- i.e. one value per FEATURE, not per vertex. Absent (the default) is
   * geometry-only, which is what every read did before attributes existed.
   *
   * Not Arrow vectors, deliberately, even though {@link buildRecordBatch} turns them into
   * some: they have to survive {@link selectLevel}'s row filter and
   * {@link concatFeatureBatches}' merge first, and doing either to an Arrow vector means
   * rebuilding it. So this stays whatever the Parquet reader handed back -- a plain array of
   * decoded values, or a typed array -- and Arrow construction happens exactly once, at the
   * end, where the schema is being built anyway.
   */
  readonly attributes?: ReadonlyMap<string, AttributeColumn> | undefined;
  /**
   * The OPTIONAL `vertex_err` column, one value per VERTEX and aligned index-for-index with
   * `x`/`y` -- present only on an artifact built with `vertex_err=True` / `--vertex-err`
   * whose reader asked for it (`createLoadersFetcher({ vertexErr })` in `loaders-reader.ts`).
   *
   * Each value is that vertex's Douglas-Peucker deviation, quantised per docs/FORMAT.md's
   * "`vertex_err`" wire contract: `255` = {@link VERTEX_ERR_KEEP}, "never drop" (a ring's
   * first and last vertex, and every vertex of a ring with no interior), otherwise
   * `clamp(round(8*log2(1 + err_grid)), 0, 254)` in order-31 grid units. Because the writer
   * caps each vertex's error at its parent's, thresholding the array is EXACTLY
   * Douglas-Peucker at that tolerance -- which is what {@link simplifyBatch} does and
   * {@link qMinForZoom} picks the threshold for.
   *
   * Absent is the normal case and costs nothing: every consumer of a `FeatureBatch` treats
   * "no column" as "nothing to thin".
   */
  readonly vertexErr?: Uint8Array | undefined;
}

/** The reserved `vertex_err` code meaning "never drop this vertex" -- a ring's first and
 *  last vertex, and every vertex of a ring too short to have an interior. Kept distinct
 *  from 254 (a merely enormous error) precisely so a reader can tell a MANDATORY vertex
 *  from a large one; see docs/FORMAT.md's "`vertex_err`". */
export const VERTEX_ERR_KEEP = 255;

/** One decoded attribute column: per-feature values. `loaders-reader.ts` yields ordinary JS
 *  arrays (of `number`, `string`, `boolean`, `bigint`, `Date`, or `null`); a typed array
 *  works too, which {@link buildRecordBatch} handles. */
export type AttributeColumn = ArrayLike<unknown>;

/** Number of items {@link FeatureBatch} carries at nesting `level` (0 = outermost,
 *  matching `offsets[level]`; `level === depth` is the virtual vertex level, sized by
 *  `x`/`y` directly rather than an offsets array). */
function sizeAtLevel(batch: FeatureBatch, level: number, depth: number): number {
  if (level === depth) return batch.x.length;
  // Non-null: callers only pass level < depth === batch.offsets.length.
  return batch.offsets[level]!.length - 1;
}

/**
 * Recursively gather sub-ranges of a nested offsets chain (see {@link FeatureBatch}),
 * producing a fresh, tightly-packed structure containing only the requested ranges.
 * `depthIdx` is which entry of `offsetsChain` `ranges` currently indexes into;
 * `depthIdx === offsetsChain.length` means `ranges` indexes directly into `x`/`y`.
 *
 * `vertexErr`, where the batch carries it, rides along at the leaf level: it is indexed by
 * VERTEX exactly as `x`/`y` are, so the same ranges gather it and no separate walk is
 * needed. (Thinning is a different problem -- it picks individual vertices out of a range
 * rather than whole ranges -- and lives in {@link simplifyBatch}.)
 */
function gatherRanges(
  offsetsChain: readonly Int32Array[],
  depthIdx: number,
  ranges: readonly (readonly [number, number])[],
  x: Float64Array,
  y: Float64Array,
  vertexErr?: Uint8Array | undefined,
): { offsets: Int32Array[]; x: Float64Array; y: Float64Array; vertexErr?: Uint8Array } {
  if (depthIdx >= offsetsChain.length) {
    let total = 0;
    for (const [s, e] of ranges) total += e - s;
    const outX = new Float64Array(total);
    const outY = new Float64Array(total);
    const outErr = vertexErr === undefined ? undefined : new Uint8Array(total);
    let o = 0;
    for (const [s, e] of ranges) {
      outX.set(x.subarray(s, e), o);
      outY.set(y.subarray(s, e), o);
      outErr?.set(vertexErr!.subarray(s, e), o);
      o += e - s;
    }
    return { offsets: [], x: outX, y: outY, ...(outErr === undefined ? {} : { vertexErr: outErr }) };
  }
  // Non-null: depthIdx < offsetsChain.length here (the `if` above returned otherwise).
  const childOffsets = offsetsChain[depthIdx]!;
  // `newOffsets` needs one entry PER INDIVIDUAL CHILD ITEM across all of `ranges`, not
  // one per range: a range can span several child items at once (e.g. a kept feature's
  // ring-index range [0,2) covers 2 rings), and each of those still needs its own
  // boundary in the offsets array we're building for this level -- collapsing them
  // into a single entry per input range silently merged a polygon's separate rings
  // (and, at depth 3, a MultiPolygon's separate parts) into one.
  let totalItems = 0;
  for (const [s, e] of ranges) totalItems += e - s;
  const newOffsets = new Int32Array(totalItems + 1);
  const childRanges: [number, number][] = [];
  let idx = 0;
  let acc = 0;
  for (const [s, e] of ranges) {
    for (let k = s; k < e; k++) {
      newOffsets[idx] = acc;
      idx += 1;
      // Non-null: k is within [s, e) which callers guarantee is within childOffsets'
      // valid range (k+1 <= childOffsets.length - 1).
      const a = childOffsets[k]!;
      const b = childOffsets[k + 1]!;
      childRanges.push([a, b]);
      acc += b - a;
    }
  }
  newOffsets[idx] = acc;
  const inner = gatherRanges(offsetsChain, depthIdx + 1, childRanges, x, y, vertexErr);
  return {
    offsets: [newOffsets, ...inner.offsets],
    x: inner.x,
    y: inner.y,
    ...(inner.vertexErr === undefined ? {} : { vertexErr: inner.vertexErr }),
  };
}

/** The attribute columns of `batch`, restricted to the feature indices in `keep` (in that
 *  order), or `undefined` when the batch carries none. */
function gatherAttributes(
  attributes: ReadonlyMap<string, AttributeColumn> | undefined,
  keep: readonly number[],
): Map<string, AttributeColumn> | undefined {
  if (attributes === undefined || attributes.size === 0) return undefined;
  const out = new Map<string, AttributeColumn>();
  for (const [name, column] of attributes) {
    const picked = new Array<unknown>(keep.length);
    for (let i = 0; i < keep.length; i++) picked[i] = column[keep[i]!];
    out.set(name, picked);
  }
  return out;
}

/**
 * Select only the features whose `lod_level` equals `level`, generically across nesting
 * depth 0-3. This is co-geoparquet's own semantics -- no GeoArrow-consuming layer knows what
 * `lod_level` means -- so it stays hand-written, unlike geometry parsing/drawing.
 *
 * Depth-generic on purpose: code that special-cases nesting depths 1-2 fails on every
 * depth-3 MultiPolygon, which is what a building-footprint artifact typically is. This
 * walks `offsets` however deep it goes.
 *
 * A batch every row of which is ALREADY at `level` is returned unchanged, which is not a
 * micro-optimization but the common case: a co-geoparquet row group never straddles LOD levels, so
 * for a well-formed artifact this filter is an identity that would otherwise copy every
 * coordinate to prove it. On the manifest read path it is identity by construction --
 * `lod_level` is not read at all there, and each row's level IS the layer the row group was
 * found in -- so returning the same object is also what keeps that path from copying a
 * 10,000-row batch's `x`/`y` for nothing. (It also preserves object identity, which a
 * caller keying GPU uploads off the built batch benefits from.)
 */
export function selectLevel(batch: FeatureBatch, level: number): FeatureBatch {
  let allAtLevel = true;
  for (let i = 0; i < batch.lodLevel.length; i++) {
    if (batch.lodLevel[i] !== level) { allAtLevel = false; break; }
  }
  if (allAtLevel) return batch;

  const keep: number[] = [];
  for (let i = 0; i < batch.lodLevel.length; i++) {
    if (batch.lodLevel[i] === level) keep.push(i);
  }
  const attributes = gatherAttributes(batch.attributes, keep);

  // One unit range per kept FEATURE: `gatherRanges` walks the offsets chain from there, so
  // the same indices that select attributes above select geometry here. At depth 0 the
  // chain is empty and the ranges select vertices directly, which is the point case.
  const gathered = gatherRanges(
    batch.offsets, 0, keep.map((i) => [i, i + 1] as const), batch.x, batch.y, batch.vertexErr);
  return {
    lodLevel: new Uint8Array(keep.length).fill(level),
    x: gathered.x,
    y: gathered.y,
    offsets: gathered.offsets,
    ...(attributes === undefined ? {} : { attributes }),
    ...(gathered.vertexErr === undefined ? {} : { vertexErr: gathered.vertexErr }),
  };
}

/** The attribute columns of `parts`, concatenated in order. Throws when the parts disagree
 *  about which columns they carry: they all come from one fetcher configured with one
 *  `columns` list, so a mismatch is a bug, and filling the gap with nulls would hide it
 *  behind a column that silently renders as "no data" for part of the view. */
function concatAttributes(
  parts: readonly FeatureBatch[],
): Map<string, AttributeColumn> | undefined {
  // Non-null: callers only call this with a non-empty `parts`.
  const first = parts[0]!.attributes;
  if (first === undefined || first.size === 0) {
    const rogue = parts.findIndex((p) => p.attributes !== undefined && p.attributes.size > 0);
    if (rogue > 0) {
      throw new Error(
        `geoarrow: batch 0 carries no attribute columns but batch ${rogue} carries ` +
          `[${[...parts[rogue]!.attributes!.keys()].join(", ")}] -- these batches did not come ` +
          "from the same read",
      );
    }
    return undefined;
  }
  const out = new Map<string, AttributeColumn>();
  for (const name of first.keys()) {
    const merged: unknown[] = [];
    for (const part of parts) {
      const column = part.attributes?.get(name);
      if (column === undefined) {
        throw new Error(
          `geoarrow: attribute column "${name}" is missing from one of the batches being ` +
            "concatenated -- these batches did not come from the same read",
        );
      }
      if (column.length !== part.lodLevel.length) {
        throw new Error(
          `geoarrow: attribute column "${name}" has ${column.length} values for a batch of ` +
            `${part.lodLevel.length} features`,
        );
      }
      for (let i = 0; i < column.length; i++) merged.push(column[i]);
    }
    out.set(name, merged);
  }
  return out;
}

/** Merge multiple {@link FeatureBatch} values (e.g. one per fetched row group) into one,
 *  renumbering every offsets level so it indexes into the concatenated arrays, and
 *  concatenating any attribute columns alongside. */
export function concatFeatureBatches(parts: readonly FeatureBatch[]): FeatureBatch {
  // Non-null: callers only call this with a non-empty `parts`.
  if (parts.length === 1) return parts[0]!;
  const attributes = concatAttributes(parts);
  const totalFeatures = parts.reduce((a, p) => a + p.lodLevel.length, 0);
  const lodLevel = new Uint8Array(totalFeatures);
  let fo = 0;
  for (const p of parts) {
    lodLevel.set(p.lodLevel, fo);
    fo += p.lodLevel.length;
  }

  const totalCoords = parts.reduce((a, p) => a + p.x.length, 0);
  const x = new Float64Array(totalCoords);
  const y = new Float64Array(totalCoords);
  // All-or-nothing, unlike `attributes` (which throws on a mismatch): `vertex_err` is an
  // OPTIONAL column, so one part carrying it and another not is a legitimate shape -- a
  // manifest whose layers do not all declare `byte_length_verr`, say. Filling the gap with
  // a default would be a per-vertex error nobody measured, and thresholding it would drop
  // real geometry, so the merged batch simply has no column and thinning becomes the
  // documented no-op.
  const withErr = parts.every((p) => p.vertexErr !== undefined);
  const vertexErr = withErr ? new Uint8Array(totalCoords) : undefined;
  let co = 0;
  for (const p of parts) {
    x.set(p.x, co);
    y.set(p.y, co);
    vertexErr?.set(p.vertexErr!, co);
    co += p.x.length;
  }

  // Non-null: parts is non-empty (checked above).
  const depth = parts[0]!.offsets.length;
  const offsets: Int32Array[] = [];
  for (let level = 0; level < depth; level++) {
    const totalAtLevel = parts.reduce((a, p) => a + sizeAtLevel(p, level, depth), 0);
    const merged = new Int32Array(totalAtLevel + 1);
    let idx = 0;
    let base = 0;
    for (const p of parts) {
      // Non-null: level < depth === p.offsets.length.
      const arr = p.offsets[level]!;
      for (let i = 0; i < arr.length - 1; i++) merged[idx++] = arr[i]! + base;
      base += sizeAtLevel(p, level + 1, depth);
    }
    merged[idx] = base;
    offsets.push(merged);
  }
  return {
    lodLevel, x, y, offsets,
    ...(attributes === undefined ? {} : { attributes }),
    ...(vertexErr === undefined ? {} : { vertexErr }),
  };
}

// ---- thinning by zoom ------------------------------------------------------------------

/**
 * The `vertex_err` code below which a vertex may be dropped, for a screen tolerance of
 * `pixels` at Web Mercator `zoom`.
 *
 * docs/FORMAT.md's reader recipe, exactly: a world tile is 256 px at zoom 0 and the
 * quantized grid is order 31 (`mercator.ts`'s {@link ORDER}), so
 *
 *     t_grid = pixels * 2^31 / (256 * 2^zoom)
 *     qMin   = round(8 * log2(1 + t_grid))
 *
 * and keeping every vertex whose code is `>= qMin` is precisely Douglas-Peucker at
 * tolerance `t_grid`. One pixel is ~1,024 grid units at z13 (code 80) and ~32 at z18
 * (code 40), so a zoom step of one moves the threshold by ~8 codes -- which is why a layer
 * recomputes this per view rather than per artifact.
 *
 * Clamped to `[0, 255]` at both ends, and both ends matter. Below 0 (a zoom so deep that a
 * pixel is finer than the grid's own 18.7 mm cell) a negative threshold would compare
 * against nothing sensible; the honest answer is 0, "drop only the exactly collinear". At
 * the top, 255 is the reserved "never drop" code, so a threshold above it would drop even
 * the mandatory vertices and tear every ring open -- 255 IS maximum thinning.
 */
/**
 * Whether an artifact's manifest licenses thinning at all.
 *
 * docs/FORMAT.md's reader recipe: "The manifest is what licenses reading this column --
 * nothing else." A header with no `vertex_err` key describes a companion Parquet with no
 * per-vertex error to threshold, so the honest threshold there is `0` -- draw everything.
 *
 * Stated as a predicate rather than left inline in the layer because getting it wrong is
 * not a rendering bug, it is a PERFORMANCE one, and so invisible in a screenshot: a
 * non-zero threshold on an artifact that cannot use it still moves with the camera
 * (`qMinForZoom` shifts about 8 codes per zoom level), and every move rebuilds every held
 * row group's Arrow batch and re-uploads its GPU buffers to produce an identical picture.
 *
 * `undefined` header -- a manifest-less read -- is also unlicensed, for the same reason and
 * as `plain.ts` documents.
 */
export function thinningLicensed(
  header: { readonly vertex_err?: unknown } | null | undefined,
): boolean {
  return header != null && header.vertex_err !== undefined;
}

export function qMinForZoom(zoom: number, pixels: number): number {
  const tGrid = (pixels * 2 ** ORDER) / (256 * 2 ** zoom);
  if (!Number.isFinite(tGrid)) return VERTEX_ERR_KEEP;
  return Math.min(VERTEX_ERR_KEEP, Math.max(0, Math.round(8 * Math.log2(1 + tGrid))));
}

/**
 * Line/ring-ness from a manifest header's `geometry_types` ALONE, or `undefined` where that
 * key cannot answer: absent, empty, naming only types this reader does not recognise, or
 * naming both kinds at once.
 *
 * `undefined` is the useful half of this function, not a failure: it is what a caller passes
 * straight through to {@link simplifyBatch}, which then falls back to the batch's own
 * nesting depth -- the answer that was right before `geometry_types` was consulted, and one
 * a header cannot be wrong about. A layer therefore reads this ONCE per artifact and does
 * not have to know any batch's depth to do it.
 */
export function vertexListKindFromTypes(
  types: readonly string[] | undefined,
): VertexListKind | undefined {
  if (types === undefined || types.length === 0) return undefined;
  let rings = false;
  let lines = false;
  for (const type of types) {
    const lists = geoArrowType(type)?.lists;
    if (lists === "rings") rings = true;
    else if (lists === "lines") lines = true;
  }
  // Both kinds at once is ambiguous, and the tie goes to depth for the same reason the
  // absent case does: a ring floor on a line only over-keeps two vertices, while a line
  // floor on a ring leaves a sliver.
  if (rings === lines) return undefined;
  return rings ? "rings" : "lines";
}

/** {@link vertexListKindFromTypes} with nesting `depth` as the fallback: depth 0-1 cannot be
 *  a closed ring (a Polygon is depth 2), and depth 2-3 is a Polygon in every artifact the
 *  reference writer produces. This is exactly what {@link simplifyBatch} applies
 *  internally, exported so a caller can see the answer it will get. */
export function vertexListKindFor(
  types: readonly string[] | undefined,
  depth: number,
): VertexListKind {
  return vertexListKindFromTypes(types) ?? (depth >= 2 ? "rings" : "lines");
}

/** Rows of `batch` whose geometry has no vertex at all -- for a point batch (no offsets),
 *  always 0. What {@link simplifyBatch} emptied is this count after minus before. */
export function emptyRowCount(batch: FeatureBatch): number {
  const offsets = batch.offsets;
  if (offsets.length === 0) return 0;
  let empty = 0;
  for (let r = 0; r < batch.lodLevel.length; r++) {
    let s = r;
    let e = r + 1;
    for (const o of offsets) { s = o[s]!; e = o[e]!; }
    if (e <= s) empty += 1;
  }
  return empty;
}

/**
 * Thin a batch's geometry to the Douglas-Peucker vertex set at threshold `qMin`, rebuilding
 * the vertex offsets level -- WITHOUT ever removing a feature from the batch (a hidden line,
 * below, stays as a row with an empty vertex list).
 *
 * PURE: the input batch is untouched, which is what lets a layer keep the full decoded
 * batch cached and re-derive a coarser one whenever the camera moves enough to change
 * `qMin`, with no refetch and no re-decode.
 *
 * Returns the SAME OBJECT when there is nothing to do -- no `vertex_err` column, a
 * non-positive threshold, a Point batch (a point is its own geometry; there is no chord it
 * could deviate from), or a threshold that drops no vertex at all. Identity rather than an
 * equal copy because a caller keying GPU uploads off the built batch would otherwise be
 * charged a re-upload for a no-op.
 *
 * ## The division of labour, which is what the floor rule protects
 *
 * **The LOD ladder decides WHICH features are drawn; `vertex_err` decides HOW MANY vertices
 * each of them keeps.** Thinning must not overrule the ladder, and left to itself it would:
 * at a zoom where a 30 m building footprint is a twentieth of a pixel, Douglas-Peucker at a
 * one-pixel tolerance says every one of its vertices is redundant, thresholding leaves the
 * ring at first+last, and a "drop the degenerate ring" rule then empties the view of every
 * feature the ladder had chosen -- a blank map at exactly the zoom the ladder built a
 * coarse level for. The ladder chose those features; the tolerance is not entitled to
 * un-choose them.
 *
 * So no ring, no part and no feature is ever removed (bar the one exception below). Where thresholding leaves an innermost
 * list below a valid minimum, the list collapses to its most important vertices instead:
 *
 *   - a RING (`lists === "rings"`, i.e. Polygon/MultiPolygon) keeps its 3 highest-coded
 *     non-closing vertices, ordered by `(code desc, original index asc)` and then restored
 *     to original order, plus its closing vertex -- a minimal valid closed ring of 4. Its
 *     first vertex codes 255, so it is always among the 3, and the result is always closed;
 *   - a LINE (`lists === "lines"`: LineString, MultiLineString, MultiPoint) has a floor of 2:
 *     its top-ranked non-final vertex plus its last. On an ordinary artifact both ends code
 *     255, so thresholding already guarantees it; on a `feature_cap` one both ends carry
 *     the feature's own (maximal) code, so the floor picks the first and last vertex;
 *   - a HOLE follows the ring rule like any other ring, so it becomes a tiny quad rather
 *     than vanishing. That is both simpler and monotone; a hole that disappeared while its
 *     outer ring shrank would change which way the fill went.
 *
 * ## The one exception: hiding a feature-capped line
 *
 * On a `vertex_err.feature_cap` artifact (a `--selector stroke` build) a line's codes are
 * capped at its own importance, so its MAX code is that importance and every vertex of an
 * unimportant line falls below a coarse threshold together. There the ladder's division of
 * labour is the other way round -- the codes ARE the selection -- so `hideGuard` (from
 * `manifest.ts`'s `featureCapGuard`: layer 0's lowest code) turns the floor off for such
 * lines: an innermost LINE list whose every code is `< min(qMin, hideGuard)` keeps ZERO
 * vertices. The `min` with layer 0's lowest code is what keeps the coarsest level whole, so
 * no view can go blank. Rings ignore `hideGuard` entirely. The feature keeps its row --
 * `lodLevel`, attributes and upper offsets are untouched -- with an empty list, which
 * deck.gl's path tesselator already sizes as zero (fewer than 2 points is an invalid path,
 * drawn as nothing and never picked); dropping the row instead would mean rebuilding every
 * per-feature array on each re-thin for no visible difference.
 *
 * The floor can only ever put back vertices the list already had, so a list at or below its
 * minimum is a fixed point of it -- a 4-vertex quad, or a 3-vertex ring in the source data,
 * comes back untouched however coarse the threshold, with nothing padded and nothing lost.
 *
 * Because nothing is removed, every offsets level ABOVE the vertex level is unchanged and is
 * passed through by reference, as are `lodLevel` and `attributes`: the only array that moves
 * is the innermost one. That is what makes a re-thin cheap as well as safe.
 *
 * ## Monotone, which is the property a layer relies on
 *
 * Thresholds are nested (docs/FORMAT.md: a coarser tolerance's kept set is a subset of a
 * finer one's) and the floor rule preserves that, so thinning at `q` and then at `q' >= q`
 * gives exactly what thinning at `q'` directly would -- pinned by a property test in
 * `test/simplify.test.ts`. Hiding keeps it: whether a line is hidden depends only on its
 * max code, which thinning never removes (the threshold keeps it if it is `>= q`, and the
 * floor's top-ranked pick is it otherwise), and `min(q, guard)` only rises with `q`. The
 * floor is what makes this need an argument rather than being
 * obvious, and the argument is: if thresholding at `q` keeps 4 or more of a ring's vertices
 * then it has kept all 3 of the ring's top-ranked ones (any of them missing would mean 3+
 * other vertices outrank it, contradicting its rank), so the ring's top-3 is unchanged in
 * the intermediate result; and if the floor fired at `q` then fewer than 3 vertices had
 * `code >= q`, so at `q' >= q` it fires again on both paths and selects the same three.
 *
 * Hand-written rather than expressed through {@link gatherRanges}: that walks whole
 * sub-RANGES of each level, and this picks individual vertices out of one -- so the two
 * share the shape of the problem but not the loop.
 *
 * @param lists whether the innermost lists are rings or lines; defaults to nesting depth's
 *              own answer (`>= 2` is rings). Get it from a manifest header with
 *              {@link vertexListKindFor}, which is what tells a depth-2 MultiLineString
 *              apart from a Polygon.
 * @param hideGuard a `feature_cap` artifact's layer-0 minimum code (`featureCapGuard`);
 *                  omitted never hides a line. See "The one exception" above.
 */
export function simplifyBatch(
  batch: FeatureBatch,
  qMin: number,
  lists?: VertexListKind,
  hideGuard?: number,
): FeatureBatch {
  const err = batch.vertexErr;
  // The two "nothing to do" tests that need nothing but the arguments come FIRST, so a
  // caller that is not thinning at all (`simplify: false`, or any artifact without the
  // column) does not so much as read `offsets` -- which is what keeps this an exact
  // pass-through for an artifact that carries no `vertex_err` column.
  if (err === undefined || qMin <= 0) return batch;
  const depth = batch.offsets.length;
  if (depth === 0) return batch;

  // A ring needs 4 vertices to enclose anything (first == last); a line needs 2, which the
  // 255 sentinels guarantee it always has. Depth 0-1 can never be a closed ring whatever a
  // caller passes, since a Polygon is depth 2 -- so `lists` can only ever LOWER the floor,
  // never raise it past what the nesting admits.
  const ringed = depth >= 2 && lists !== "lines";
  const minVertices = ringed ? 4 : 2;
  // Lines whose every code is below this are hidden outright; 0 (never) without a guard.
  const qHide = ringed || hideGuard === undefined ? 0 : Math.min(qMin, hideGuard);
  const inner = batch.offsets[depth - 1]!;
  const keep = new Uint8Array(batch.x.length);
  /** Reused across lists, so the floor does not allocate per ring over a million-vertex
   *  batch. Holds candidate indices while they are ranked. */
  const ranked: number[] = [];
  /** Vertices the THRESHOLD removed, before the floor gave any back -- a cheap "is this an
   *  identity?" pre-check, not the final count. */
  let thresholdDropped = 0;

  for (let l = 0; l < inner.length - 1; l++) {
    const from = inner[l]!;
    const to = inner[l + 1]!;
    if (to <= from) continue;
    if (qHide > 0) {
      let max = 0;
      for (let v = from; v < to; v++) if (err[v]! > max) max = err[v]!;
      if (max < qHide) { thresholdDropped += to - from; continue; }
    }
    let kept = 0;
    for (let v = from; v < to; v++) {
      if (err[v]! >= qMin) { keep[v] = 1; kept += 1; }
    }
    if (kept === to - from) continue;          // nothing thinned: leave it exactly as it was
    thresholdDropped += (to - from) - kept;
    if (kept >= minVertices) continue;

    // ---- the floor: put back the most important vertices this list has ----
    // Candidates are every vertex but the CLOSING one, which is added back unconditionally
    // so the result's last vertex is the list's own last -- for a ring, a duplicate of its
    // first, i.e. still closed.
    for (let v = from; v < to; v++) keep[v] = 0;
    ranked.length = 0;
    for (let v = from; v < to - 1; v++) ranked.push(v);
    // `(code desc, original index asc)`: a stable, total order, so two readers -- and one
    // reader at two thresholds -- pick the same vertices for a ring full of ties.
    ranked.sort((a, b) => (err[b]! - err[a]!) || (a - b));
    const take = Math.min(minVertices - 1, ranked.length);
    for (let i = 0; i < take; i++) keep[ranked[i]!] = 1;
    keep[to - 1] = 1;
  }

  // The common case at a deep zoom, and the one worth not copying a million coordinates
  // for: the threshold is below every vertex's error, so this is an identity.
  if (thresholdDropped === 0) return batch;

  let keptVertices = 0;
  for (let v = 0; v < keep.length; v++) keptVertices += keep[v]!;
  // The floor can restore vertices the threshold dropped, so "something was thinned" does
  // not imply "fewer vertices survive" -- a batch of nothing but minimal quads comes back
  // whole, and copying it would cost a GPU re-upload for an identical picture.
  if (keptVertices === batch.x.length) return batch;

  const x = new Float64Array(keptVertices);
  const y = new Float64Array(keptVertices);
  const vertexErr = new Uint8Array(keptVertices);
  const innerOffsets = new Int32Array(inner.length);
  let acc = 0;
  for (let l = 0; l < inner.length - 1; l++) {
    innerOffsets[l] = acc;
    for (let v = inner[l]!; v < inner[l + 1]!; v++) {
      if (keep[v] === 0) continue;
      x[acc] = batch.x[v]!;
      y[acc] = batch.y[v]!;
      vertexErr[acc] = err[v]!;
      acc += 1;
    }
  }
  innerOffsets[inner.length - 1] = acc;

  // Every level above the vertex level is unchanged -- no list lost a child and no feature
  // was removed (a hidden line is an empty list, not a missing one) -- so they are passed through by REFERENCE rather than rebuilt, and so are
  // the per-feature arrays. `offsets` itself is a fresh array only because its last entry
  // differs; the arrays inside it are the caller's own.
  const offsets = [...batch.offsets.slice(0, depth - 1), innerOffsets];
  return {
    lodLevel: batch.lodLevel,
    x, y, vertexErr, offsets,
    ...(batch.attributes === undefined ? {} : { attributes: batch.attributes }),
  };
}

// ---- Arrow construction ----------------------------------------------------------

type VertexStruct = Struct<{ x: Float64; y: Float64 }>;

function vertexStructData(x: Float64Array, y: Float64Array): Data<VertexStruct> {
  const xField = Field.new({ name: "x", type: new Float64(), nullable: false });
  const yField = Field.new({ name: "y", type: new Float64(), nullable: false });
  return makeData({
    type: new Struct([xField, yField]),
    length: x.length,
    children: [makeData({ type: new Float64(), data: x }), makeData({ type: new Float64(), data: y })],
  });
}

function wrapList<T extends DataType>(child: Data<T>, offsets: Int32Array, name: string): Data<List<T>> {
  const field = Field.new({ name, type: child.type, nullable: false });
  return makeData({ type: new List(field), length: offsets.length - 1, valueOffsets: offsets, child });
}

/** Point (depth 0): a bare `struct<x,y>`, one per feature. Structurally a valid GeoArrow
 *  Point per `@geoarrow/geoarrow-js`'s runtime `isPoint` check (see module docstring for
 *  why the return type is the precise `Struct` type rather than `ga.data.PointData`). */
export function buildPointGeometry(x: Float64Array, y: Float64Array): Data<VertexStruct> {
  return vertexStructData(x, y);
}

/** LineString (depth 1): `list<vertices: struct<x,y>>`, one list per feature.
 *  `offsets[0]` is vertex offsets per feature. */
export function buildLineStringGeometry(
  x: Float64Array,
  y: Float64Array,
  offsets: readonly [Int32Array],
): Data<List<VertexStruct>> {
  return wrapList(vertexStructData(x, y), offsets[0], "vertices");
}

/** Polygon (depth 2): `list<rings: list<vertices: struct<x,y>>>`.
 *  `offsets[0]` is ring offsets per feature (outer), `offsets[1]` is vertex offsets per
 *  ring (inner) -- outermost-first, matching {@link FeatureBatch}. */
export function buildPolygonGeometry(
  x: Float64Array,
  y: Float64Array,
  offsets: readonly [Int32Array, Int32Array],
): Data<List<List<VertexStruct>>> {
  const rings = wrapList(vertexStructData(x, y), offsets[1], "vertices");
  return wrapList(rings, offsets[0], "rings");
}

/** MultiPolygon (depth 3): `list<parts: list<rings: list<vertices: struct<x,y>>>>`.
 *  `offsets[0]` is part offsets per feature (outer), `offsets[1]` ring offsets per part,
 *  `offsets[2]` vertex offsets per ring (inner) -- outermost-first. Depth 3 is the deepest
 *  nesting the format produces, and what a building-footprint artifact usually needs. */
export function buildMultiPolygonGeometry(
  x: Float64Array,
  y: Float64Array,
  offsets: readonly [Int32Array, Int32Array, Int32Array],
): Data<List<List<List<VertexStruct>>>> {
  const rings = wrapList(vertexStructData(x, y), offsets[2], "vertices");
  const parts = wrapList(rings, offsets[1], "rings");
  return wrapList(parts, offsets[0], "parts");
}

function buildGeometryData(depth: GeometryDepth, batch: FeatureBatch): Data {
  switch (depth) {
    case 0:
      return buildPointGeometry(batch.x, batch.y);
    case 1:
      // Non-null: caller-supplied batch.offsets must have length === depth.
      return buildLineStringGeometry(batch.x, batch.y, [batch.offsets[0]!]);
    case 2:
      return buildPolygonGeometry(batch.x, batch.y, [batch.offsets[0]!, batch.offsets[1]!]);
    case 3:
      return buildMultiPolygonGeometry(batch.x, batch.y, [batch.offsets[0]!, batch.offsets[1]!, batch.offsets[2]!]);
  }
}

/**
 * Turn one decoded attribute column into Arrow `Data`, with the type INFERRED from the
 * values -- because nothing upstream carries it: `loaders-reader.ts` hands over plain
 * values, and the Parquet physical type does not travel with them.
 *
 * The mapping is deliberately explicit rather than left to `vectorFromArray`'s own
 * inference for one case that matters: an array of strings infers
 * `Dictionary<Int32, Utf8>`, which is a fine Arrow column and a bad one to hand a deck.gl
 * accessor, since `get(i)` then depends on the dictionary surviving every later concat.
 * `Utf8` is what a caller expects from a string column. Numbers become `Float64` (Parquet
 * INT32/INT64/FLOAT/DOUBLE all render the same way through an accessor, and a JS number is
 * already the lossy part), `bigint`s `Int64`, booleans `Bool`, `Date`s Arrow's inferred
 * timestamp, and an all-null column `Null` -- which is the honest type for "this column
 * exists and says nothing", rather than pretending it is numeric.
 *
 * Nested values (a struct, a list, another geometry column) throw. They would need their
 * own Arrow type built from a shape this function cannot see, and a deck.gl accessor has
 * nothing to do with one -- so a caller who asked for such a column gets told, rather than
 * an opaque failure from inside Arrow.
 */
function attributeData(name: string, column: AttributeColumn): Data {
  // A typed array already carries its type; Arrow's own inference is exactly right for it.
  if (ArrayBuffer.isView(column)) {
    // Non-null: `vectorFromArray` of a single array always produces exactly one chunk.
    return vectorFromArray(column as never).data[0]! as Data;
  }
  const values = Array.from({ length: column.length }, (_, i) => column[i]);
  const sample = values.find((v) => v !== null && v !== undefined);
  const kind = sample === undefined ? "null" : typeof sample;
  const build = (type: DataType | undefined): Data =>
    // Non-null: as above -- one input array, one output chunk.
    (type === undefined ? vectorFromArray(values as never) : vectorFromArray(values as never, type))
      .data[0]! as Data;
  switch (kind) {
    case "null": return build(new Null());
    case "string": return build(new Utf8());
    case "number": return build(new Float64());
    case "bigint": return build(new Int64());
    case "boolean": return build(new Bool());
    case "object":
      if (sample instanceof Date) return build(undefined);
      throw new Error(
        `geoarrow: attribute column "${name}" holds nested values ` +
          `(${Array.isArray(sample) ? "an array" : "an object"}), which this pipeline does not ` +
          "carry -- a deck.gl accessor has no use for one. Request a scalar column instead.",
      );
    default:
      throw new Error(`geoarrow: attribute column "${name}" holds ${kind} values, which Arrow cannot hold`);
  }
}

/**
 * The Arrow type {@link buildRecordBatch} gives an attribute column whose non-null values
 * look like `sample` -- by running `sample` through the very function a real column goes
 * through, so a schema announced up front cannot disagree with the batches read later
 * (`source.ts`'s `getSchema`). `null`/`undefined` answers `Null`, exactly as an all-null
 * column does; a nested sample throws, as the column would.
 */
export function attributeFieldType(name: string, sample: unknown): DataType {
  return attributeData(name, [sample]).type;
}

/**
 * Build an `apache-arrow` `RecordBatch` (`lod_level`, `geometry`, then any attribute
 * columns the batch carries) from a {@link FeatureBatch}, ready to hand to a
 * `@geoarrow/deck.gl-geoarrow` layer's `data` prop. The `geometry` field carries
 * `ARROW:extension:name` metadata so a layer that does not receive an explicit
 * `getPosition`/`getPath`/`getPolygon` accessor can find it by auto-inference (see module
 * docstring).
 *
 * Attribute fields are `nullable: true` regardless of what the Parquet said: a column
 * carried through this pipeline has been row-filtered and concatenated, and the honest
 * claim about the result is that a value may be missing. They come AFTER geometry so the
 * first two field indices are unchanged for any caller that reads them positionally.
 */
export function buildRecordBatch(depth: GeometryDepth, batch: FeatureBatch): RecordBatch {
  const geometryData = buildGeometryData(depth, batch);
  const geometryField = Field.new({
    name: "geometry",
    type: geometryData.type,
    nullable: false,
    metadata: new Map([["ARROW:extension:name", EXTENSION_NAME_BY_DEPTH[depth]]]),
  });
  const lodLevelField = Field.new({ name: "lod_level", type: new Uint8(), nullable: false });
  const lodLevelData = makeData({ type: new Uint8(), data: batch.lodLevel });

  const fields = [lodLevelField, geometryField];
  const children: Data[] = [lodLevelData, geometryData];
  for (const [name, column] of batch.attributes ?? []) {
    if (column.length !== batch.lodLevel.length) {
      throw new Error(
        `geoarrow: attribute column "${name}" has ${column.length} values for a batch of ` +
          `${batch.lodLevel.length} features`,
      );
    }
    const data = attributeData(name, column);
    fields.push(Field.new({ name, type: data.type, nullable: true }));
    children.push(data);
  }

  const schema = new Schema(fields);
  const rowData = makeData({
    type: new Struct(fields),
    length: batch.lodLevel.length,
    children,
  });
  return new RecordBatch(schema, rowData);
}
