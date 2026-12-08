/**
 * `native-geometry.ts` -- the flattening and earcut behind the native layers
 * (`deck-native.ts`). It has no deck.gl import, so unlike `deck-native.ts` and
 * `layers.ts` it runs under plain `node --test`.
 *
 * What is checked is the bookkeeping deck.gl cannot check for us: that `startIndices` are
 * VERTEX indices into the one interleaved buffer, and that every drawn primitive (a path, a
 * polygon part, a ring) maps back to the right batch row for accessors and picking.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Field, Float32, FixedSizeList, RecordBatch, Schema, makeData, makeVector, Uint8 } from "apache-arrow";

import { buildRecordBatch } from "../src/geoarrow.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import { arrowColumnReader, flatten, invert, resolve, triangulate, trianglesFor, vertexCount, wrapArrowColumn } from "../src/native-geometry.js";

const arr = (a: ArrayLike<number>): number[] => Array.from(a);

/** Two LineStrings: 3 + 2 vertices. */
function lines(): FeatureBatch {
  return {
    lodLevel: Uint8Array.from([0, 1]),
    x: Float64Array.from([0, 1, 2, 10, 11]),
    y: Float64Array.from([0, 1, 0, 10, 11]),
    offsets: [Int32Array.from([0, 3, 5])],
  };
}

/** Row 0: a 4x4 square with a 2x2 hole (two closed rings); row 1: a closed triangle. */
function polygons(): FeatureBatch {
  const outer = [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]];
  const hole = [[1, 1], [1, 3], [3, 3], [3, 1], [1, 1]];
  const tri = [[10, 10], [12, 10], [11, 12], [10, 10]];
  const all = [...outer, ...hole, ...tri];
  return {
    lodLevel: Uint8Array.from([0, 0]),
    x: Float64Array.from(all.map((p) => p[0]!)),
    y: Float64Array.from(all.map((p) => p[1]!)),
    // rings per feature, then vertices per ring
    offsets: [Int32Array.from([0, 2, 3]), Int32Array.from([0, 5, 10, 14])],
  };
}

/** Row 0: two parts (the holed square, the triangle); row 1: one part (another triangle). */
function multiPolygons(): FeatureBatch {
  const p = polygons();
  const extra = [[20, 20], [22, 20], [21, 22], [20, 20]];
  return {
    lodLevel: Uint8Array.from([0, 0]),
    x: Float64Array.from([...p.x, ...extra.map((q) => q[0]!)]),
    y: Float64Array.from([...p.y, ...extra.map((q) => q[1]!)]),
    // parts per feature, rings per part, vertices per ring
    offsets: [Int32Array.from([0, 2, 3]), Int32Array.from([0, 2, 3, 4]), Int32Array.from([0, 5, 10, 14, 18])],
  };
}

test("invert/resolve: offsets to owners, and composing two offset levels", () => {
  assert.deepEqual(arr(invert(Int32Array.from([0, 2, 5]))), [0, 0, 1, 1, 1]);
  assert.deepEqual(arr(invert(Int32Array.from([0, 0, 1]))), [1], "an empty list owns nothing");
  assert.deepEqual(arr(resolve(Int32Array.from([0, 2, 3]), Int32Array.from([0, 5, 10, 14]))), [0, 10, 14]);
});

test("flatten: LineString -> interleaved xy, vertex startIndices, no row map", () => {
  const flat = flatten(buildRecordBatch(1, lines()));
  assert.equal(flat.type.extensionName, "geoarrow.linestring");
  assert.equal(flat.length, 2);
  assert.deepEqual(arr(flat.positions), [0, 0, 1, 1, 2, 0, 10, 10, 11, 11]);
  assert.deepEqual(arr(flat.startIndices!), [0, 3, 5]);
  assert.equal(flat.toRow, undefined);
  assert.equal(flat.poly, undefined);
});

test("flatten: MultiLineString explodes into one path per part, mapped back to its row", () => {
  // Same physical layout as a Polygon (List<List<xy>>); only the tag differs.
  const batch = buildRecordBatch(2, polygons());
  batch.schema.fields.find((f) => f.name === "geometry")!.metadata.set("ARROW:extension:name", "geoarrow.multilinestring");
  const flat = flatten(batch);
  assert.equal(flat.length, 3, "three parts");
  assert.deepEqual(arr(flat.startIndices!), [0, 5, 10, 14]);
  assert.deepEqual(arr(flat.toRow!), [0, 0, 1], "row 0 has two parts, row 1 one");
});

test("flatten: Polygon with a hole -> polygon starts, ring starts, ring->row", () => {
  const flat = flatten(buildRecordBatch(2, polygons()));
  const p = flat.poly!;
  assert.equal(flat.length, 2);
  assert.equal(p.nPoly, 2);
  assert.deepEqual(arr(p.polyStarts), [0, 10, 14], "row 0 spans both of its rings");
  assert.deepEqual(arr(p.ringOffsets), [0, 5, 10, 14]);
  assert.deepEqual(arr(p.polyRingOffsets), [0, 2, 3]);
  assert.deepEqual(arr(p.ringToRow), [0, 0, 1], "the hole belongs to row 0");
  assert.equal(p.polyToRow, undefined, "a Polygon's parts ARE its rows");
  assert.equal(flat.positions.length, 28);
});

test("flatten: MultiPolygon -> one fill primitive per part, parts and rings mapped to rows", () => {
  const flat = flatten(buildRecordBatch(3, multiPolygons()));
  const p = flat.poly!;
  assert.equal(flat.type.extensionName, "geoarrow.multipolygon");
  assert.equal(p.nPoly, 3, "three parts drawn");
  assert.deepEqual(arr(p.polyStarts), [0, 10, 14, 18]);
  assert.deepEqual(arr(p.polyToRow!), [0, 0, 1]);
  assert.deepEqual(arr(p.ringToRow), [0, 0, 0, 1], "outer + hole + triangle of row 0, then row 1");
});

