/**
 * Pure-logic tests for `layer-support.ts`, the framework-free helpers behind
 * `layers.ts`'s `COGeoParquetLayer`: prop normalisation (`resolveLayerSource`),
 * viewport-bounds-to-`Bbox` derivation (`viewportBoundsToBbox`), and sublayer-family
 * selection from a built `RecordBatch` (`familyForRecordBatch`) across every documented
 * geometry nesting depth (0 Point .. 3 MultiPolygon) -- `COGeoParquetLayer` uses exactly
 * this to pick a sublayer without ever being told a geometry depth. Depth 3
 * (MultiPolygon) matters most: real LA building footprints are this shape, and an
 * earlier attempt at this project's geometry handling only handled depths 1-2.
 *
 * `layers.ts` itself is NOT imported here (see its module docstring): it imports deck.gl
 * and needs a real `Deck` to run. `layer-support.ts` has no such import, so it is safe to
 * exercise directly under `node --test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertRenderableEncoding, familyForRecordBatch, planKeys, removedLayerPropsNotice, resolveLayerSource, resolveParquetUrl, retainKeys, rowGroupKey, viewportBoundsToBbox } from "../src/layer-support.js";
import { buildRecordBatch } from "../src/geoarrow.js";
import { COGeoParquetSource, createCOGeoParquetSource } from "../src/source.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import type { Manifest } from "../src/manifest.js";
import type { ViewPlan } from "../src/query.js";


// ---- resolveLayerSource -----------------------------------------------------------------

/** A `build` that records every URL it was called with and returns a real (unopened --
 *  construction does no I/O) source for it. */
function recordingBuild(): { build: (url: string) => COGeoParquetSource; calls: string[] } {
  const calls: string[] = [];
  return { calls, build: (url) => { calls.push(url); return createCOGeoParquetSource(url); } };
}

test("resolveLayerSource: a string source is built once with that URL and is owned", () => {
  const { build, calls } = recordingBuild();
  const resolved = resolveLayerSource({ source: "https://host/x.parquet" }, build);
  assert.ok(resolved !== null);
  assert.equal(resolved.owned, true);
  assert.ok(resolved.source instanceof COGeoParquetSource);
  assert.equal(resolved.source.url, "https://host/x.parquet");
  assert.deepEqual(calls, ["https://host/x.parquet"]);
});

test("resolveLayerSource: an object source is used as-is, not owned, and build is never called", () => {
  const { build, calls } = recordingBuild();
  const mine = createCOGeoParquetSource("https://host/x.parquet");
  const resolved = resolveLayerSource({ source: mine }, build);
  assert.ok(resolved !== null);
  assert.equal(resolved.owned, false);
  assert.equal(resolved.source, mine);
  assert.deepEqual(calls, []);
});

test("resolveLayerSource: parquetUrl alone is built and owned", () => {
  const { build, calls } = recordingBuild();
  const resolved = resolveLayerSource({ parquetUrl: "https://host/y.parquet" }, build);
  assert.ok(resolved !== null);
  assert.equal(resolved.owned, true);
  assert.equal(resolved.source.url, "https://host/y.parquet");
  assert.deepEqual(calls, ["https://host/y.parquet"]);
});

test("resolveLayerSource: source and parquetUrl set to different values throws", () => {
  const { build, calls } = recordingBuild();
  const message = "COGeoParquetLayer: pass either source or parquetUrl, not both";
  assert.throws(() => resolveLayerSource({ source: "a.parquet", parquetUrl: "b.parquet" }, build), { message });
  assert.throws(
    () => resolveLayerSource({ source: createCOGeoParquetSource("a.parquet"), parquetUrl: "a.parquet" }, build),
    { message },
  );
  assert.deepEqual(calls, []);
});

test("resolveLayerSource: source and parquetUrl naming the same URL is not a conflict -- source wins", () => {
  const { build, calls } = recordingBuild();
  const resolved = resolveLayerSource({ source: "a.parquet", parquetUrl: "a.parquet" }, build);
  assert.ok(resolved !== null);
  assert.equal(resolved.owned, true);
  assert.deepEqual(calls, ["a.parquet"]);
});

