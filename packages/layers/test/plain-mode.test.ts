/**
 * Plain GeoParquet -- a `.parquet` nobody built an artifact for -- read through
 * parquet-wasm on the standard GeoArrow route.
 *
 * This is `src/plain.ts`'s test, and the reason it is a separate file from
 * `plain-geoparquet.test.ts` (which owns the companion-manifest PROBE and the synthetic
 * manifest/plan) is that everything here needs a real HTTP listener. parquet-wasm owns its
 * own fetches -- `ParquetFile.fromUrl` reaches object_store's HTTP backend inside the wasm
 * module -- so there is no `fetchImpl` seam to inject a file-backed shim through, the way
 * every hyparquet-side test does. A `node:http` server on port 0 is therefore not laziness
 * here but the only way to exercise the code at all, and it has a genuine payoff: the
 * requests it sees are the requests a browser would make (`HEAD`, two footer ranges, then
 * one range per row group), so the "reads exactly the file, once" claim below is measured
 * rather than asserted.
 *
 * What is being pinned down, in order:
 *
 *   1. {@link plainGeometry} -- the file's own GeoParquet `geo` metadata is the ONLY thing
 *      that says which column carries geometry, how deeply it nests, and which of the six
 *      GeoArrow extension types it is. Pure string/JSON arithmetic, and the place a
 *      `multipoint` file would otherwise be silently drawn as a LineString.
 *   2. The read itself: one `RowGroupBatch`-shaped item per row group, level 0, every row
 *      -- and the geometry field carrying `ARROW:extension:name`, which parquet-wasm 0.6
 *      does NOT write (verified: it hands back `List<Struct<{x,y}>>` with empty field
 *      metadata) and which `@geoarrow/deck.gl-geoarrow`'s auto-inference needs.
 *   3. That the whole table comes along -- attribute columns included, with no separate
 *      footer step -- because in this mode the table IS the file.
 *   4. That `vertex_err`/`simplify` are absent rather than approximated:
 *      `verticesDrawn === verticesDecoded`, and no `part` to re-thin from.
 *   5. The two refusals, both BEFORE any row group is fetched: WKB geometry and no `geo`
 *      metadata at all.
 *
 * Fixtures: `viewer/data/plain_*.parquet`, which are gitignored, so every test that needs
 * one skips with the command that rebuilds it rather than failing on a fresh clone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createReadStream, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { DataType } from "apache-arrow";
import type { RecordBatch } from "apache-arrow";

import { openPlainParquet, plainGeometry, tagGeometry } from "../src/plain.js";
import { buildRecordBatch } from "../src/geoarrow.js";
import { UnsupportedGeoParquetError, familyForRecordBatch } from "../src/layer-support.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");

const FIXTURES = ["plain_demo", "plain_big", "plain_wkb", "plain_nogeo"];
const missing = FIXTURES.filter((name) => !existsSync(path.join(DATA, `${name}.parquet`)));
const skip = missing.length === 0
  ? undefined
  : `needs viewer/data/{${missing.join(",")}}.parquet, which are gitignored -- build them ` +
    "with `.venv/bin/python packages/layers/test/support/gen_plain.py`";
const plainTest = (name: string, fn: () => void | Promise<void>): void => {
  if (skip === undefined) test(name, fn);
  else test(name, { skip }, fn);
};

/**
 * A real range server over `viewer/data`, recording every request it saw.
 *
 * Range semantics are not optional: object_store asks `HEAD` for the size, then reads the
 * footer in two ranges, then one range per row group -- so a server that ignored `Range`
 * would turn every row-group read into a whole-file download and the byte assertions below
 * would pass for the wrong reason.
 */
async function dataServer(): Promise<{
  origin: string;
  seen: { method: string; range: string | null }[];
  bytes: number;
  close: () => Promise<void>;
}> {
  const seen: { method: string; range: string | null }[] = [];
  let bytes = 0;
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? "/").replace(/^\//, "").split("?")[0]!);
    const file = path.join(DATA, name);
    seen.push({ method: req.method ?? "GET", range: req.headers.range ?? null });
    if (!file.startsWith(DATA) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const size = statSync(file).size;
    res.setHeader("Accept-Ranges", "bytes");
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (match) {
      const start = Number(match[1]);
      const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
      bytes += end - start + 1;
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": end - start + 1,
        ETag: '"plain-test"',
      });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    // A HEAD gets these headers and no body (node suppresses it), which is what
    // object_store's size probe wants; a bodied GET is the fallback nothing here uses.
    if (req.method !== "HEAD") bytes += size;
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": size,
      ETag: '"plain-test"',
    });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    get bytes() { return bytes; },
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

