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
 *   2. Selecting which features belong at a given `lod_level` -- cogp's own semantics,
 *      not something any GeoArrow layer has an opinion about.
 *
 * Both operate on {@link FeatureBatch}, the shape any Parquet reader (hyparquet,
 * parquet-wasm, ...) would hand back after decoding a row range of the `geometry` +
 * `lod_level` columns -- deliberately NOT a hyparquet-specific type, so this package
 * does not need a Parquet-reading dependency of its own. See `view-plan.ts` for the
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

/** GeoArrow list-nesting depth of the `geometry` column: 0 = Point, 1 = LineString,
 *  2 = Polygon, 3 = MultiPolygon. Matches docs/FORMAT.md's "Output encoding". */
export type GeometryDepth = 0 | 1 | 2 | 3;

export type GeometryFamily = "Point" | "LineString" | "Polygon" | "MultiPolygon";

/** The GeoArrow extension name written to the `geometry` field's `ARROW:extension:name`
 *  metadata, keyed by nesting depth -- what `@geoarrow/deck.gl-geoarrow`'s layers key
 *  their auto-inference off (see its `utils/utils.ts: findGeometryColumnIndex`). */
export const EXTENSION_NAME_BY_DEPTH: Readonly<Record<GeometryDepth, string>> = {
  0: "geoarrow.point",
  1: "geoarrow.linestring",
  2: "geoarrow.polygon",
  3: "geoarrow.multipolygon",
};

export const FAMILY_BY_DEPTH: Readonly<Record<GeometryDepth, GeometryFamily>> = {
  0: "Point",
  1: "LineString",
  2: "Polygon",
  3: "MultiPolygon",
};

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
   * Passthrough ATTRIBUTE columns a caller asked to carry (`hyparquet.ts`'s
   * `createHyparquetFetcher({ columns })`), one entry per column, each aligned with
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
}

/** One decoded attribute column: per-feature values in whatever container the Parquet
 *  reader produced. hyparquet yields ordinary JS arrays (of `number`, `string`, `boolean`,
 *  `bigint`, `Date`, or `null`); a different reader might yield a typed array, which
 *  {@link buildRecordBatch} handles too. */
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
 */
function gatherRanges(
  offsetsChain: readonly Int32Array[],
  depthIdx: number,
  ranges: readonly (readonly [number, number])[],
  x: Float64Array,
  y: Float64Array,
): { offsets: Int32Array[]; x: Float64Array; y: Float64Array } {
  if (depthIdx >= offsetsChain.length) {
    let total = 0;
    for (const [s, e] of ranges) total += e - s;
    const outX = new Float64Array(total);
    const outY = new Float64Array(total);
    let o = 0;
    for (const [s, e] of ranges) {
      outX.set(x.subarray(s, e), o);
      outY.set(y.subarray(s, e), o);
      o += e - s;
    }
    return { offsets: [], x: outX, y: outY };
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
  const inner = gatherRanges(offsetsChain, depthIdx + 1, childRanges, x, y);
  return { offsets: [newOffsets, ...inner.offsets], x: inner.x, y: inner.y };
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
 * depth 0-3. This is cogp's own semantics -- no GeoArrow-consuming layer knows what
 * `lod_level` means -- so it stays hand-written, unlike geometry parsing/drawing.
 *
 * Depth-generic on purpose: an earlier attempt at this project's geometry handling
 * special-cased nesting depths 1-2 and would have failed on every depth-3 MultiPolygon
 * (real LA building footprints). This walks `offsets` however deep it goes.
 *
 * A batch every row of which is ALREADY at `level` is returned unchanged, which is not a
 * micro-optimization but the common case: a cogp row group never straddles LOD levels, so
 * for a well-formed artifact this filter has always been an identity that copied every
 * coordinate to prove it. On the footer-free read path it is identity by construction --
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

  if (batch.offsets.length === 0) {
    const x = new Float64Array(keep.length);
    const y = new Float64Array(keep.length);
    const lodLevel = new Uint8Array(keep.length);
    keep.forEach((srcIdx, i) => {
      // Non-null: srcIdx is always a valid index into batch.x/y/lodLevel (same length).
      x[i] = batch.x[srcIdx]!;
      y[i] = batch.y[srcIdx]!;
      lodLevel[i] = batch.lodLevel[srcIdx]!;
    });
    return { lodLevel, x, y, offsets: [], ...(attributes === undefined ? {} : { attributes }) };
  }

  // One unit range per kept FEATURE: `gatherRanges` walks the offsets chain from there, so
  // the same indices that select attributes above select geometry here.
  const gathered = gatherRanges(batch.offsets, 0, keep.map((i) => [i, i + 1] as const), batch.x, batch.y);
  return {
    lodLevel: new Uint8Array(keep.length).fill(level),
    x: gathered.x,
    y: gathered.y,
    offsets: gathered.offsets,
    ...(attributes === undefined ? {} : { attributes }),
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
  let co = 0;
  for (const p of parts) {
    x.set(p.x, co);
    y.set(p.y, co);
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
  return { lodLevel, x, y, offsets, ...(attributes === undefined ? {} : { attributes }) };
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
 *  `offsets[2]` vertex offsets per ring (inner) -- outermost-first. Depth 3 is the case
 *  that matters most: real LA building footprints are MultiPolygon. */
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
 * values -- because nothing upstream knows it: `hyparquet.ts` hands over whatever
 * hyparquet's decoder produced for the column, and neither this package nor its caller is
 * told the Parquet physical type.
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