test("resolveLayerSource: neither set (absent or null) gives null", () => {
  const { build, calls } = recordingBuild();
  assert.equal(resolveLayerSource({}, build), null);
  assert.equal(resolveLayerSource({ source: null, parquetUrl: null }, build), null);
  assert.deepEqual(calls, []);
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

test("familyForRecordBatch: all SIX GeoArrow extension names map to a sublayer family", () => {
  // The four this package's own writer produces are covered above, through real batches.
  // These two are what a PLAIN GeoParquet can carry and co-geoparquet never writes: `multipoint`
  // nests exactly as deeply as `linestring` and `multilinestring` as deeply as `polygon`,
  // so depth alone cannot tell them apart -- and drawing a bag of points as a path is a
  // wrong picture rather than an error. The native layers handle all six (the point layer
  // draws POINT and MULTIPOINT, the path layer LINESTRING and MULTILINESTRING, and so on),
  // so the family is what decides which layer to build.
  const tagged = (name: string) => ({
    schema: { fields: [{ name: "geometry", metadata: new Map([["ARROW:extension:name", name]]) }] },
  } as unknown as Parameters<typeof familyForRecordBatch>[0]);
  assert.equal(familyForRecordBatch(tagged("geoarrow.point")), "Point");
  assert.equal(familyForRecordBatch(tagged("geoarrow.multipoint")), "Point");
  assert.equal(familyForRecordBatch(tagged("geoarrow.linestring")), "LineString");
  assert.equal(familyForRecordBatch(tagged("geoarrow.multilinestring")), "LineString");
  assert.equal(familyForRecordBatch(tagged("geoarrow.polygon")), "Polygon");
  assert.equal(familyForRecordBatch(tagged("geoarrow.multipolygon")), "MultiPolygon");
});

test("familyForRecordBatch: the geometry column need not be CALLED 'geometry'", () => {
  // A co-geoparquet artifact's always is, but a plain GeoParquet's `primary_column` can be anything
  // (`geom`, `wkb_geometry`, `the_geom`), and the plain path keeps the file's own name --
  // deck.gl's own auto-inference finds the column by extension name, so renaming it here
  // purely to satisfy this function would be a rewrite for nothing.
  const fake = {
    schema: {
      fields: [
        { name: "lod_level", metadata: new Map() },
        { name: "the_geom", metadata: new Map([["ARROW:extension:name", "geoarrow.polygon"]]) },
      ],
    },
  } as unknown as Parameters<typeof familyForRecordBatch>[0];
  assert.equal(familyForRecordBatch(fake), "Polygon");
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
      assert.match(err.message, /do not decode WKB/);
      assert.match(err.message, /--encoding geoarrow/);
      return true;
    },
  );
});

test("assertRenderableEncoding: no encoding key but a parquet_schema group column is GeoArrow", () => {
  // A producer that omits `encoding` but ships `parquet_schema` has still said what the
  // column is: element 1 is the geometry column, and a group (struct<x, y>) is GeoArrow.
  assert.doesNotThrow(() => assertRenderableEncoding({
    fields: [],
    parquet_schema: [
      { name: "schema", num_children: 1 },
      { name: "geometry", repetition_type: "OPTIONAL", num_children: 2 },
      { name: "x", type: "DOUBLE", repetition_type: "REQUIRED" },
      { name: "y", type: "DOUBLE", repetition_type: "REQUIRED" },
    ],
  }));
});

test("assertRenderableEncoding: no encoding key but a parquet_schema BYTE_ARRAY leaf is WKB", () => {
  assert.throws(
    () => assertRenderableEncoding({
      fields: [],
      parquet_schema: [
        { name: "schema", num_children: 1 },
        { name: "geometry", type: "BYTE_ARRAY", repetition_type: "OPTIONAL" },
      ],
    }),
    /"wkb"/,
  );
});

