/**
 * Pure-logic tests for `geoarrow.ts`: building nested Arrow `Data` at every documented
 * geometry depth (0 Point .. 3 MultiPolygon), `lod_level` filtering, and concatenation of
 * fetched row runs. Structural validity is checked against `@geoarrow/geoarrow-js`'s own
 * `isPoint`/`isLineString`/`isPolygon`/`isMultiPolygon` -- the same functions
 * `@geoarrow/deck.gl-geoarrow`'s layers use internally -- rather than a home-grown check,
 * so a passing test means the real consumer would recognize the geometry too.
 *
 * `isPoint`/`isLineString`/etc. take a bare `type: DataType` parameter (not the narrower
 * `ga.data.PointData` etc.), so calling them on our `Struct`-based (separated coordinate)
 * geometry types does not hit the type/runtime mismatch documented in `geoarrow.ts`'s
 * module docstring.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as ga from "@geoarrow/geoarrow-js";
import { DataType } from "apache-arrow";

import {
  EXTENSION_NAME_BY_DEPTH,
  buildLineStringGeometry,
  buildMultiPolygonGeometry,
  buildPointGeometry,
  buildPolygonGeometry,
  buildRecordBatch,
  concatFeatureBatches,
  selectLevel,
} from "../src/geoarrow.js";
import type { FeatureBatch } from "../src/geoarrow.js";

test("buildPointGeometry: depth 0, values round-trip, recognized as GeoArrow Point", () => {
  const x = new Float64Array([-118.24, -122.42, 151.21]);
  const y = new Float64Array([34.05, 37.77, -33.87]);
  const data = buildPointGeometry(x, y);

  assert.ok(ga.type.isPoint(data.type), "should structurally be a GeoArrow Point type");
  assert.equal(data.length, 3);
  // Struct children are in declared order: [x, y].
  assert.deepEqual(Array.from(data.children[0]!.values as Float64Array), Array.from(x));
  assert.deepEqual(Array.from(data.children[1]!.values as Float64Array), Array.from(y));
});

test("buildLineStringGeometry: depth 1, per-feature vertex grouping and values are correct", () => {
  // Two features: first has 2 vertices, second has 3.
  const x = new Float64Array([0, 1, 10, 11, 12]);
  const y = new Float64Array([0, 1, 10, 11, 12]);
  const offsets: [Int32Array] = [new Int32Array([0, 2, 5])];
  const data = buildLineStringGeometry(x, y, offsets);

  assert.ok(ga.type.isLineString(data.type), "should structurally be a GeoArrow LineString type");
  assert.equal(data.length, 2, "two features");
  assert.deepEqual(Array.from(data.valueOffsets), [0, 2, 5]);
  const vertices = data.children[0]!;
  assert.deepEqual(Array.from(vertices.children[0]!.values as Float64Array), Array.from(x));
  assert.deepEqual(Array.from(vertices.children[1]!.values as Float64Array), Array.from(y));
});

test("buildPolygonGeometry: depth 2, ring nesting (including a hole) is preserved", () => {
  // One feature, two rings (exterior + hole): 4 + 4 vertices.
  const x = new Float64Array([0, 4, 4, 0, 1, 2, 2, 1]);
  const y = new Float64Array([0, 0, 4, 4, 1, 1, 2, 2]);
  const offsets: [Int32Array, Int32Array] = [
    new Int32Array([0, 2]), // one feature, two rings
    new Int32Array([0, 4, 8]), // ring 0: vertices [0,4); ring 1: vertices [4,8)
  ];
  const data = buildPolygonGeometry(x, y, offsets);

  assert.ok(ga.type.isPolygon(data.type), "should structurally be a GeoArrow Polygon type");
  assert.equal(data.length, 1, "one feature");
  assert.deepEqual(Array.from(data.valueOffsets), [0, 2]);
  const rings = data.children[0]!;
  assert.equal(rings.length, 2, "two rings (exterior + hole)");
  assert.deepEqual(Array.from(rings.valueOffsets), [0, 4, 8]);
});

test("buildMultiPolygonGeometry: depth 3, part/ring/vertex nesting all present (real LA buildings are this shape)", () => {
  // One feature, two parts, each a single 3-vertex ring: the case an earlier attempt at
  // this project only handled depth 1-2 and would have failed on.
  const x = new Float64Array([0, 1, 2, 10, 11, 12]);
  const y = new Float64Array([0, 1, 0, 10, 11, 10]);
  const offsets: [Int32Array, Int32Array, Int32Array] = [
    new Int32Array([0, 2]), // one feature, two parts
    new Int32Array([0, 1, 2]), // each part has one ring
    new Int32Array([0, 3, 6]), // each ring has three vertices
  ];
  const data = buildMultiPolygonGeometry(x, y, offsets);

  assert.ok(ga.type.isMultiPolygon(data.type), "should structurally be a GeoArrow MultiPolygon type");

  // Depth 3: list<parts: list<rings: list<vertices: struct<x, y>>>>, mirroring the
  // Python writer's own depth assertion (packages/write/tests/test_vertex_stream_write.py).
  let depth = 0;
  let t: DataType = data.type;
  while (DataType.isList(t)) {
    depth += 1;
    t = t.children[0]!.type;
  }
  assert.equal(depth, 3);

  assert.equal(data.length, 1, "one feature");
  const parts = data.children[0]!;
  assert.equal(parts.length, 2, "two parts");
  const rings = parts.children[0]!;
  assert.equal(rings.length, 2, "two rings total (one per part)");
});

function makeLineBatch(lodLevel: number[], x: number[], y: number[], vertexOffsets: number[]): FeatureBatch {
  return {
    lodLevel: Uint8Array.from(lodLevel),
    x: Float64Array.from(x),
    y: Float64Array.from(y),
    offsets: [Int32Array.from(vertexOffsets)],
  };
}

test("selectLevel: depth 0 keeps only matching rows and their coordinates", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 1, 0, 2]),
    x: Float64Array.from([10, 20, 30, 40]),
    y: Float64Array.from([1, 2, 3, 4]),
    offsets: [],
  };
  const selected = selectLevel(batch, 0);
  assert.deepEqual(Array.from(selected.lodLevel), [0, 0]);
  assert.deepEqual(Array.from(selected.x), [10, 30]);
  assert.deepEqual(Array.from(selected.y), [1, 3]);
});

test("selectLevel: depth 1, feature grouping and lod_level filtering select the right rows", () => {
  // Three features at vertex offsets [0,2,5,7]: f0 has 2 verts, f1 has 3, f2 has 2.
  // f0 and f2 are level 0; f1 is level 1 and must be excluded.
  const batch = makeLineBatch(
    [0, 1, 0],
    [0, 1, 10, 11, 12, 20, 21],
    [0, 1, 10, 11, 12, 20, 21],
    [0, 2, 5, 7],
  );
  const selected = selectLevel(batch, 0);
  assert.deepEqual(Array.from(selected.lodLevel), [0, 0]);
  assert.equal(selected.offsets.length, 1);
  assert.deepEqual(Array.from(selected.offsets[0]!), [0, 2, 4], "renumbered offsets for the 2 kept features");
  assert.deepEqual(Array.from(selected.x), [0, 1, 20, 21], "f1's vertices are dropped");
  assert.deepEqual(Array.from(selected.y), [0, 1, 20, 21]);
});

test("selectLevel: depth 2, selecting a polygon feature keeps its exterior AND hole", () => {
  // Two features: f0 (level 0) has 2 rings (4+4 verts), f1 (level 1) has 1 ring (3 verts).
  const x = [0, 4, 4, 0, 1, 2, 2, 1, 100, 101, 102];
  const y = [0, 0, 4, 4, 1, 1, 2, 2, 100, 101, 100];
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 1]),
    x: Float64Array.from(x),
    y: Float64Array.from(y),
    offsets: [Int32Array.from([0, 2, 3]), Int32Array.from([0, 4, 8, 11])],
  };
  const selected = selectLevel(batch, 0);
  assert.deepEqual(Array.from(selected.lodLevel), [0]);
  assert.deepEqual(Array.from(selected.offsets[0]!), [0, 2], "one feature, two rings kept");
  assert.deepEqual(Array.from(selected.offsets[1]!), [0, 4, 8], "both rings' vertex spans kept");
  assert.deepEqual(Array.from(selected.x), [0, 4, 4, 0, 1, 2, 2, 1]);
});

test("selectLevel: depth 3, a MultiPolygon feature keeps every part", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 1]),
    x: Float64Array.from([0, 1, 2, 10, 11, 12, 900, 901, 902]),
    y: Float64Array.from([0, 1, 0, 10, 11, 10, 900, 901, 900]),
    offsets: [
      Int32Array.from([0, 2, 3]), // f0: 2 parts, f1: 1 part
      Int32Array.from([0, 1, 2, 3]), // one ring per part
      Int32Array.from([0, 3, 6, 9]), // three vertices per ring
    ],
  };
  const selected = selectLevel(batch, 0);
  assert.deepEqual(Array.from(selected.lodLevel), [0]);
  assert.deepEqual(Array.from(selected.offsets[0]!), [0, 2], "f0's two parts kept");
  assert.deepEqual(Array.from(selected.offsets[1]!), [0, 1, 2]);
  assert.deepEqual(Array.from(selected.offsets[2]!), [0, 3, 6]);
  assert.deepEqual(Array.from(selected.x), [0, 1, 2, 10, 11, 12], "f1 (the other multipolygon) dropped entirely");
});

test("concatFeatureBatches: merges two fetched row runs, renumbering offsets to the combined arrays", () => {
  const a = makeLineBatch([0], [0, 1], [0, 1], [0, 2]);
  const b = makeLineBatch([0, 0], [10, 11, 20, 21, 22], [10, 11, 20, 21, 22], [0, 2, 5]);
  const merged = concatFeatureBatches([a, b]);

  assert.deepEqual(Array.from(merged.lodLevel), [0, 0, 0]);
  assert.deepEqual(Array.from(merged.x), [0, 1, 10, 11, 20, 21, 22]);
  assert.deepEqual(Array.from(merged.offsets[0]!), [0, 2, 4, 7], "b's offsets shifted by a's 2 vertices");
});

test("concatFeatureBatches: a single part is returned as-is (no unnecessary copy of shape)", () => {
  const only = makeLineBatch([0], [0, 1], [0, 1], [0, 2]);
  const merged = concatFeatureBatches([only]);
  assert.equal(merged, only);
});

test("buildRecordBatch: schema carries lod_level + geometry, geometry tagged with the right GeoArrow extension name", () => {
  const batch = makeLineBatch([0, 0], [0, 1, 10, 11, 12], [0, 1, 10, 11, 12], [0, 2, 5]);
  const rb = buildRecordBatch(1, batch);

  assert.equal(rb.numRows, 2);
  assert.deepEqual(rb.schema.fields.map((f) => f.name), ["lod_level", "geometry"]);
  const geometryField = rb.schema.fields.find((f) => f.name === "geometry")!;
  assert.equal(geometryField.metadata.get("ARROW:extension:name"), EXTENSION_NAME_BY_DEPTH[1]);
  assert.ok(ga.type.isLineString(geometryField.type));
});
