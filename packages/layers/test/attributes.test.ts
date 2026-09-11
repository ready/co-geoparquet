/**
 * Attribute columns: carrying a Parquet passthrough column (`class`, `height`, a name) all
 * the way from `parquetRead` to a deck.gl accessor, so a view can be styled by its data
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
import { openSync, readSync, statSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { Utf8, Float64, Bool, Int64, Null } from "apache-arrow";

import {
  buildRecordBatch,
  concatFeatureBatches,
  selectLevel,
} from "../src/geoarrow.js";
import type { AttributeColumn, FeatureBatch } from "../src/geoarrow.js";
import { createHyparquetFetcher, rowsToFeatureBatch } from "../src/hyparquet.js";
import { decodeManifest } from "../src/manifest.js";
import type { Manifest } from "../src/manifest.js";
import type { FetchLike } from "../src/buffer.js";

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
  // A different Parquet reader (parquet-wasm, a server decoder) may hand back typed arrays;
  // Arrow's inference is exactly right for those, so they are passed through.
  const batch: FeatureBatch = {
    ...pointBatch([0, 0]),
    attributes: attributesOf({ height: Float64Array.from([1.5, 2.5]) }),
  };
  const record = buildRecordBatch(0, batch);
  assert.ok(record.schema.fields.find((f) => f.name === "height")!.type instanceof Float64);
  assert.equal(record.getChild("height")!.get(1), 2.5);
});

// ---- rowsToFeatureBatch --------------------------------------------------------------

test("rowsToFeatureBatch: every requested column past geometry/lod_level becomes an attribute", () => {
  const batch = rowsToFeatureBatch(
    [
      [{ x: 1, y: 2 }, 0, "res", 10],
      [{ x: 3, y: 4 }, 1, "com", 20],
    ],
    0,
    { columns: ["geometry", "lod_level", "class", "height"] },
  );
  assert.deepEqual([...batch.x], [1, 3]);
  assert.deepEqual([...batch.lodLevel], [0, 1]);
  assert.deepEqual(Array.from(batch.attributes!.get("class")!), ["res", "com"]);
  assert.deepEqual(Array.from(batch.attributes!.get("height")!), [10, 20]);
});

test("rowsToFeatureBatch: a read without lod_level takes the level from the row group", () => {
  // The footer-free path: `lod_level` is not addressable from a 0.2 manifest's geometry
  // range and does not need to be, because a row group never straddles levels.
  const batch = rowsToFeatureBatch([[{ x: 1, y: 2 }], [{ x: 3, y: 4 }]], 0, {
    columns: ["geometry"], level: 2,
  });
  assert.deepEqual([...batch.lodLevel], [2, 2]);
  assert.equal(batch.attributes, undefined);
});

test("rowsToFeatureBatch: geometry can sit anywhere in the requested column order", () => {
  const batch = rowsToFeatureBatch([["res", { x: 1, y: 2 }]], 0, { columns: ["class", "geometry"] });
  assert.deepEqual([...batch.x], [1]);
  assert.deepEqual(Array.from(batch.attributes!.get("class")!), ["res"]);
});

test("rowsToFeatureBatch: a read with no geometry column at all is a caller bug, and says so", () => {
  assert.throws(() => rowsToFeatureBatch([["res"]], 0, { columns: ["class"] }), /"geometry"/);
});

// ---- end to end, over a real artifact ------------------------------------------------

function fileServer(filePath: string) {
  const fd = openSync(filePath, "r");
  const size = statSync(filePath).size;
  const ranges: [number, number][] = [];
  const impl: FetchLike = (_url, init = {}) => {
    const headers = init.headers ?? {};
    const respond = (status: number, hdrs: Record<string, string>, body?: Buffer) => Promise.resolve({
      status, ok: status >= 200 && status < 300,
      headers: {
        get: (name: string) =>
          Object.entries(hdrs).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] ?? null,
      },
      arrayBuffer: (): Promise<ArrayBuffer> =>
        Promise.resolve(body ? new Uint8Array(body).slice().buffer : new ArrayBuffer(0)),
    });
    if (init.method === "HEAD") return respond(200, { "Content-Length": String(size) });
    const m = /^bytes=(\d+)-(\d+)$/.exec(headers["Range"] ?? "");
    if (!m) return respond(416, {});
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), size - 1);
    ranges.push([start, end + 1]);
    const buf = Buffer.allocUnsafe(end - start + 1);
    readSync(fd, buf, 0, buf.length, start);
    return respond(206, {
      "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(buf.length), ETag: '"v1"',
    }, buf);
  };
  return { impl, ranges, size };
}

function readManifestFile(name: string): Manifest {
  const bytes = gunzipSync(readFileSync(path.join(DATA, `${name}.gpqm`)));
  return decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

test("createHyparquetFetcher: `columns` carries lod_level through as itself, not as an attribute", async () => {
  // `lines.parquet` is an older build that still carries `lod_level` (the column is opt-in
  // now -- `tx.parquet` no longer has one), so it is what "an extra column a caller asked
  // for" looks like here. Asking for it must not produce a duplicate: `rowsToFeatureBatch`
  // recognises it by name and fills `lodLevel` from it rather than making it an attribute.
  // The reverse case -- naming it on an artifact that has no such column -- is
  // `test/lod-column-optional.test.ts`.
  //
  // This artifact's manifest is layout 0.1, so it has no `parquet_schema` and falls back to
  // the footer whatever is asked for; the reason names that rather than the column, and it
  // is the more fundamental one, since a 0.1 manifest could not address an attribute at all.
  // A 0.2 manifest that simply does not address a requested column is covered in
  // `test/attribute-offsets.test.ts`.
  const manifest = readManifestFile("lines");
  const server = fileServer(path.join(DATA, "lines.parquet"));
  const fetcher = createHyparquetFetcher({
    parquetUrl: "https://host/lines.parquet", manifest, columns: ["lod_level"],
    fetchImpl: server.impl,
  });
  try {
    const ready = await fetcher.ready;
    assert.equal(ready.source, "footer");
    assert.match(ready.footerReason ?? "", /parquet_schema/);
    const rows = Number(ready.metadata.row_groups[0]!.num_rows);
    const batch = await fetcher.fetchRowGroup({ level: 0, start: 0, end: rows });
    assert.equal(batch.lodLevel.length, rows);
    assert.deepEqual([...new Set(batch.lodLevel)], [0]);
    assert.equal(batch.attributes, undefined, "lod_level is a known column, not an attribute");
  } finally {
    fetcher.dispose();
  }
});

test("createHyparquetFetcher: schema() lists the file's own columns, reading the footer once", async () => {
  const manifest = readManifestFile("tx");
  const server = fileServer(path.join(DATA, "tx.parquet"));
  const fetcher = createHyparquetFetcher({
    parquetUrl: "https://host/tx.parquet", manifest, fetchImpl: server.impl,
  });
  try {
    // The footer-free path opened without reading the footer at all...
    await fetcher.ready;
    assert.equal(fetcher.stats().footerBytes, 0);
    // ...and only a column picker makes it worth reading. A default-built artifact has one
    // column, the geometry group -- `lod_level` is opt-in and this one was built without it.
    const columns = await fetcher.schema();
    assert.deepEqual(columns.map((c) => c.name), ["geometry"]);
    assert.deepEqual(columns.map((c) => c.nested), [true]);
    assert.equal(columns[0]!.type, undefined, "a group column has no physical type");
    const cost = fetcher.stats().footerBytes;
    assert.ok(cost > 0, "the footer read was not counted");
    // Once, not per call.
    await fetcher.schema();
    assert.equal(fetcher.stats().footerBytes, cost);
    // And the footer-free read path is unaffected by having looked.
    assert.equal(fetcher.stats().source, "manifest");
  } finally {
    fetcher.dispose();
  }
});

test("createHyparquetFetcher: schema() reports a leaf column's physical Parquet type", async () => {
  // The other half of the test above: `tx.parquet` is geometry alone, so a LEAF column's
  // reported type needs an artifact that has one. `lines.parquet` still carries `lod_level`.
  const server = fileServer(path.join(DATA, "lines.parquet"));
  const fetcher = createHyparquetFetcher({
    parquetUrl: "https://host/lines.parquet", fetchImpl: server.impl,
  });
  try {
    const columns = await fetcher.schema();
    assert.deepEqual(columns.map((c) => c.name), ["lod_level", "geometry"]);
    assert.deepEqual(columns.map((c) => c.nested), [false, true]);
    assert.equal(columns[0]!.type, "INT32");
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