test("assertRenderableEncoding: no encoding key and no parquet_schema throws a DISTINCT message from 'wkb'", () => {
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

// ---- row-group keys: what a progressively-rendered plan draws --------------------------
//
// A progressive renderer holds one entry (and one deck.gl sublayer) per ROW GROUP rather
// than one per level, keyed by `(level, group)`. The set arithmetic below is what makes a
// view change cheap: a pan drops the keys the new plan no longer selects and KEEPS the
// entries for the ones it still does, so a shared row group's Arrow batch stays the same
// object and deck.gl skips re-uploading it. Getting the arithmetic wrong is either a
// re-upload of everything on screen (dropping too much) or stale geometry left drawn
// (dropping too little), so it lives here as pure functions rather than inline in the
// layer or the viewer -- both of which need exactly this and neither of which is testable.

test("rowGroupKey: identifies a row group by level and index, stably", () => {
  assert.equal(rowGroupKey(0, 7), "L0:7");
  assert.equal(rowGroupKey(3, 0), "L3:0");
  // Distinct levels never collide, whatever the group indices.
  assert.notEqual(rowGroupKey(1, 12), rowGroupKey(11, 2));
});

test("planKeys: every selected group of every picked level, empty levels contributing none", () => {
  const plan = {
    level: 2,
    picked: [
      { level: 0, groups: [0, 2] },
      { level: 1, groups: [] },
      { level: 2, groups: [5] },
    ],
    ranges: [],
    plannedRows: 0,
    estimatedRows: 0,
  } as unknown as ViewPlan;
  assert.deepEqual([...planKeys(plan)].sort(), ["L0:0", "L0:2", "L2:5"]);
});

test("retainKeys: drops what the new plan no longer selects and keeps shared entries BY IDENTITY", () => {
  const shared = { batch: "shared" };
  const held = new Map<string, unknown>([
    ["L0:0", { batch: "gone" }],
    ["L0:1", shared],
    ["L1:4", { batch: "also gone" }],
  ]);
  const dropped = retainKeys(held, new Set(["L0:1", "L1:9"]));

  assert.deepEqual(dropped.sort(), ["L0:0", "L1:4"]);
  assert.deepEqual([...held.keys()], ["L0:1"]);
  // The whole point: the surviving entry is the SAME object, not an equal copy -- deck.gl
  // diffs sublayer `data` props by identity and skips the GPU upload when it matches.
  assert.equal(held.get("L0:1"), shared);
  // A key the new plan wants but nothing has fetched yet is not invented here.
  assert.ok(!held.has("L1:9"));
});

test("retainKeys: an empty keep-set clears the map (a plan that selects nothing)", () => {
  const held = new Map<string, number>([["L0:0", 1], ["L0:1", 2]]);
  assert.deepEqual(retainKeys(held, new Set()).sort(), ["L0:0", "L0:1"]);
  assert.equal(held.size, 0);
});

// ---- resolveParquetUrl ---------------------------------------------------------------
//
// The rule `viewer/app.js#loadRemote` applied by hand and `COGeoParquetLayer` now applies
// itself when no `fetchRowGroup` prop was supplied: only the MANIFEST url is ever asked
// for, and the companion Parquet comes out of the manifest's own `parquet` header field
// resolved relative to it -- which is exactly what that field is for, and means a
// correctly-built artifact pair needs one input rather than two.

/** A manifest whose header declares `parquet: companion` (or omits it, for `null`). */
function manifestWithCompanion(companion: string | null): Manifest {
  return {
    magic: "GPQM3",
    header: companion === null ? { fields: [] } : { fields: [], parquet: companion },
    layers: [],
  };
}

test("resolveParquetUrl: an explicit parquetUrl wins and needs no manifest field", () => {
  const url = resolveParquetUrl(manifestWithCompanion(null), {
    parquetUrl: "https://host/elsewhere/data.parquet",
    manifestUrl: "https://host/a/b.gpqm",
  });
  assert.equal(url, "https://host/elsewhere/data.parquet");
});

test("resolveParquetUrl: the companion resolves RELATIVE to the manifest URL", () => {
  assert.equal(
    resolveParquetUrl(manifestWithCompanion("ca-buildings.parquet"), { manifestUrl: "https://host/co-geoparquet/ca-buildings.gpqm" }),
    "https://host/co-geoparquet/ca-buildings.parquet");
  // A sibling directory, and an absolute path, both behave as `new URL` says they should.
  assert.equal(
    resolveParquetUrl(manifestWithCompanion("../data/x.parquet"), { manifestUrl: "https://host/co-geoparquet/m/x.gpqm" }),
    "https://host/co-geoparquet/data/x.parquet");
  assert.equal(
    resolveParquetUrl(manifestWithCompanion("/bulk/x.parquet"), { manifestUrl: "https://host/co-geoparquet/x.gpqm" }),
    "https://host/bulk/x.parquet");
});

test("resolveParquetUrl: a relative manifest URL with no document to resolve against is an error", () => {
  // In a browser `./data/x.gpqm` resolves against the page. Under Node there is no page, and
  // an invented base would produce a URL nothing can fetch, so it is refused with the fix.
  assert.throws(
    () => resolveParquetUrl(manifestWithCompanion("x.parquet"), { manifestUrl: "./data/x.gpqm" }),
    /relative and there is no document/,
  );
});

test("resolveParquetUrl: an inline manifest with no URLs at all says which prop is missing", () => {
  assert.throws(
    () => resolveParquetUrl(manifestWithCompanion("x.parquet"), {}),
    /parquetUrl/);
  assert.throws(
    () => resolveParquetUrl(manifestWithCompanion("x.parquet"), {}),
    /manifestUrl/);
});

test("resolveParquetUrl: a manifest with no `parquet` field says so, and names the producer problem", () => {
  assert.throws(
    () => resolveParquetUrl(manifestWithCompanion(null), { manifestUrl: "https://host/x.gpqm" }),
    /no `parquet` field/);
});

test("removedLayerPropsNotice names each removed prop and its replacement", () => {
  assert.equal(removedLayerPropsNotice({ source: "https://host/a.parquet" }), null);
  assert.equal(removedLayerPropsNotice({ manifestUrl: null, fetchRowGroup: undefined }), null);
  const one = removedLayerPropsNotice({ manifestUrl: "https://host/a.gpqm" })!;
  assert.match(one, /`manifestUrl` was removed; use `source`/);
  const all = removedLayerPropsNotice({
    manifestUrl: "u", manifest: {}, fetchRowGroup: () => {}, onFetcher: () => {},
  })!;
  for (const prop of ["manifestUrl", "manifest", "fetchRowGroup", "onFetcher"]) {
    assert.ok(all.includes(`\`${prop}\` was removed`), `${prop} is named`);
  }
  assert.match(all, /`onFetcher` was removed; use `onSource`/);
  assert.match(all, /getMetadata\(\)`\/`getColumns\(\)`\/`getTelemetry\(\)`\/`close\(\)/);
  // `renderer` picked between GeoArrow's layers and the native ones; only native is left.
  assert.match(removedLayerPropsNotice({ renderer: "geoarrow" })!, /`renderer` was removed; use the built-in native layers/);
});
