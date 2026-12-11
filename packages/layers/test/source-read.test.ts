/**
 * `source.ts`, the read half: `explain`, `readRowGroups`, `rebuild`, `read`, `query`,
 * `getFeatures` and `getQueryMetadata`.
 *
 * Manifest-path tests run over the in-process `fileServer` (every request observable);
 * plain-path tests need a real listener (`httpFileServer`), because ParquetSource makes its own
 * range requests. Fixtures are gitignored; a test whose fixture is missing is skipped with
 * the command that rebuilds it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { convertArrowToSchema } from "@loaders.gl/core/schema-utils";

import { Field, Float64, Table, Utf8 } from "apache-arrow";
import type { RecordBatch } from "apache-arrow";

import { conformBatch, createCOGeoParquetSource } from "../src/source.js";
import { buildRecordBatch } from "../src/geoarrow.js";
import type { COGeoParquetReadOptions, COGeoParquetSource } from "../src/source.js";
import { decodeManifest } from "../src/manifest.js";
import { isPlanAborted } from "../src/view-plan.js";
import type { FetchLike } from "../src/net.js";
import { fileServer, httpFileServer, routedFetch } from "./support/file-fetch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");

function fixtureTest(files: readonly string[], rebuild: string, name: string, fn: () => Promise<void>): void {
  const missing = files.filter((f) => !existsSync(path.join(DATA, f)));
  if (missing.length === 0) test(name, fn);
  else test(name, { skip: `needs viewer/data/{${missing.join(",")}}, which are gitignored -- build with \`${rebuild}\`` }, fn);
}
const VIEWER_FIXTURES = ".venv/bin/python packages/layers/test/support/gen_viewer_fixtures.py";
const ATTRS_FIXTURES = ".venv/bin/python packages/layers/test/support/gen_attrs.py";
const PLAIN_FIXTURES = ".venv/bin/python packages/layers/test/support/gen_plain.py";
const VERR_FIXTURES = ".venv/bin/python packages/layers/test/support/gen_verr.py";

const asCoreFetch = (impl: FetchLike): typeof fetch => impl as unknown as typeof fetch;

/** `<name>.parquet` and `<name>.gpqm`, served from one in-process fetch. */
function artifactServer(name: string) {
  const parquet = fileServer(path.join(DATA, `${name}.parquet`));
  const manifest = fileServer(path.join(DATA, `${name}.gpqm`));
  const fetch = routedFetch({ [`${name}.parquet`]: parquet.impl, [`${name}.gpqm`]: manifest.impl });
  return { parquet, manifest, fetch };
}

/** Parquet requests other than the 1-byte open probe -- i.e. row-group reads. */
function rowGroupRequests(server: ReturnType<typeof artifactServer>): number {
  return server.parquet.requests.filter((r) => r.range !== "bytes=0-0").length;
}

function openArtifact(name: string, columns?: readonly string[]) {
  const server = artifactServer(name);
  const source = createCOGeoParquetSource(`https://host/${name}.parquet`, {
    core: { fetch: asCoreFetch(server.fetch) },
    ...(columns === undefined ? {} : { cogeoparquet: { columns } }),
  });
  return { server, source };
}

/** A box covering the middle `fraction` of the artifact's own bbox. */
async function innerBox(source: COGeoParquetSource, fraction: number): Promise<[[number, number], [number, number]]> {
  const [[w, s], [e, n]] = (await source.getMetadata()).layers[0]!.boundingBox!;
  const cx = (w + e) / 2;
  const cy = (s + n) / 2;
  const hx = ((e - w) * fraction) / 2;
  const hy = ((n - s) * fraction) / 2;
  return [[cx - hx, cy - hy], [cx + hx, cy + hy]];
}

