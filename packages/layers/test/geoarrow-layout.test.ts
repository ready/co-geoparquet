/**
 * `assertGeoArrowLayout` -- checking a batch's geometry column against the GeoArrow
 * extension tag it claims, using `@loaders.gl/geoarrow`'s `getGeoArrowGeometryInfo`.
 *
 * The tag and the physical Arrow type are two independent assertions about the same
 * column, and nothing upstream forces them to agree. For an artifact THIS package built
 * they always do (`geoarrow.ts`'s `buildRecordBatch` derives the tag from the depth it
 * just built), so the interesting case is the plain path: `plain.ts` reads arbitrary
 * third-party GeoParquet, where a column tagged `geoarrow.multipolygon` over a
 * Polygon-shaped Arrow type is a file someone else wrote wrong. Un-caught, that reaches
 * `@geoarrow/deck.gl-geoarrow` as a nesting level it does not expect and draws garbage or
 * throws from inside the layer, where the message names nothing a user can act on.
 *
 * `layers.ts` is not imported here for the usual reason (see its docstring): it pulls in
 * `@geoarrow/deck.gl-geoarrow`, whose `dist/layers/a5-layer.js` is broken under plain Node
 * ESM. `layer-support.ts` and `@loaders.gl/geoarrow` both import cleanly, so this runs
 * directly under `node --test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertGeoArrowLayout } from "../src/layer-support.js";
import { buildRecordBatch } from "../src/geoarrow.js";
import type { FeatureBatch } from "../src/geoarrow.js";

function pointBatch(): FeatureBatch {
  return { lodLevel: Uint8Array.from([0]), x: Float64Array.from([-118.24]), y: Float64Array.from([34.05]), offsets: [] };
}

function lineBatch(): FeatureBatch {
  return {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1]),
    y: Float64Array.from([0, 1]),
    offsets: [Int32Array.from([0, 2])],
  };
}

function polygonBatch(): FeatureBatch {
  return {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 1, 0]),
    y: Float64Array.from([0, 0, 1, 1]),
    offsets: [Int32Array.from([0, 1]), Int32Array.from([0, 4])],
  };
}

function multiPolygonBatch(): FeatureBatch {
  return {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 1, 0]),
    y: Float64Array.from([0, 0, 1, 1]),
    offsets: [Int32Array.from([0, 1]), Int32Array.from([0, 1]), Int32Array.from([0, 4])],
  };
}

test("assertGeoArrowLayout: every depth this package writes passes its own tag", () => {
  assert.doesNotThrow(() => assertGeoArrowLayout(buildRecordBatch(0, pointBatch())));
  assert.doesNotThrow(() => assertGeoArrowLayout(buildRecordBatch(1, lineBatch())));
  assert.doesNotThrow(() => assertGeoArrowLayout(buildRecordBatch(2, polygonBatch())));
  assert.doesNotThrow(() => assertGeoArrowLayout(buildRecordBatch(3, multiPolygonBatch())));
});

test("assertGeoArrowLayout: a tag claiming deeper nesting than the Arrow type has throws, naming both", () => {
  // A Polygon-shaped column (nesting 2) mis-tagged as MultiPolygon (nesting 3) -- the
  // shape of a third-party GeoParquet whose `geo` metadata disagrees with its own schema.
  const batch = buildRecordBatch(2, polygonBatch());
  const geometry = batch.schema.fields.find((f) => f.name === "geometry");
  assert.ok(geometry, "fixture should have a geometry field");
  geometry.metadata.set("ARROW:extension:name", "geoarrow.multipolygon");

  assert.throws(() => assertGeoArrowLayout(batch), /geoarrow\.multipolygon/);
  assert.throws(() => assertGeoArrowLayout(batch), /geoarrow\.polygon/);
});

test("assertGeoArrowLayout: an ambiguous depth accepts EITHER encoding the layout permits", () => {
  // Nesting 2 is Polygon OR MultiLineString -- `getGeoArrowGeometryInfo` reports both as
  // compatible, and neither is a mis-tag. The check must not force the singular reading.
  const batch = buildRecordBatch(2, polygonBatch());
  const geometry = batch.schema.fields.find((f) => f.name === "geometry");
  assert.ok(geometry, "fixture should have a geometry field");
  geometry.metadata.set("ARROW:extension:name", "geoarrow.multilinestring");

  assert.doesNotThrow(() => assertGeoArrowLayout(batch));
});

test("assertGeoArrowLayout: a geometry column whose Arrow type is no GeoArrow layout at all throws", () => {
  // `lod_level` is a Uint8 column: tagged as geometry it is not a layout any reader can
  // place, which is a different failure from a mis-tag and says so.
  const batch = buildRecordBatch(0, pointBatch());
  const lodLevel = batch.schema.fields.find((f) => f.name === "lod_level");
  const geometry = batch.schema.fields.find((f) => f.name === "geometry");
  assert.ok(lodLevel && geometry, "fixture should have both fields");
  geometry.metadata.delete("ARROW:extension:name");
  lodLevel.metadata.set("ARROW:extension:name", "geoarrow.point");

  assert.throws(() => assertGeoArrowLayout(batch), /not a GeoArrow layout/);
});
