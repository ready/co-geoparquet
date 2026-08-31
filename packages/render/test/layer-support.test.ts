/**
 * Pure-logic tests for `layer-support.ts`, the framework-free helpers behind
 * `layers.ts`'s `COGeoParquetLayer`: prop normalisation (`resolveManifestSource`),
 * viewport-bounds-to-`Bbox` derivation (`viewportBoundsToBbox`), and sublayer-family
 * selection from a built `RecordBatch` (`familyForRecordBatch`) across every documented
 * geometry nesting depth (0 Point .. 3 MultiPolygon) -- `COGeoParquetLayer` uses exactly
 * this to pick a sublayer without ever being told a geometry depth. Depth 3
 * (MultiPolygon) matters most: real LA building footprints are this shape, and an
 * earlier attempt at this project's geometry handling only handled depths 1-2.
 *
 * `layers.ts` itself is NOT imported here (see its module docstring): importing it pulls
 * in `@geoarrow/deck.gl-geoarrow`'s compiled output, whose `dist/layers/a5-layer.js` is
 * broken under plain Node ESM. `layer-support.ts` has no such import, so it is safe to
 * exercise directly under `node --test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertRenderableEncoding, familyForRecordBatch, resolveManifestSource, viewportBoundsToBbox } from "../src/layer-support.js";
import { buildRecordBatch } from "../src/geoarrow.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import type { Manifest } from "../src/manifest.js";

const STUB_MANIFEST: Manifest = { magic: "GPQM3", header: { fields: [] }, layers: [] };

test("resolveManifestSource: a URL alone resolves to kind 'url'", () => {
  const source = resolveManifestSource({ manifestUrl: "buildings.parquet.manifest" });
  assert.deepEqual(source, { kind: "url", url: "buildings.parquet.manifest" });
});

test("resolveManifestSource: a manifest alone resolves to kind 'inline'", () => {
  const source = resolveManifestSource({ manifest: STUB_MANIFEST });
  assert.deepEqual(source, { kind: "inline", manifest: STUB_MANIFEST });
});

test("resolveManifestSource: neither supplied throws, naming which case", () => {
  assert.throws(() => resolveManifestSource({}), /neither was/);
  assert.throws(() => resolveManifestSource({ manifestUrl: null, manifest: null }), /neither was/);
});

test("resolveManifestSource: both supplied throws, naming which case", () => {
  assert.throws(() => resolveManifestSource({ manifestUrl: "x.manifest", manifest: STUB_MANIFEST }), /both were/);
});

test("viewportBoundsToBbox: maps [minX,minY,maxX,maxY] to [west,south,east,north] in order", () => {
  const bbox = viewportBoundsToBbox([-118.5, 33.9, -118.1, 34.2]);
  assert.deepEqual(bbox, [-118.5, 33.9, -118.1, 34.2]);
});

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

test("familyForRecordBatch: depth 0 (Point) -> 'Point'", () => {
  assert.equal(familyForRecordBatch(buildRecordBatch(0, pointBatch())), "Point");
});

test("familyForRecordBatch: depth 1 (LineString) -> 'LineString'", () => {
  assert.equal(familyForRecordBatch(buildRecordBatch(1, lineBatch())), "LineString");
});

test("familyForRecordBatch: depth 2 (Polygon) -> 'Polygon'", () => {
  assert.equal(familyForRecordBatch(buildRecordBatch(2, polygonBatch())), "Polygon");
});

test("familyForRecordBatch: depth 3 (MultiPolygon, real LA buildings' shape) -> 'MultiPolygon'", () => {
  assert.equal(familyForRecordBatch(buildRecordBatch(3, multiPolygonBatch())), "MultiPolygon");
});

test("familyForRecordBatch: a RecordBatch with no geometry field throws", () => {
  // A stripped-down fake carrying only the shape `familyForRecordBatch` actually reads
  // (`schema.fields[].name`/`.metadata`), rather than constructing a real RecordBatch
  // just to omit one field.
  const fakeNoGeometry = {
    schema: { fields: [{ name: "lod_level", metadata: new Map() }] },
  } as unknown as Parameters<typeof familyForRecordBatch>[0];
  assert.throws(() => familyForRecordBatch(fakeNoGeometry), /no 'geometry' field/);
});

test("familyForRecordBatch: a geometry field with no ARROW:extension:name metadata throws", () => {
  const fakeUntagged = {
    schema: { fields: [{ name: "geometry", metadata: new Map() }] },
  } as unknown as Parameters<typeof familyForRecordBatch>[0];
  assert.throws(() => familyForRecordBatch(fakeUntagged), /no ARROW:extension:name metadata/);
});

test("familyForRecordBatch: an unrecognized extension name throws, naming it", () => {
  const fakeUnknown = {
    schema: { fields: [{ name: "geometry", metadata: new Map([["ARROW:extension:name", "geoarrow.box"]]) }] },
  } as unknown as Parameters<typeof familyForRecordBatch>[0];
  assert.throws(() => familyForRecordBatch(fakeUnknown), /unrecognized geometry extension name "geoarrow\.box"/);
});

// --- assertRenderableEncoding: the WKB/legacy safety guard (see its docstring) ---

test("assertRenderableEncoding: encoding 'geoarrow' is accepted (does not throw)", () => {
  assert.doesNotThrow(() => assertRenderableEncoding({ fields: [], encoding: "geoarrow" }));
});

test("assertRenderableEncoding: encoding 'wkb' throws, naming 'wkb' and the fix", () => {
  assert.throws(
    () => assertRenderableEncoding({ fields: [], encoding: "wkb" }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /"wkb"/);
      assert.match(err.message, /no WKB support/);
      assert.match(err.message, /--encoding geoarrow/);
      return true;
    },
  );
});

test("assertRenderableEncoding: an absent encoding key throws a DISTINCT message from 'wkb'", () => {
  assert.throws(
    () => assertRenderableEncoding({ fields: [] }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /no `encoding` key/);
      assert.match(err.message, /legacy quantized/);
      assert.match(err.message, /int32/);
      assert.match(err.message, /--encoding geoarrow/);
      // Must not be confusable with the "wkb" message.
      assert.doesNotMatch(err.message, /"wkb"/);
      return true;
    },
  );
});

test("assertRenderableEncoding: an unrecognized non-'wkb' encoding value also throws", () => {
  assert.throws(
    () => assertRenderableEncoding({ fields: [], encoding: "geojson" as never }),
    /unrecognized encoding "geojson"/,
  );
});
