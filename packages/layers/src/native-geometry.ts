/**
 * The pure half of the native layers (see `deck-native.ts`):
 * turn one row group's GeoArrow `RecordBatch` into the flat buffers deck.gl's own
 * PathLayer / SolidPolygonLayer accept as binary attributes, and triangulate polygons.
 *
 * No deck.gl import, so it runs under `node --test`.
 *
 * - Coordinates are interleaved ONCE per batch into a `Float64Array` (deck.gl splits fp64
 *   positions into high/low parts itself). `Struct<x,y>` (what `geoarrow.ts` builds) and `FixedSizeList<2>` (what
 *   a plain GeoParquet read can hand over) are both accepted.
 * - Offsets are resolved down to VERTEX indices, which is what deck.gl's `startIndices`
 *   mean; a multi-geometry explodes into one drawn primitive per part, with a lookup back to
 *   its row (`toRow`, `polyToRow`, `ringToRow`) for accessors and picking.
 * - Results are cached per `RecordBatch` object: a row group's batch is immutable (see
 *   `layers.ts`'s `state.rowGroups`), and keeping the same flat buffers is what lets deck.gl
 *   skip re-uploading a row group a pan or a sublayer rebuild keeps.
 */
import type { Data, RecordBatch } from "apache-arrow";
import { earcut } from "@math.gl/geometry/polygon";
import { geoArrowType } from "./geometry-types.js";
import type { GeoArrowType } from "./geometry-types.js";

/** Flat polygon buffers: the fill draws one primitive per POLYGON (a MultiPolygon's parts are
 *  separate), the outline one path per RING (holes included). */
export interface FlatPolygons {
  readonly nPoly: number;
  /** Vertex start of each polygon, plus the end: SolidPolygonLayer's `startIndices`. */
  readonly polyStarts: Int32Array;
  /** Vertex start of each ring, plus the end: the outline PathLayer's `startIndices`. */
  readonly ringOffsets: Int32Array;
  /** Ring start of each polygon, plus the end (where its holes are). */
  readonly polyRingOffsets: Int32Array;
  /** Polygon -> batch row; absent for Polygon, where they are the same. */
  readonly polyToRow?: Uint32Array;
  /** Ring -> batch row. */
  readonly ringToRow: Uint32Array;
}

export interface FlatGeometry {
  readonly batch: RecordBatch;
  readonly type: GeoArrowType;
  /** Interleaved xy for every vertex of the batch. */
  readonly positions: Float64Array;
  /** Primitives drawn: points for Point/MultiPoint, rows for LineString, parts for
   *  MultiLineString, polygons (parts) for Polygon/MultiPolygon. */
  readonly length: number;
  /** Lines only: vertex start of each path, plus the end. */
  readonly startIndices?: Int32Array;
  /** Lines and points: path / point -> batch row, when a row explodes into several
   *  (MultiLineString, MultiPoint). */
  readonly toRow?: Uint32Array;
  /** Polygons only. */
  readonly poly?: FlatPolygons;
  /** Binary `data` objects built lazily by `deck-native.ts`, kept here so their identity is as
   *  stable as the batch's. */
  readonly bin: Record<string, unknown>;
}

/** The batch's geometry column (the first field carrying a renderable `geoarrow.*` tag). */
export function geometryOf(batch: RecordBatch): { data: Data; type: GeoArrowType } {
  const fields = batch.schema.fields;
  for (let i = 0; i < fields.length; i++) {
    const type = geoArrowType(fields[i]!.metadata.get("ARROW:extension:name"));
    if (type === undefined) continue;
    const vector = batch.getChildAt(i)!;
    if (vector.data.length !== 1) {
      throw new Error(`co-geoparquet layers: geometry column has ${vector.data.length} chunks; expected 1`);
    }
    return { data: vector.data[0]!, type };
  }
  throw new Error("co-geoparquet layers: RecordBatch has no geoarrow.* geometry column");
}