/**
 * Wait until no row-group read is in flight.
 *
 * Required before a test closes its server, and the reason is a real parquet-wasm hazard
 * worth naming: tearing the origin down while a read is pending makes object_store's error
 * path PANIC inside the wasm module ("RuntimeError: unreachable"), which surfaces as an
 * uncatchable async exception rather than a rejected promise. Reproduced directly, outside
 * this suite, and unrelated to `dispose()` (which already defers freeing the wasm file
 * handle until nothing is reading through it -- freeing it under a live read traps the same
 * way). Nothing in this package can catch it, so the tests simply do not create it.
 */
async function quiesce(source: { stats(): { inflight: number } }): Promise<void> {
  for (let i = 0; i < 400 && source.stats().inflight > 0; i++) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 25); });
  }
}

// ---- 1. the file's own `geo` metadata ---------------------------------------------------

test("plainGeometry: GeoArrow linestring metadata gives the column, depth and extension name", () => {
  assert.deepEqual(
    plainGeometry(
      { primary_column: "geometry", columns: { geometry: { encoding: "linestring" } } },
      "https://host/x.parquet"),
    {
      column: "geometry",
      depth: 1,
      encoding: "linestring",
      extensionName: "geoarrow.linestring",
      family: "LineString",
    });
});

test("plainGeometry: a non-default primary_column is honoured", () => {
  const found = plainGeometry(
    { primary_column: "geom", columns: { geom: { encoding: "multipolygon" } } },
    "https://host/x.parquet");
  assert.equal(found.column, "geom");
  assert.equal(found.depth, 3);
  assert.equal(found.extensionName, "geoarrow.multipolygon");
  assert.equal(found.family, "MultiPolygon");
});

test("plainGeometry: multipoint/multilinestring keep their OWN extension name", () => {
  // The one case a depth-derived extension name gets wrong: `multipoint` nests exactly as
  // deeply as `linestring` (depth 1), so tagging it `geoarrow.linestring` would have
  // deck.gl draw a bag of points as a path. The name comes from the `geo` encoding, and
  // the sublayer family from the name.
  const mp = plainGeometry(
    { primary_column: "geometry", columns: { geometry: { encoding: "multipoint" } } }, "u");
  assert.equal(mp.depth, 1);
  assert.equal(mp.extensionName, "geoarrow.multipoint");
  assert.equal(mp.family, "Point");
  const mls = plainGeometry(
    { primary_column: "geometry", columns: { geometry: { encoding: "multilinestring" } } }, "u");
  assert.equal(mls.depth, 2);
  assert.equal(mls.extensionName, "geoarrow.multilinestring");
  assert.equal(mls.family, "LineString");
});

test("plainGeometry: no `geo` metadata at all throws UnsupportedGeoParquetError", () => {
  assert.throws(() => plainGeometry(null, "https://host/x.parquet"), (err: unknown) => {
    assert.ok(err instanceof UnsupportedGeoParquetError);
    assert.equal(err.parquetUrl, "https://host/x.parquet");
    assert.equal(err.encoding, null);
    assert.match(err.message, /GeoArrow/);
    return true;
  });
});

test("plainGeometry: WKB geometry throws, with its own message and the rebuild flag", () => {
  assert.throws(
    () => plainGeometry(
      { primary_column: "geometry", columns: { geometry: { encoding: "wkb" } } },
      "https://host/x.parquet"),
    (err: unknown) => {
      assert.ok(err instanceof UnsupportedGeoParquetError);
      assert.equal(err.encoding, "wkb");
      assert.match(err.message, /"wkb"/);
      assert.match(err.message, /--encoding geoarrow/);
      return true;
    });
});

// ---- 2/3/4. the read ------------------------------------------------------------------

