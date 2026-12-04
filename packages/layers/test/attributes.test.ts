/**
 * Attribute columns: carrying a Parquet passthrough column (`class`, `height`, a name) all
 * the way from a decoded Parquet row group to a deck.gl accessor, so a view can be styled by its data
 * rather than only by LOD level.
 *
 * Before this, `FeatureBatch` held geometry + `lod_level` and nothing else, which made
 * data-driven styling impossible: the demo viewer's own comment said so, and coloured by LOD
 * level because that was all there was. The columns have to survive the two transforms every
 * fetched row group goes through -- `selectLevel`'s row filter and `concatFeatureBatches`'
 * merge -- before `buildRecordBatch` turns them into Arrow, which is why each of the three
 * is tested separately rather than only end to end.
 *
 * The interesting cases are the ones that are easy to get quietly wrong: a Utf8 column
 * (Arrow's own inference would make it a Dictionary, whose `get(i)` then depends on the
 * dictionary surviving a concat), nulls (a filtered column must keep its holes aligned with
 * its features), and a nested column (which must be refused with a message naming the
 * column, not fail somewhere inside Arrow).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import {
  Bool, Field, Float64, Int64, List, Null, RecordBatch, Struct, Utf8, vectorFromArray,
} from "apache-arrow";
import type { Data, DataType } from "apache-arrow";

import {
  buildRecordBatch,
  concatFeatureBatches,
  selectLevel,
} from "../src/geoarrow.js";
import type { AttributeColumn, FeatureBatch } from "../src/geoarrow.js";
import { createLoadersFetcher, recordBatchToFeatureBatch } from "../src/loaders-reader.js";
import { decodeManifest } from "../src/manifest.js";
import type { Manifest } from "../src/manifest.js";
import { fileServer, withoutFooter } from "./support/file-fetch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");

function attributesOf(entries: Record<string, AttributeColumn>): ReadonlyMap<string, AttributeColumn> {
  return new Map(Object.entries(entries));
}

/** A depth-0 batch of `lodLevel.length` features at the given levels. */
function pointBatch(levels: readonly number[], attributes?: Record<string, AttributeColumn>): FeatureBatch {
  return {
    lodLevel: Uint8Array.from(levels),
    x: Float64Array.from(levels.map((_, i) => i)),
    y: Float64Array.from(levels.map((_, i) => -i)),
    offsets: [],
    ...(attributes === undefined ? {} : { attributes: attributesOf(attributes) }),
  };
}

// ---- selectLevel ---------------------------------------------------------------------

test("selectLevel: attribute columns are filtered by the same features the geometry is", () => {
  const batch = pointBatch([0, 1, 0, 2], {
    class: ["a", "b", "c", "d"],
    height: [10, 20, 30, 40],
  });
  const selected = selectLevel(batch, 0);
  assert.deepEqual([...selected.x], [0, 2]);
  assert.deepEqual(Array.from(selected.attributes!.get("class")!), ["a", "c"]);
  assert.deepEqual(Array.from(selected.attributes!.get("height")!), [10, 30]);
});

test("selectLevel: nulls keep their positions relative to the features that survive", () => {
  const batch = pointBatch([0, 1, 0], { height: [null, 20, null] });
  const selected = selectLevel(batch, 0);
  assert.deepEqual(Array.from(selected.attributes!.get("height")!), [null, null]);
});

test("selectLevel: attributes survive the nested (depth > 0) filter path too", () => {
  // Two LineStrings, the second at another level. The offsets path is a different branch of
  // selectLevel from the depth-0 one, and it used to build its own kept-index list.
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 1]),
    x: Float64Array.from([0, 1, 10, 11, 12]),
    y: Float64Array.from([0, 1, 10, 11, 12]),
    offsets: [Int32Array.from([0, 2, 5])],
    attributes: attributesOf({ class: ["keep", "drop"] }),
  };
  const selected = selectLevel(batch, 0);
  assert.deepEqual([...selected.x], [0, 1]);
  assert.deepEqual(Array.from(selected.attributes!.get("class")!), ["keep"]);
});

test("selectLevel: a batch already entirely at `level` is returned unchanged, attributes and all", () => {
  // The common case, and the footer-free path's only case: a co-geoparquet row group never straddles
  // levels. Returning the same object is what keeps that path from copying every coordinate
  // (and every attribute value) to prove a filter was a no-op.
  const batch = pointBatch([2, 2, 2], { class: ["a", "b", "c"] });
  assert.equal(selectLevel(batch, 2), batch);
});