/** `Struct<x,y>` or `FixedSizeList<2>` coordinates -> interleaved xy. */
export function interleave(coords: Data): Float64Array {
  const children = coords.children;
  const n = coords.length;
  const o = coords.offset;
  if (children.length === 2) {
    const x = children[0]!.values as Float64Array;
    const y = children[1]!.values as Float64Array;
    const out = new Float64Array(2 * n);
    for (let i = 0, j = 0; i < n; i++, j += 2) {
      out[j] = x[o + i]!;
      out[j + 1] = y[o + i]!;
    }
    return out;
  }
  const size = (coords.type as unknown as { listSize?: number }).listSize;
  if (children.length !== 1 || size !== 2) {
    throw new Error(`co-geoparquet layers: only XY coordinates are supported (got ${String(coords.type)})`);
  }
  const values = children[0]!.values as Float64Array | Float32Array;
  const f64 = values instanceof Float64Array ? values : Float64Array.from(values);
  return f64.subarray(2 * o, 2 * (o + n));
}

/** A list's value offsets for exactly its own rows (`length + 1` entries). */
export function offsetsOf(list: Data): Int32Array {
  const v = list.valueOffsets as Int32Array;
  return v.subarray(list.offset, list.offset + list.length + 1);
}

/** Offsets -> owner of each child: `[0,2,5]` -> `[0,0,1,1,1]`. */
export function invert(offsets: Int32Array): Uint32Array {
  const base = offsets[0] ?? 0;
  const out = new Uint32Array((offsets[offsets.length - 1] ?? 0) - base);
  for (let i = 0; i < offsets.length - 1; i++) out.fill(i, offsets[i]! - base, offsets[i + 1]! - base);
  return out;
}

/** `out[i] = inner[outer[i]]`: compose two offset levels. */
export function resolve(outer: Int32Array, inner: Int32Array): Int32Array {
  const out = new Int32Array(outer.length);
  for (let i = 0; i < outer.length; i++) out[i] = inner[outer[i]!]!;
  return out;
}

/** Vertices in the batch's geometry, without flattening it -- the cost the per-frame
 *  admission in `deck-native.ts` charges. */
export function vertexCount(batch: RecordBatch): number {
  let d = geometryOf(batch).data;
  while (d.valueOffsets !== undefined && d.children.length === 1) d = d.children[0]!;
  return d.length;
}

const flatCache = new WeakMap<RecordBatch, FlatGeometry>();

/** Flatten any of the six GeoArrow geometry types. Cached per batch. */
export function flatten(batch: RecordBatch): FlatGeometry {
  const hit = flatCache.get(batch);
  if (hit !== undefined) return hit;
  const { data, type } = geometryOf(batch);
  let flat: FlatGeometry;
  switch (type.extensionName) {
    case "geoarrow.point":
      flat = { batch, type, positions: interleave(data), length: data.length, bin: {} };
      break;
    case "geoarrow.multipoint": {
      const positions = interleave(data.children[0]!);
      flat = { batch, type, positions, length: positions.length / 2, toRow: invert(offsetsOf(data)), bin: {} };
      break;
    }
    case "geoarrow.linestring":
      flat = {
        batch, type, positions: interleave(data.children[0]!), length: data.length,
        startIndices: offsetsOf(data), bin: {},
      };
      break;
    case "geoarrow.multilinestring": {
      const lines = data.children[0]!;
      flat = {
        batch, type, positions: interleave(lines.children[0]!), length: lines.length,
        startIndices: offsetsOf(lines), toRow: invert(offsetsOf(data)), bin: {},
      };
      break;
    }
    case "geoarrow.polygon":
    case "geoarrow.multipolygon": {
      const multi = type.extensionName === "geoarrow.multipolygon";
      const polys = multi ? data.children[0]! : data;
      const rings = polys.children[0]!;
      const ringOffsets = offsetsOf(rings);
      const polyRingOffsets = offsetsOf(polys);
      const polyToRow = multi ? invert(offsetsOf(data)) : undefined;
      const ringToPoly = invert(polyRingOffsets);
      let ringToRow = ringToPoly;
      if (polyToRow !== undefined) {
        ringToRow = new Uint32Array(ringToPoly.length);
        for (let i = 0; i < ringToPoly.length; i++) ringToRow[i] = polyToRow[ringToPoly[i]!]!;
      }
      flat = {
        batch, type, positions: interleave(rings.children[0]!), length: polys.length,
        poly: {
          nPoly: polys.length,
          polyStarts: resolve(polyRingOffsets, ringOffsets),
          ringOffsets, polyRingOffsets, ringToRow,
          ...(polyToRow === undefined ? {} : { polyToRow }),
        },
        bin: {},
      };
      break;
    }
    default:
      throw new Error(`co-geoparquet layers: ${type.extensionName} is not a geometry this package draws`);
  }
  flatCache.set(batch, flat);
  return flat;
}