plainTest("plain mode: a real GeoParquet reads WHOLE -- every row group, every row, level 0", async () => {
  const server = await dataServer();
  const source = openPlainParquet({ parquetUrl: `${server.origin}/plain_demo.parquet` });
  try {
    const ready = await source.ready;
    // plain_demo.parquet is a copy of the GeoArrow LineString artifact: 10 row groups,
    // 3,000 rows -- read WHOLE, unlike the manifest path's LOD-filtered subset.
    assert.equal(ready.source, "plain");
    assert.equal(ready.depth, 1);
    assert.equal(ready.geometryColumn, "geometry");
    assert.equal(ready.byteLength, statSync(path.join(DATA, "plain_demo.parquet")).size);
    assert.equal(ready.rowGroupRows.length, 10);
    assert.equal(ready.rowGroupRows.reduce((a, b) => a + b, 0), 3000);
    assert.ok(ready.bbox, "a plain file's `geo` bbox still frames it");

    const seen: number[] = [];
    let rows = 0;
    for await (const item of source.stream()) {
      assert.equal(item.level, 0, "there is one level and it is 0");
      seen.push(item.group);
      rows += item.rows;
      assert.equal(item.rows, item.batch.numRows, "`rows` is what the batch carries");
      // No manifest means no `vertex_err` and no thinning -- see the Y3 assertions below.
      assert.equal(item.part, null);
      assert.equal(item.verticesDrawn, item.verticesDecoded);
      assert.ok(item.verticesDecoded > 0);
    }
    assert.deepEqual(seen.slice().sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal(rows, 3000);

    const stats = source.stats();
    assert.equal(stats.source, "plain");
    assert.equal(stats.manifestUrl, null, "there is no manifest to record");
    assert.equal(stats.coalescedSpans, 10, "one read per row group");
    // parquet-wasm owns its fetches, so there is no `If-Match` to send.
    assert.equal(stats.etagEnforcement, "unpinned");
    assert.equal(stats.etag, null);
  } finally {
    source.dispose();
    await quiesce(source);
    await server.close();
  }
});

plainTest("plain mode: the geometry field carries ARROW:extension:name, so a sublayer can be picked", async () => {
  // parquet-wasm 0.6 does not apply GeoParquet `geo` -> GeoArrow extension types, so the
  // batch it returns has EMPTY field metadata; without re-tagging it here,
  // `@geoarrow/deck.gl-geoarrow`'s auto-inference finds no geometry column and every
  // sublayer draws nothing.
  const server = await dataServer();
  const source = openPlainParquet({ parquetUrl: `${server.origin}/plain_demo.parquet` });
  try {
    for await (const item of source.stream()) {
      const field = item.batch.schema.fields.find((f) => f.name === "geometry");
      assert.ok(field, "the geometry column is still called what the file calls it");
      assert.equal(field.metadata.get("ARROW:extension:name"), "geoarrow.linestring");
      // Separated coords (`struct<x,y>`), which is what geoarrow-js's `isGeomSeparate`
      // wants -- not interleaved `FixedSizeList`.
      let type = field.type;
      while (DataType.isList(type)) type = type.children[0]!.type;
      assert.ok(DataType.isStruct(type), `innermost coords are ${String(type)}`);
      assert.equal(familyForRecordBatch(item.batch), "LineString");
      break;
    }
  } finally {
    source.dispose();
    await quiesce(source);
    await server.close();
  }
});

plainTest("plain mode: every attribute column comes along, with no separate footer step", async () => {
  // In this mode the table IS the file, so a column picker needs nothing extra: `schema()`
  // answers from the metadata already in hand, and the batches carry every column.
  const server = await dataServer();
  const source = openPlainParquet({ parquetUrl: `${server.origin}/plain_big.parquet` });
  try {
    await source.ready;
    const before = server.seen.length;
    const columns = await source.schema();
    assert.deepEqual(
      columns.map((c) => c.name).sort(),
      ["category", "geometry", "lod_level"],
      "the file's own top-level columns");
    assert.equal(columns.find((c) => c.name === "geometry")?.nested, true);
    assert.equal(columns.find((c) => c.name === "category")?.nested, false);
    assert.equal(server.seen.length, before, "schema() costs no request at all");
    assert.equal(source.stats().footerBytes, 0, "and no footer read to report");

    for await (const item of source.stream()) {
      assert.deepEqual(
        item.batch.schema.fields.map((f) => f.name).sort(),
        ["category", "geometry", "lod_level"]);
      assert.ok(item.batch.getChild("category"), "an accessor can read it straight off");
      break;
    }
  } finally {
    source.dispose();
    await quiesce(source);
    await server.close();
  }
});

plainTest("plain mode: the file is read ONCE -- one range per row group, no over-fetch", async () => {
  const server = await dataServer();
  const size = statSync(path.join(DATA, "plain_big.parquet")).size;
  const source = openPlainParquet({ parquetUrl: `${server.origin}/plain_big.parquet` });
  try {
    const ready = await source.ready;
    assert.equal(ready.rowGroupRows.length, 101);   // see test/support/gen_plain.py
    let rows = 0;
    let groups = 0;
    for await (const item of source.stream()) {
      rows += item.rows;
      groups += 1;
    }
    assert.equal(groups, 101);
    assert.equal(rows, 101 * 400);
    // The whole file, once, and not a byte more: this is the assertion that proves the
    // per-row-group selection actually selects. parquet-wasm's `rowGroups` option is
    // silently ignored in 0.6.1 (see `plain.ts`'s docstring), so a read that used it would
    // download the file once PER ROW GROUP and land this at 101x. A few bytes either side
    // of 1.00x is the footer being re-read and the trailing magic not being, so the bound
    // is a ratio rather than an equality.
    const ratio = server.bytes / size;
    assert.ok(
      ratio > 0.99 && ratio < 1.05,
      `${server.bytes} bytes served for a ${size}-byte file (${ratio.toFixed(3)}x)`);
  } finally {
    source.dispose();
    await quiesce(source);
    await server.close();
  }
});

plainTest("plain mode: an aborted stream stops issuing reads and ends", async () => {
  const server = await dataServer();
  const source = openPlainParquet({ parquetUrl: `${server.origin}/plain_big.parquet` });
  const controller = new AbortController();
  try {
    let arrived = 0;
    for await (const _item of source.stream(controller.signal)) {
      arrived += 1;
      if (arrived === 2) controller.abort();
    }
    // Ends rather than throwing: a superseded plan is expected, and the layer's `_load`
    // discards a stale generation's results anyway. What matters is that it did not go on
    // to read all 101.
    assert.ok(arrived < 101, `stopped after ${arrived} row groups`);
  } finally {
    source.dispose();
    await quiesce(source);
    await server.close();
  }
});

// ---- 5. what plain mode refuses to guess at --------------------------------------------

plainTest("plain mode: WKB geometry fails BEFORE any row group is fetched", async () => {
  const server = await dataServer();
  const source = openPlainParquet({ parquetUrl: `${server.origin}/plain_wkb.parquet` });
  try {
    await assert.rejects(() => source.ready, (err: unknown) => {
      assert.ok(err instanceof UnsupportedGeoParquetError);
      assert.equal(err.encoding, "wkb");
      return true;
    });
  } finally {
    source.dispose();
    await quiesce(source);
    await server.close();
  }
});

plainTest("plain mode: a Parquet with no `geo` metadata fails with encoding null", async () => {
  const server = await dataServer();
  const source = openPlainParquet({ parquetUrl: `${server.origin}/plain_nogeo.parquet` });
  try {
    await assert.rejects(() => source.ready, (err: unknown) => {
      assert.ok(err instanceof UnsupportedGeoParquetError);
      assert.equal(err.encoding, null);
      return true;
    });
  } finally {
    source.dispose();
    await quiesce(source);
    await server.close();
  }
});

/**
 * `tagGeometry` writes the file's declared GeoArrow encoding onto a column parquet-wasm
 * handed back untagged. Until it checked, it would write ANY name onto ANY shape -- so a
 * third-party file whose `geo` metadata disagrees with its own Arrow schema was stamped
 * "correct" here and only failed later, inside `@geoarrow/deck.gl-geoarrow`, with a message
 * naming nothing the user could act on.
 *
 * These need no fixture and no server: the input is a RecordBatch built by hand in exactly
 * the state parquet-wasm produces (right shape, empty field metadata), so unlike the reads
 * above they run on a fresh clone.
 */
function untaggedPolygonBatch(): RecordBatch {
  // Nesting 2 -- `list<list<struct<x,y>>>`, a Polygon -- with the extension tag removed,
  // which is the shape and metadata state parquet-wasm 0.6 hands back.
  const batch = buildRecordBatch(2, {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 1, 0]),
    y: Float64Array.from([0, 0, 1, 1]),
    offsets: [Int32Array.from([0, 1]), Int32Array.from([0, 4])],
  });
  batch.schema.fields.find((f) => f.name === "geometry")?.metadata.delete("ARROW:extension:name");
  return batch;
}

test("tagGeometry: writes the declared encoding onto the geometry column", () => {
  const tagged = tagGeometry(untaggedPolygonBatch(), "geometry", "geoarrow.polygon");
  const field = tagged.schema.fields.find((f) => f.name === "geometry");
  assert.equal(field?.metadata.get("ARROW:extension:name"), "geoarrow.polygon");
});

test("tagGeometry: refuses an encoding the column's Arrow type cannot be", () => {
  // The file's `geo` says MultiPolygon; its schema is a Polygon. Rejected here, naming the
  // column and both readings, rather than inside the deck.gl layer.
  assert.throws(
    () => tagGeometry(untaggedPolygonBatch(), "geometry", "geoarrow.multipolygon"),
    /geometry.*geoarrow\.multipolygon/s,
  );
});