// ---- concatFeatureBatches ------------------------------------------------------------

test("concatFeatureBatches: attribute columns concatenate in part order", () => {
  const a = pointBatch([0, 0], { class: ["a", "b"], height: [1, 2] });
  const b = pointBatch([0], { class: ["c"], height: [3] });
  const merged = concatFeatureBatches([a, b]);
  assert.equal(merged.lodLevel.length, 3);
  assert.deepEqual(Array.from(merged.attributes!.get("class")!), ["a", "b", "c"]);
  assert.deepEqual(Array.from(merged.attributes!.get("height")!), [1, 2, 3]);
});

test("concatFeatureBatches: a single part is returned as-is, attributes included", () => {
  const only = pointBatch([0], { class: ["a"] });
  assert.equal(concatFeatureBatches([only]), only);
});

test("concatFeatureBatches: parts that disagree about their columns throw, rather than filling nulls", () => {
  // Every part of a view comes from ONE fetcher configured with ONE column list, so a
  // mismatch is a bug -- and papering over it with nulls would surface as a column that
  // silently reads as "no data" for part of the screen.
  const a = pointBatch([0], { class: ["a"] });
  const b = pointBatch([0], { other: ["b"] });
  assert.throws(() => concatFeatureBatches([a, b]), /class/);
  assert.throws(() => concatFeatureBatches([pointBatch([0]), a]), /attribute columns/);
});

test("concatFeatureBatches: a column whose length disagrees with its batch throws", () => {
  const a = pointBatch([0, 0], { class: ["a"] });
  assert.throws(() => concatFeatureBatches([a, pointBatch([0], { class: ["b"] })]), /1 values for a batch of 2/);
});

// ---- buildRecordBatch ----------------------------------------------------------------

test("buildRecordBatch: attribute columns become nullable Arrow fields after geometry", () => {
  const batch = pointBatch([0, 0], { class: ["a", "b"], height: [1.5, 2.5] });
  const record = buildRecordBatch(0, batch);
  assert.deepEqual(record.schema.fields.map((f) => f.name), ["lod_level", "geometry", "class", "height"]);
  // The first two indices are unchanged, so a caller reading them positionally is unaffected.
  assert.equal(record.schema.fields[0]!.nullable, false);
  assert.equal(record.schema.fields[1]!.nullable, false);
  assert.ok(record.schema.fields[2]!.nullable, "an attribute column may always be missing a value");
  assert.ok(record.schema.fields[3]!.nullable);
  assert.equal(record.numRows, 2);
});

test("buildRecordBatch: a string column is Utf8, not Arrow's inferred Dictionary", () => {
  const record = buildRecordBatch(0, pointBatch([0, 0], { class: ["res", "com"] }));
  const field = record.schema.fields.find((f) => f.name === "class")!;
  assert.ok(field.type instanceof Utf8, `class is ${field.type.toString()}`);
  const column = record.getChild("class")!;
  assert.equal(column.get(0), "res");
  assert.equal(column.get(1), "com");
});

test("buildRecordBatch: numbers, bigints and booleans get the Arrow types an accessor expects", () => {
  const record = buildRecordBatch(0, pointBatch([0, 0], {
    height: [1.5, 2.5],
    id: [1n, 2n],
    tall: [true, false],
  }));
  assert.ok(record.schema.fields.find((f) => f.name === "height")!.type instanceof Float64);
  assert.ok(record.schema.fields.find((f) => f.name === "id")!.type instanceof Int64);
  assert.ok(record.schema.fields.find((f) => f.name === "tall")!.type instanceof Bool);
  assert.equal(record.getChild("height")!.get(1), 2.5);
  assert.equal(record.getChild("tall")!.get(0), true);
});

test("buildRecordBatch: nulls come through as nulls, in the right places", () => {
  const record = buildRecordBatch(0, pointBatch([0, 0, 0], {
    class: ["a", null, "c"],
    height: [1, null, 3],
  }));
  assert.deepEqual([...record.getChild("class")!], ["a", null, "c"]);
  assert.deepEqual([...record.getChild("height")!], [1, null, 3]);
});

test("buildRecordBatch: an all-null column is typed Null rather than pretending to be numeric", () => {
  const record = buildRecordBatch(0, pointBatch([0, 0], { missing: [null, null] }));
  assert.ok(record.schema.fields.find((f) => f.name === "missing")!.type instanceof Null);
});