/**
 * Earcut every polygon into ONE index buffer over the batch's whole vertex buffer -- the
 * `indices` attribute SolidPolygonLayer takes with `_normalize: false`, which skips its own
 * per-polygon tessellation. Rings after a polygon's first are its holes.
 */
export function triangulate(coords: Float64Array, ringOffsets: Int32Array, polyRingOffsets: Int32Array): Uint32Array {
  const nPoly = polyRingOffsets.length - 1;
  const total = (ringOffsets[ringOffsets.length - 1] ?? 0) - (ringOffsets[0] ?? 0);
  let out = new Uint32Array(Math.max(16, total * 3));
  let n = 0;
  const holes: number[] = [];
  for (let p = 0; p < nPoly; p++) {
    const r0 = polyRingOffsets[p]!;
    const r1 = polyRingOffsets[p + 1]!;
    if (r1 <= r0) continue;
    const start = ringOffsets[r0]!;
    const end = ringOffsets[r1]!;
    holes.length = 0;
    for (let r = r0 + 1; r < r1; r++) holes.push(ringOffsets[r]! - start);
    const tri = earcut(coords.subarray(2 * start, 2 * end), holes.length > 0 ? holes : undefined, 2);
    if (n + tri.length > out.length) {
      const grown = new Uint32Array(Math.max(out.length * 2, n + tri.length));
      grown.set(out.subarray(0, n));
      out = grown;
    }
    for (let i = 0; i < tri.length; i++) out[n++] = tri[i]! + start;
  }
  return out.slice(0, n);
}

const triCache = new WeakMap<FlatGeometry, Uint32Array>();

/** {@link triangulate} for a flattened polygon batch, cached with it. */
export function trianglesFor(flat: FlatGeometry): Uint32Array {
  const hit = triCache.get(flat);
  if (hit !== undefined) return hit;
  const p = flat.poly;
  if (p === undefined) throw new Error("co-geoparquet layers: trianglesFor needs a polygon batch");
  const tri = triangulate(flat.positions, p.ringOffsets, p.polyRingOffsets);
  triCache.set(flat, tri);
  return tri;
}

/**
 * A reader for an Arrow-column accessor, by batch ROW, or `null` when `value` is not one.
 *
 * Takes an `arrow.Data` (`FixedSizeList<Uint8>` for colours,
 * a float for numbers) -- and an `arrow.Vector` of the same. Duck-typed, so this module
 * needs no runtime apache-arrow import and does not trip over a second copy of the library.
 * A plain array or typed array is a constant, not a column.
 */
export function arrowColumnReader(value: unknown): ((row: number) => unknown) | null {
  if (typeof value !== "object" || value === null || Array.isArray(value) || ArrayBuffer.isView(value)) return null;
  const v = value as {
    get?: (i: number) => unknown;
    type?: { typeId?: unknown; listSize?: number };
    children?: { values?: ArrayLike<number> & { subarray(a: number, b: number): ArrayLike<number> } }[];
    values?: ArrayLike<unknown>;
  };
  if (typeof v.type?.typeId !== "number") return null;
  if (typeof v.get === "function") {
    const get = v.get.bind(value);
    return (row) => {
      const item = get(row);
      return item !== null && typeof item === "object" ? Array.from(item as Iterable<unknown>) : item;
    };
  }
  // `values` already starts at this Data's first row: arrow-js slices the buffer itself
  // when it slices a Data, so `offset` must not be added again.
  const size = v.type.listSize;
  if (typeof size === "number") {
    const values = v.children?.[0]?.values;
    if (values === undefined) return null;
    return (row) => Array.from(values.subarray(row * size, (row + 1) * size));
  }
  const values = v.values;
  if (values === undefined) return null;
  return (row) => values[row];
}

/** deck.gl accessor for drawn object `i`, reading row `toRow[i]` (or row `i` when every
 *  object is a row). deck.gl's own Arrow handling indexes by OBJECT, which is not the row
 *  once a multi-geometry is split into parts or a polygon's rings are drawn as outlines. */
export function wrapArrowColumn(read: (row: number) => unknown, toRow: Uint32Array | undefined) {
  return (_object: unknown, objectInfo: { index: number }) =>
    read(toRow === undefined ? objectInfo.index : toRow[objectInfo.index]!);
}