test("flatten: cached per batch, so the binary data handed to deck.gl keeps its identity", () => {
  const batch = buildRecordBatch(2, polygons());
  assert.equal(flatten(batch), flatten(batch));
  assert.equal(trianglesFor(flatten(batch)), trianglesFor(flatten(batch)));
});

test("flatten: points interleave one position per row, with no row map", () => {
  const points: FeatureBatch = { lodLevel: Uint8Array.from([0, 0]), x: Float64Array.from([1, 3]), y: Float64Array.from([2, 4]), offsets: [] };
  const flat = flatten(buildRecordBatch(0, points));
  assert.equal(flat.length, 2);
  assert.deepEqual(arr(flat.positions), [1, 2, 3, 4]);
  assert.equal(flat.toRow, undefined);
});

test("flatten: a multipoint draws one position per point, each mapped to its row", () => {
  // Built as linestrings (same nesting), then retagged: co-geoparquet never writes multipoint,
  // but a plain GeoParquet can carry it.
  const batch = buildRecordBatch(1, lines());
  const fields = batch.schema.fields.map((f) =>
    f.name === "geometry" ? new Field(f.name, f.type, f.nullable, new Map([["ARROW:extension:name", "geoarrow.multipoint"]])) : f);
  const retagged = new RecordBatch(new Schema(fields, batch.schema.metadata), batch.data);
  const flat = flatten(retagged);
  assert.equal(flat.type.extensionName, "geoarrow.multipoint");
  assert.equal(flat.length, 5);
  assert.equal(flat.positions.length, 10);
  assert.deepEqual(arr(flat.toRow!), [0, 0, 0, 1, 1]);
});

test("vertexCount: counts vertices without flattening", () => {
  assert.equal(vertexCount(buildRecordBatch(1, lines())), 5);
  assert.equal(vertexCount(buildRecordBatch(3, multiPolygons())), 18);
});

test("triangulate: a square with a square hole is 8 triangles; indices are GLOBAL vertex indices", () => {
  const flat = flatten(buildRecordBatch(2, polygons()));
  const tri = trianglesFor(flat);
  // square-with-hole: 8 triangles; closed triangle: 1
  assert.equal(tri.length, (8 + 1) * 3);
  // The triangle feature's indices point at ITS vertices (10..13), not at 0..3.
  const last = arr(tri.subarray(tri.length - 3));
  assert.ok(last.every((i) => i >= 10 && i < 14), `triangle feature indices ${last}`);
  // No triangle may use a vertex of the hole's interior: every index of row 0 is < 10.
  assert.ok(arr(tri.subarray(0, 24)).every((i) => i < 10));
  // Area check: the holed square's triangles cover 16 - 4 = 12.
  let area = 0;
  const xy = flat.positions;
  for (let t = 0; t < 24; t += 3) {
    const [a, b, c] = [tri[t]!, tri[t + 1]!, tri[t + 2]!];
    area += Math.abs((xy[2 * b]! - xy[2 * a]!) * (xy[2 * c + 1]! - xy[2 * a + 1]!) - (xy[2 * c]! - xy[2 * a]!) * (xy[2 * b + 1]! - xy[2 * a + 1]!)) / 2;
  }
  assert.equal(area, 12);
});

test("triangulate: MultiPolygon parts are triangulated separately", () => {
  const flat = flatten(buildRecordBatch(3, multiPolygons()));
  const p = flat.poly!;
  const tri = triangulate(flat.positions, p.ringOffsets, p.polyRingOffsets);
  assert.equal(tri.length, (8 + 1 + 1) * 3);
  assert.ok(arr(tri.subarray(tri.length - 3)).every((i) => i >= 14 && i < 18));
});

test("wrapArrowColumn: a per-row colour column, as Data or Vector, is read through the part -> row map", () => {
  const data = makeData({
    type: new FixedSizeList(4, new Field("c", new Uint8())),
    length: 3,
    nullCount: 0,
    child: makeData({ type: new Uint8(), data: Uint8Array.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]) }),
  });
  const rows = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]];
  for (const column of [data, makeVector(data)]) {
    const read = arrowColumnReader(column)!;
    assert.ok(read, "recognised as a column");
    const toRow = flatten(buildRecordBatch(3, multiPolygons())).poly!.polyToRow!;
    assert.deepEqual(arr(toRow), [0, 0, 1], "row 0 draws two parts, so part 1 is not row 1");
    const get = wrapArrowColumn(read, toRow);
    assert.deepEqual([0, 1, 2].map((part) => get(null, { index: part })), [rows[0], rows[0], rows[1]]);
    // One object per row: the object index is the row.
    assert.deepEqual(wrapArrowColumn(read, undefined)(null, { index: 2 }), rows[2]);
  }
  // A sliced Data reads from its own first row.
  assert.deepEqual(arrowColumnReader(data.slice(1, 2))!(0), rows[1]);
  // A float column (GeoArrow's FloatAccessor).
  const widths = makeData({ type: new Float32(), data: Float32Array.from([1, 2.5, 4]) });
  assert.equal(arrowColumnReader(widths)!(1), 2.5);
  assert.equal(arrowColumnReader(widths.slice(2, 1))!(0), 4);
  // Constants are not columns.
  assert.equal(arrowColumnReader([255, 0, 0]), null);
  assert.equal(arrowColumnReader(Uint8Array.of(1)), null);
  assert.equal(arrowColumnReader(null), null);
});