test("buildRecordBatch: a nested column is refused, naming the column", () => {
  assert.throws(
    () => buildRecordBatch(0, pointBatch([0], { shape: [{ a: 1 }] })),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /"shape"/);
      assert.match(e.message, /nested/);
      return true;
    },
  );
  assert.throws(() => buildRecordBatch(0, pointBatch([0], { parts: [[1, 2]] })), /"parts"/);
});

test("buildRecordBatch: a column of the wrong length is refused rather than silently truncated", () => {
  const batch: FeatureBatch = { ...pointBatch([0, 0]), attributes: attributesOf({ class: ["only-one"] }) };
  assert.throws(() => buildRecordBatch(0, batch), /1 values for a batch of 2/);
});

test("buildRecordBatch: a typed-array attribute column keeps its own Arrow type", () => {
  // A different Parquet reader (loaders.gl, a server decoder) may hand back typed arrays;
  // Arrow's inference is exactly right for those, so they are passed through.
  const batch: FeatureBatch = {
    ...pointBatch([0, 0]),
    attributes: attributesOf({ height: Float64Array.from([1.5, 2.5]) }),
  };
  const record = buildRecordBatch(0, batch);
  assert.ok(record.schema.fields.find((f) => f.name === "height")!.type instanceof Float64);
  assert.equal(record.getChild("height")!.get(1), 2.5);
});

// ---- recordBatchToFeatureBatch -------------------------------------------------------

const XY = new Struct([new Field("x", new Float64(), false), new Field("y", new Float64(), false)]);

/** One column's Arrow `Data`, from plain values. */
function column(values: unknown[], type: DataType): Data {
  return vectorFromArray(values, type).data[0]!;
}

/** A RecordBatch of `columns` in the given order. */
function arrowBatch(columns: Record<string, Data>): RecordBatch {
  return new RecordBatch(columns);
}

test("recordBatchToFeatureBatch: every requested attribute column becomes an attribute", () => {
  const batch = recordBatchToFeatureBatch(arrowBatch({
    geometry: column([{ x: 1, y: 2 }, { x: 3, y: 4 }], XY),
    class: column(["res", "com"], new Utf8()),
    height: column([10, 20], new Float64()),
  }), 0, { level: 0, geometryColumn: "geometry", vertexErrColumn: null, attributes: ["class", "height"] });
  assert.deepEqual([...batch.x], [1, 3]);
  assert.deepEqual([...batch.y], [2, 4]);
  assert.deepEqual(Array.from(batch.attributes!.get("class")!), ["res", "com"]);
  assert.deepEqual(Array.from(batch.attributes!.get("height")!), [10, 20]);
});

test("recordBatchToFeatureBatch: the level comes from the row group, and no attributes means none", () => {
  // A co-geoparquet row group never straddles levels, so `lod_level` is never read.
  const batch = recordBatchToFeatureBatch(arrowBatch({
    geometry: column([{ x: 1, y: 2 }, { x: 3, y: 4 }], XY),
  }), 0, { level: 2, geometryColumn: "geometry", vertexErrColumn: null, attributes: [] });
  assert.deepEqual([...batch.lodLevel], [2, 2]);
  assert.equal(batch.attributes, undefined);
});

test("recordBatchToFeatureBatch: geometry can sit anywhere in the batch's column order", () => {
  const batch = recordBatchToFeatureBatch(arrowBatch({
    class: column(["res"], new Utf8()),
    geometry: column([{ x: 1, y: 2 }], XY),
  }), 0, { level: 0, geometryColumn: "geometry", vertexErrColumn: null, attributes: ["class"] });
  assert.deepEqual([...batch.x], [1]);
  assert.deepEqual(Array.from(batch.attributes!.get("class")!), ["res"]);
});

test("recordBatchToFeatureBatch: nested geometry keeps attributes one per feature, not per vertex", () => {
  const line = new List(new Field("vertices", XY, false));
  const batch = recordBatchToFeatureBatch(arrowBatch({
    geometry: column([[{ x: 0, y: 0 }, { x: 1, y: 1 }], [{ x: 10, y: 10 }, { x: 11, y: 11 }, { x: 12, y: 12 }]], line),
    class: column(["a", null], new Utf8()),
  }), 1, { level: 0, geometryColumn: "geometry", vertexErrColumn: null, attributes: ["class"] });
  assert.deepEqual([...batch.offsets[0]!], [0, 2, 5]);
  assert.deepEqual([...batch.x], [0, 1, 10, 11, 12]);
  assert.deepEqual(Array.from(batch.attributes!.get("class")!), ["a", null]);
});