async function collect(iterable: AsyncIterable<RecordBatch>): Promise<RecordBatch[]> {
  const out: RecordBatch[] = [];
  for await (const batch of iterable) out.push(batch);
  return out;
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

interface Provenance { level: number; group: number; rows: number; verticesDecoded: number; verticesDrawn: number }
function provenance(batch: RecordBatch): Provenance {
  const raw = batch.metadata.get("cogeoparquet.provenance");
  assert.ok(raw !== undefined, "the batch carries cogeoparquet.provenance");
  return JSON.parse(raw) as Provenance;
}

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "explain over a viewport plans without fetching a row group", async () => {
  const { server, source } = openArtifact("tx");
  const boundingBox = await innerBox(source, 0.2);
  const before = server.parquet.requests.length;
  const explained = await source.explain({ boundingBox, zoom: 7 });
  assert.ok(explained.viewPlan.level >= 0);
  assert.ok(explained.viewPlan.picked.length > 0);
  assert.equal(explained.spatial.support, "pushdown");
  assert.equal(explained.source, "cogeoparquet");
  // The loaders.gl half of the shape is the standard one.
  assert.ok(Array.isArray(explained.plan), "plan is the TableQueryPlan");
  assert.ok(explained.sourceColumns.includes("geometry"));
  assert.equal(explained.operators.predicate.support, "unsupported");
  assert.equal(server.parquet.requests.length, before, "explain fetches no row group");
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "read yields one tagged batch per planned row group", async () => {
  const { source } = openArtifact("tx");
  const options: COGeoParquetReadOptions = { boundingBox: await innerBox(source, 0.3), zoom: 7 };
  const { viewPlan } = await source.explain(options);
  const planned = viewPlan.picked.reduce((sum, p) => sum + p.groups.length, 0);
  const batches = await collect(source.read(options));
  assert.ok(planned > 0);
  assert.equal(batches.length, planned);
  const keys = new Set<string>();
  for (const batch of batches) {
    const geometry = batch.schema.fields.find((f) => f.name === "geometry")!;
    assert.equal(geometry.metadata.get("ARROW:extension:name"), "geoarrow.point");
    const p = provenance(batch);
    assert.equal(p.rows, batch.numRows);
    assert.ok(p.verticesDrawn <= p.verticesDecoded);
    keys.add(`${p.level}:${p.group}`);
  }
  assert.equal(keys.size, planned, "every planned row group appears once");
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "query equals collected read", async () => {
  const { source } = openArtifact("tx");
  const options: COGeoParquetReadOptions = { boundingBox: await innerBox(source, 0.3), zoom: 7 };
  const table = await source.query(options);
  const batches = await collect(source.read(options));
  assert.equal(table.numRows, batches.reduce((sum, b) => sum + b.numRows, 0));
  assert.ok(table.numRows > 0);
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "getFeatures maps params onto query; only arrow", async () => {
  const { source } = openArtifact("tx");
  const boundingBox = await innerBox(source, 0.3);
  const features = await source.getFeatures({ layers: [], boundingBox, zoom: 8 });
  const table = await source.query({ boundingBox, zoom: 8 });
  assert.ok("numRows" in features && "batches" in features, "an Arrow Table");
  assert.equal(features.numRows, table.numRows);
  await assert.rejects(
    () => source.getFeatures({ layers: [], boundingBox, zoom: 8, format: "geojson" }),
    /unsupported format 'geojson'/);
  await source.close();
});

fixtureTest(["plain_demo.parquet"], PLAIN_FIXTURES, "plain path ignores the viewport and reads every row group", async () => {
  const server = await httpFileServer(DATA);
  const warn = console.warn;
  console.warn = () => {};
  const source = createCOGeoParquetSource(`${server.origin}/plain_demo.parquet`, {});
  try {
    const tiny: [[number, number], [number, number]] = [[0, 0], [0.0001, 0.0001]];
    const explained = await source.explain({ boundingBox: tiny });
    assert.equal(explained.spatial.support, "none");
    const groups = explained.viewPlan.picked.reduce((sum, p) => sum + p.groups.length, 0);
    assert.equal(groups, 10);
    const batches = await collect(source.read({ boundingBox: tiny }));
    assert.equal(batches.length, 10);
    const coordinates = batches.reduce((sum, b) => sum + provenance(b).verticesDrawn, 0);
    assert.equal(coordinates, 9000);
    // A plain batch has no part, so rebuild hands it back unchanged.
    for await (const item of source.readRowGroups(explained.viewPlan, {})) {
      assert.equal(source.rebuild(item, { qMin: 50 }), item);
      break;
    }
  } finally {
    console.warn = warn;
    await source.close();
    // reads already in flight are aborted by close(); let them settle before
    // the listener goes away (as plain-mode.test.ts's `quiesce` does).
    for (let i = 0; i < 400 && source.getTelemetry().inflight > 0; i++) await sleep(25);
    await server.close();
  }
});

fixtureTest(["lines_verr.parquet", "lines_verr.gpqm"], VERR_FIXTURES, "rebuild re-thins without refetch", async () => {
  const { server, source } = openArtifact("lines_verr");
  const { viewPlan } = await source.explain({});
  let item;
  for await (const arrival of source.readRowGroups(viewPlan, { simplify: { qMin: 0 } })) {
    item = arrival;
    break;
  }
  assert.ok(item !== undefined);
  assert.ok(item.part !== null);
  const before = server.parquet.requests.length;
  const rebuilt = source.rebuild(item, { qMin: 120 });
  assert.equal(rebuilt.level, item.level);
  assert.equal(rebuilt.group, item.group);
  assert.ok(rebuilt.verticesDrawn <= item.verticesDrawn,
    `${rebuilt.verticesDrawn} <= ${item.verticesDrawn}`);
  assert.ok(rebuilt.verticesDrawn < item.verticesDecoded, "a large threshold thins something");
  assert.equal(server.parquet.requests.length, before, "no refetch");
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "abort mid-read rejects as an abort and issues nothing more", async () => {
  // One read at a time, so a wide plan still has reads queued when the abort lands.
  const server = artifactServer("tx");
  const source = createCOGeoParquetSource("https://host/tx.parquet", {
    core: { fetch: asCoreFetch(server.fetch) },
    cogeoparquet: { concurrency: 1 },
  });
  const options: COGeoParquetReadOptions = { budget: 2_000_000 };
  const { viewPlan } = await source.explain(options);
  const planned = viewPlan.picked.reduce((sum, p) => sum + p.groups.length, 0);
  assert.ok(planned > 3, `a plan wide enough to abort mid-way (${planned} groups)`);

  const controller = new AbortController();
  const iterator = source.read({ ...options, signal: controller.signal })[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.done, false);
  controller.abort();
  const error = await iterator.next().then(() => null, (e: unknown) => e);
  assert.ok(isPlanAborted(error), `rejects as an abort: ${String(error)}`);
  // A read already under way is cancelled one macrotask after its last waiter leaves, so a
  // plan that supersedes this one can join it instead of fetching it again.
  await sleep(5);
  const atAbort = rowGroupRequests(server);
  await sleep(50);
  assert.equal(rowGroupRequests(server), atAbort, "no row-group request starts after the abort");
  assert.ok(atAbort < planned, "the abort cut the plan short");
  await source.close();
});

fixtureTest(["attrs.parquet", "attrs.gpqm"], ATTRS_FIXTURES, "an unknown column throws before any row-group read", async () => {
  const { server, source } = openArtifact("attrs", ["class"]);
  const iterator = source.read({ columns: ["nope"] })[Symbol.asyncIterator]();
  await assert.rejects(() => iterator.next(), /not in the source's columns/);
  assert.equal(rowGroupRequests(server), 0);
  await source.close();
});

fixtureTest(["attrs.parquet", "attrs.gpqm"], ATTRS_FIXTURES, "columns narrows the attributes; geometry stays", async () => {
  const { source } = openArtifact("attrs", ["class", "height"]);
  const all = await collect(source.read({}));
  const announced = (await source.getSchema()).fields;
  for (const batch of all) {
    assert.deepEqual(convertArrowToSchema(batch.schema).fields, announced, "every batch is typed as getSchema says");
  }
  assert.deepEqual(all[0]!.schema.fields.map((f) => f.name), ["lod_level", "geometry", "class", "height"]);
  const narrowed = await collect(source.read({ columns: ["height"] }));
  assert.deepEqual(narrowed[0]!.schema.fields.map((f) => f.name), ["lod_level", "geometry", "height"]);
  assert.ok(narrowed[0]!.metadata.has("cogeoparquet.provenance"), "projection keeps provenance");
  const explained = await source.explain({ columns: ["height"] });
  assert.deepEqual(explained.outputColumns, ["lod_level", "geometry", "height"]);
  assert.equal(explained.operators.projection.enabled, true);
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "getQueryMetadata: type, row count and geometry role", async () => {
  const { server, source } = openArtifact("tx");
  const metadata = await source.getQueryMetadata();
  assert.equal(metadata.sourceType, "cogeoparquet");
  assert.equal(metadata.queryType, "table");
  const bytes = gunzipSync(readFileSync(path.join(DATA, "tx.gpqm")));
  const manifest = decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const formatSpecific = (await source.getMetadata({ formatSpecificMetadata: true })).formatSpecificMetadata!;
  const fileRows = (formatSpecific["rowGroupRows"] as number[]).reduce((a, b) => a + b, 0);
  assert.equal(metadata.statistics?.rowCount, manifest.header.rows ?? fileRows);
  assert.equal(metadata.statistics?.rowCount, fileRows);
  const geometry = metadata.columns.find((c) => c.name === "geometry");
  assert.equal(geometry?.role, "geometry");
  assert.equal(metadata.capabilities.bounds, "pushdown");
  assert.equal(rowGroupRequests(server), 0, "metadata discovery reads no row group");
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "breaking out of read() cancels the rest of the plan", async () => {
  const server = artifactServer("tx");
  const source = createCOGeoParquetSource("https://host/tx.parquet", {
    core: { fetch: asCoreFetch(server.fetch) },
    cogeoparquet: { concurrency: 1 },
  });
  const options: COGeoParquetReadOptions = { budget: 2_000_000 };
  const { viewPlan } = await source.explain(options);
  const planned = viewPlan.picked.reduce((sum, p) => sum + p.groups.length, 0);
  assert.ok(planned > 3, `a wide plan (${planned} groups)`);
  for await (const batch of source.read(options)) {
    assert.ok(batch.numRows >= 0);
    break;
  }
  await sleep(100);
  const requested = rowGroupRequests(server);
  assert.ok(requested < planned, `${requested} row-group requests for ${planned} planned`);
  await sleep(50);
  assert.equal(rowGroupRequests(server), requested, "nothing more starts after the early exit");
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "getFeatures rejects a crs other than EPSG:4326", async () => {
  const { source } = openArtifact("tx");
  const boundingBox = await innerBox(source, 0.1);
  await assert.rejects(
    () => source.getFeatures({ layers: [], boundingBox, crs: "EPSG:3857" }),
    /unsupported crs 'EPSG:3857'/);
  await assert.rejects(
    () => source.getFeatures({ layers: [], boundingBox, requestCrs: "EPSG:3857" }),
    /unsupported crs 'EPSG:3857'/);
  const ok = await source.getFeatures({ layers: [], boundingBox, crs: "EPSG:4326", requestCrs: "EPSG:4326" });
  assert.ok("numRows" in ok);
  await source.close();
});

test("an all-null attribute row group is typed as the schema announces, so batches make one Table", () => {
  const point = (n: number, attrs: Map<string, unknown[]>) => buildRecordBatch(0, {
    lodLevel: new Uint8Array(n), x: new Float64Array(n), y: new Float64Array(n), offsets: [], attributes: attrs,
  });
  const announced = [
    Field.new({ name: "class", type: new Utf8(), nullable: true }),
    Field.new({ name: "height", type: new Float64(), nullable: true }),
  ];
  const full = point(2, new Map<string, unknown[]>([["class", ["a", "b"]], ["height", [1, 2]]]));
  const empty = point(3, new Map<string, unknown[]>([["class", [null, null, null]], ["height", [null, null, null]]]));
  assert.equal(String(empty.schema.fields[2]!.type), "Null", "the raw batch infers Null");
  assert.throws(() => new Table([full, empty]), "unconformed batches cannot share a Table");

  const conformed = conformBatch(empty, announced);
  assert.deepEqual(conformed.schema.fields.map((f) => String(f.type)), full.schema.fields.map((f) => String(f.type)));
  assert.equal(conformed.numRows, 3);
  assert.equal(conformed.getChild("class")!.get(0), null);
  assert.equal(conformed.getChild("height")!.nullCount, 3);
  const table = new Table([full, conformed]);
  assert.equal(table.numRows, 5);
  // A batch that already matches is passed through untouched.
  assert.equal(conformBatch(full, announced), full);
});

// ---- one source, many reads ----------------------------------------------------------
//
// The source is meant to be shared (several layers, a layer plus a `query()`), so a read
// that ends -- completed, or left early -- must not cancel anything that is not its own:
// not a later `getColumns()` (which reads the footer through the same range stack), and
// not another read still in flight.

/** {@link artifactServer}'s fetch, with every request delayed so concurrent reads overlap. */
function slowArtifactServer(name: string, delayMs: number) {
  const server = artifactServer(name);
  const fetch: FetchLike = async (url, init) => {
    await sleep(delayMs);
    if (init?.signal?.aborted) {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    }
    return server.fetch(url, init);
  };
  return { ...server, fetch };
}

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "getColumns() after a completed read", async () => {
  const { source } = openArtifact("tx");
  const table = await source.query({});
  assert.ok(table.numRows > 0);
  const columns = await source.getColumns();
  assert.ok(columns.some((c) => c.name === "geometry"), "the footer read is not cancelled by the finished read");
  // And again, after a second read: nothing was memoised as a failure.
  await source.query({});
  assert.deepEqual(await source.getColumns(), columns);
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "getColumns() and a full read after an early break", async () => {
  const server = slowArtifactServer("tx", 2);
  const source = createCOGeoParquetSource("https://host/tx.parquet", {
    core: { fetch: asCoreFetch(server.fetch) },
  });
  const options: COGeoParquetReadOptions = { budget: 2_000_000 };
  for await (const batch of source.read(options)) {
    assert.ok(batch.numRows >= 0);
    break;
  }
  const columns = await source.getColumns();
  assert.ok(columns.some((c) => c.name === "geometry"));
  const { viewPlan } = await source.explain(options);
  const planned = viewPlan.picked.reduce((sum, p) => sum + p.groups.length, 0);
  const batches = await collect(source.read(options));
  assert.equal(batches.length, planned, "a later read is not cancelled by the earlier one's exit");
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "two concurrent reads on one source both complete", async () => {
  // Reference row counts from a source of their own.
  const reference = openArtifact("tx");
  const md = await reference.source.getMetadata();
  const [[w, s], [e, n]] = md.layers[0]!.boundingBox!;
  const small: COGeoParquetReadOptions = {
    boundingBox: [[w, s], [w + (e - w) * 0.05, s + (n - s) * 0.05]], budget: 2_000,
  };
  const big: COGeoParquetReadOptions = { budget: 2_000_000 };
  const wantSmall = (await reference.source.query(small)).numRows;
  const wantBig = (await reference.source.query(big)).numRows;
  await reference.source.close();
  assert.ok(wantBig > wantSmall, `the big read outlasts the small one (${wantBig} vs ${wantSmall} rows)`);

  // One read at a time, so the big read has a long queue of unissued reads; the small read
  // is warmed into the decode cache first, so it finishes -- without queueing behind the
  // big one -- while that queue is still long.
  const server = slowArtifactServer("tx", 5);
  const source = createCOGeoParquetSource("https://host/tx.parquet", {
    core: { fetch: asCoreFetch(server.fetch) },
    cogeoparquet: { concurrency: 1 },
  });
  const rows = async (options: COGeoParquetReadOptions): Promise<number> =>
    (await collect(source.read(options))).reduce((sum, b) => sum + b.numRows, 0);
  assert.equal(await rows(small), wantSmall);
  /** The big read, started and advanced to its first batch -- so its whole plan is
   *  dispatched -- before `meanwhile` runs; then drained. */
  const bigAround = async (meanwhile: () => Promise<void>): Promise<number> => {
    const iterator = source.read(big)[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    let total = first.value!.numRows;
    await meanwhile();
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
      total += next.value.numRows;
    }
    return total;
  };
  let gotSmall = -1;
  const gotBig = await bigAround(async () => { gotSmall = await rows(small); });
  assert.equal(gotSmall, wantSmall);
  assert.equal(gotBig, wantBig, "the small read finishing does not cancel the big one");

  // And an early break by one reader leaves a concurrent reader alone.
  const gotBig2 = await bigAround(async () => {
    for await (const batch of source.read(small)) { assert.ok(batch); break; }
  });
  assert.equal(gotBig2, wantBig, "an early break by one reader does not cancel another");
  await source.close();
});