test("recordBatchToFeatureBatch: a batch with no geometry column is a caller bug, and says so", () => {
  assert.throws(() => recordBatchToFeatureBatch(arrowBatch({ class: column(["res"], new Utf8()) }), 0,
    { level: 0, geometryColumn: "geometry", vertexErrColumn: null, attributes: ["class"] }), /"geometry"/);
});

// ---- end to end, over a real artifact ------------------------------------------------

function readManifestFile(name: string): Manifest {
  const bytes = gunzipSync(readFileSync(path.join(DATA, `${name}.gpqm`)));
  return decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

test("createLoadersFetcher: `columns` carries lod_level as the level, not as an attribute", async () => {
  // `lines.parquet` is an older build that still carries `lod_level` (the column is opt-in
  // now -- `tx.parquet` no longer has one). Asking for it must not produce a duplicate: the
  // level is the layer index, so `lodLevel` is filled from it and the column is never read.
  // The reverse case -- naming it on an artifact that has no such column -- is
  // `test/lod-column-optional.test.ts`. Being no attribute, it does not cost the manifest's
  // footer either.
  const manifest = readManifestFile("lines");
  const fetcher = createLoadersFetcher({
    parquetUrl: "https://host/lines.parquet", manifest, columns: ["lod_level"],
    fetchImpl: fileServer(path.join(DATA, "lines.parquet")).impl,
  });
  try {
    const ready = await fetcher.ready;
    assert.equal(ready.source, "manifest");
    assert.equal(ready.footerReason, null);
    const rows = ready.rowGroupRows[0]!;
    const batch = await fetcher.fetchRowGroup({ level: 0, start: 0, end: rows });
    assert.equal(batch.lodLevel.length, rows);
    assert.deepEqual([...new Set(batch.lodLevel)], [0]);
    assert.equal(batch.attributes, undefined, "lod_level is a known column, not an attribute");
  } finally {
    fetcher.dispose();
  }
});

test("createLoadersFetcher: schema() lists the columns of the manifest's footer, reading nothing more", async () => {
  const manifest = readManifestFile("tx");
  const fetcher = createLoadersFetcher({
    parquetUrl: "https://host/tx.parquet", manifest,
    fetchImpl: fileServer(path.join(DATA, "tx.parquet")).impl,
  });
  try {
    await fetcher.ready;
    const before = fetcher.stats().requests;
    // A default-built artifact has one column, the geometry group -- `lod_level` is opt-in
    // and this one was built without it.
    const columns = await fetcher.schema();
    assert.deepEqual(columns.map((c) => c.name), ["geometry"]);
    assert.deepEqual(columns.map((c) => c.nested), [true]);
    assert.equal(fetcher.stats().requests, before, "the schema came from the footer already held");
    assert.equal(fetcher.stats().source, "manifest");
  } finally {
    fetcher.dispose();
  }
});

test("createLoadersFetcher: schema() reports a leaf column's type from the file's footer", async () => {
  // The other half of the test above: `tx.parquet` is geometry alone, so a LEAF column's
  // reported type needs an artifact that has one. `lines.parquet` still carries `lod_level`,
  // which the manifest's trimmed footer leaves out -- so this opens on the file's own.
  const fetcher = createLoadersFetcher({
    parquetUrl: "https://host/lines.parquet", manifest: withoutFooter(readManifestFile("lines")),
    fetchImpl: fileServer(path.join(DATA, "lines.parquet")).impl,
  });
  try {
    const columns = await fetcher.schema();
    assert.deepEqual(columns.map((c) => c.name), ["lod_level", "geometry"]);
    assert.deepEqual(columns.map((c) => c.nested), [false, true]);
    // Its Arrow type: an INT32 annotated as an unsigned 8-bit integer.
    assert.match(String(columns[0]!.type), /^u?int(8|32)$/i);
  } finally {
    fetcher.dispose();
  }
});

test("streamViewPlan-shaped pipeline: an attribute survives filter, concat and Arrow build", async () => {
  // The three transforms in the order a view actually applies them, on values that would
  // expose an index slip: distinct strings, one per feature, across two row groups.
  const a = selectLevel(pointBatch([0, 1, 0], { class: ["a0", "skip", "a2"] }), 0);
  const b = selectLevel(pointBatch([0], { class: ["b0"] }), 0);
  const record = buildRecordBatch(0, concatFeatureBatches([a, b]));
  assert.equal(record.numRows, 3);
  assert.deepEqual([...record.getChild("class")!], ["a0", "a2", "b0"]);
});
