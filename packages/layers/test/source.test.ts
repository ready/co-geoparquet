/**
 * `source.ts`: `COGeoParquetSource` as a loaders.gl v5 `DataSource` -- the open path
 * (companion probe, manifest vs plain routing), `getMetadata`, `getSchema`, `getColumns`,
 * `getTelemetry` and `close`.
 *
 * Manifest-path tests run over the in-process `fileServer` (every request observable, no
 * socket); plain-path tests need a real listener (`httpFileServer`), because ParquetSource
 * makes its own range requests. Fixtures are gitignored; a test whose fixture is missing is skipped
 * with the command that rebuilds it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { createDataSource } from "@loaders.gl/core";
import { convertArrowToSchema } from "@loaders.gl/core/schema-utils";
import type { RecordBatch } from "apache-arrow";

import {
  COGeoParquetSource,
  COGeoParquetSourceLoader,
  createCOGeoParquetSource,
} from "../src/source.js";
import { MissingManifestError } from "../src/layer-support.js";
import { createLoadersFetcher } from "../src/loaders-reader.js";
import { decodeManifest } from "../src/manifest.js";
import type { FetchLike } from "../src/net.js";
import { fileServer, httpFileServer, routedFetch } from "./support/file-fetch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");

/** A test that needs these gitignored `viewer/data` files, skipped with the rebuild
 *  command when any is missing. */
function fixtureTest(files: readonly string[], rebuild: string, name: string, fn: () => Promise<void>): void {
  const missing = files.filter((f) => !existsSync(path.join(DATA, f)));
  if (missing.length === 0) test(name, fn);
  else test(name, { skip: `needs viewer/data/{${missing.join(",")}}, which are gitignored -- build with \`${rebuild}\`` }, fn);
}
const VIEWER_FIXTURES = ".venv/bin/python packages/layers/test/support/gen_viewer_fixtures.py";
const ATTRS_FIXTURES = ".venv/bin/python packages/layers/test/support/gen_attrs.py";
const PLAIN_FIXTURES = ".venv/bin/python packages/layers/test/support/gen_plain.py";

/** loaders.gl types `core.fetch` as the DOM `fetch`; our fixture servers return a
 *  structural subset of `Response`, which is all the source reads. */
const asCoreFetch = (impl: FetchLike): typeof fetch => impl as unknown as typeof fetch;

/** `tx.parquet` and its manifest, served from one in-process fetch. */
function txServer() {
  const parquet = fileServer(path.join(DATA, "tx.parquet"));
  const manifest = fileServer(path.join(DATA, "tx.gpqm"));
  return { parquet, manifest, fetch: routedFetch({ "tx.parquet": parquet.impl, "tx.gpqm": manifest.impl }) };
}

test("constructor does no I/O", () => {
  let calls = 0;
  const counting: FetchLike = () => {
    calls += 1;
    return Promise.reject(new Error("no request expected"));
  };
  const source = new COGeoParquetSource("https://host/tx.parquet", { core: { fetch: asCoreFetch(counting) } });
  assert.ok(source instanceof COGeoParquetSource);
  assert.equal(calls, 0);
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "manifest path metadata: one layer, manifest bbox, no footer read", async () => {
  const server = txServer();
  const source = createCOGeoParquetSource("https://host/tx.parquet", { core: { fetch: asCoreFetch(server.fetch) } });
  const metadata = await source.getMetadata({ formatSpecificMetadata: true });
  assert.equal(metadata.layers.length, 1);
  assert.equal(metadata.formatSpecificMetadata?.["source"], "manifest");
  assert.equal(metadata.formatSpecificMetadata?.["depth"], 0);

  const bytes = gunzipSync(readFileSync(path.join(DATA, "tx.gpqm")));
  const header = decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)).header;
  const [w, s, e, n] = header.bbox!;
  assert.deepEqual(metadata.layers[0]!.boundingBox, [[w, s], [e, n]]);
  // The decoded manifest rides along (what `COGeoParquetLayer` hands `onPlan`).
  assert.deepEqual((metadata.formatSpecificMetadata?.["manifest"] as { header: unknown }).header, header);
  assert.deepEqual(metadata.layers[0]!.crs, ["EPSG:4326"]);

  // The footer sits at the END of the file; on the manifest path nothing reads there.
  const size = server.parquet.size;
  assert.ok(server.parquet.ranges.every(([, end]) => end <= size - 8),
    `no range touches the footer: ${JSON.stringify(server.parquet.ranges)}`);
  // At most the one-byte request that sizes the object and pins its ETag.
  assert.equal(source.getTelemetry().footerBytes, 0);
  assert.equal(server.parquet.requests.length, 1, `only the 1-byte probe: ${JSON.stringify(server.parquet.requests)}`);
  await source.close();
});

fixtureTest(["plain_demo.parquet"], PLAIN_FIXTURES, "plain path metadata: a manifest-less file reads as plain", async () => {
  const server = await httpFileServer(DATA);
  const warn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args[0]); };
  const source = createCOGeoParquetSource(`${server.origin}/plain_demo.parquet`, {});
  try {
    const metadata = await source.getMetadata({ formatSpecificMetadata: true });
    assert.equal(metadata.formatSpecificMetadata?.["source"], "plain");
    assert.equal(metadata.formatSpecificMetadata?.["geometryColumn"], "geometry");
    assert.equal(metadata.formatSpecificMetadata?.["manifest"], undefined, "no manifest to hand over");
    assert.equal(metadata.layers.length, 1);
    assert.equal(warnings.length, 1, "the plain-mode notice is printed once");
    assert.ok(server.seen.some((r) => r.path === "plain_demo.gpqm"), "the companion was probed");
  } finally {
    console.warn = warn;
    await source.close();
    await server.close();
  }
});

test("missingManifest error: a manifest-less file rejects with MissingManifestError", async () => {
  const source = createCOGeoParquetSource("https://host/plain_demo.parquet", {
    core: { fetch: asCoreFetch(routedFetch({})) },
    cogeoparquet: { missingManifest: "error" },
  });
  await assert.rejects(() => source.getMetadata(), MissingManifestError);
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "one manifest request under parallel calls, and no probe", async () => {
  const server = txServer();
  const source = createCOGeoParquetSource("https://host/tx.parquet", { core: { fetch: asCoreFetch(server.fetch) } });
  await Promise.all([source.getMetadata(), source.getSchema(), source.getMetadata()]);
  const probes = server.manifest.requests.filter((r) => r.method === "HEAD" || r.range === "bytes=0-0");
  assert.equal(probes.length, 0, `no companion probe: ${JSON.stringify(server.manifest.requests)}`);
  assert.equal(server.manifest.requests.length, 1, "one manifest read, which also answers whether it exists");
  await source.close();
});

test("a 403 on the manifest means no manifest: missingManifest error rejects with MissingManifestError", async () => {
  const forbidden: FetchLike = () => Promise.resolve(new Response(null, { status: 403 })) as never;
  const source = createCOGeoParquetSource("https://host/plain_demo.parquet", {
    core: { fetch: asCoreFetch(routedFetch({ "plain_demo.gpqm": forbidden })), onError: () => {} },
    cogeoparquet: { missingManifest: "error" },
  });
  const error = await source.getMetadata().then(() => null, (e: unknown) => e);
  assert.ok(error instanceof MissingManifestError, String(error));
  assert.equal(error.status, 403);
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "a 5xx on the manifest GET falls back to the probe, then reads it", async () => {
  const server = txServer();
  let first = true;
  const flaky: FetchLike = (url, init) => {
    if (first) { first = false; return Promise.resolve(new Response(null, { status: 503 })) as never; }
    return server.manifest.impl(url, init);
  };
  const source = createCOGeoParquetSource("https://host/tx.parquet", {
    core: { fetch: asCoreFetch(routedFetch({ "tx.parquet": server.parquet.impl, "tx.gpqm": flaky })) },
  });
  const metadata = await source.getMetadata({ formatSpecificMetadata: true });
  assert.equal(metadata.formatSpecificMetadata?.["source"], "manifest");
  await source.close();
});

test("open failure is sticky: the same error, and onError called once", async () => {
  const errors: Error[] = [];
  const source = createCOGeoParquetSource("https://host/plain_demo.parquet", {
    core: { fetch: asCoreFetch(routedFetch({})), onError: (error) => { errors.push(error); } },
    cogeoparquet: { missingManifest: "error" },
  });
  const e1 = await source.getMetadata().then(() => null, (e: unknown) => e);
  const e2 = await source.getSchema().then(() => null, (e: unknown) => e);
  assert.ok(e1 instanceof MissingManifestError);
  assert.equal(e2, e1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0], e1);
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "getSchema has geometry and lod_level and reads no footer", async () => {
  const server = txServer();
  const source = createCOGeoParquetSource("https://host/tx.parquet", { core: { fetch: asCoreFetch(server.fetch) } });
  const schema = await source.getSchema();
  const names = schema.fields.map((f) => f.name);
  assert.ok(names.includes("geometry"), names.join());
  assert.ok(names.includes("lod_level"), names.join());
  const geometry = schema.fields.find((f) => f.name === "geometry")!;
  assert.equal(geometry.metadata?.["ARROW:extension:name"], "geoarrow.point");
  // At most the one-byte request that sizes the object and pins its ETag.
  assert.equal(source.getTelemetry().footerBytes, 0);
  await source.close();
});

fixtureTest(["attrs.parquet", "attrs.gpqm"], ATTRS_FIXTURES, "getColumns lists attributes", async () => {
  const parquet = fileServer(path.join(DATA, "attrs.parquet"));
  const manifest = fileServer(path.join(DATA, "attrs.gpqm"));
  const fetch = routedFetch({ "attrs.parquet": parquet.impl, "attrs.gpqm": manifest.impl });
  const source = createCOGeoParquetSource("https://host/attrs.parquet", { core: { fetch: asCoreFetch(fetch) } });
  const columns = await source.getColumns();

  // The reference: the file's own footer (the manifest's trimmed footer must list the same).
  const bytes = gunzipSync(readFileSync(path.join(DATA, "attrs.gpqm")));
  const { footer: _footer, parquet_bytes: _bytes, ...header } = decodeManifest(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)).header;
  const fetcher = createLoadersFetcher({
    parquetUrl: "https://host/attrs.parquet",
    manifest: { ...decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), header },
    fetchImpl: fileServer(path.join(DATA, "attrs.parquet")).impl,
  });
  assert.equal((await fetcher.ready).source, "footer");
  const expected = await fetcher.schema();
  fetcher.dispose();
  assert.deepEqual(columns, expected);
  assert.ok(columns.length > 1, "attrs.parquet carries attribute columns");
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "close after open: later calls reject, telemetry still answers", async () => {
  const server = txServer();
  const source = createCOGeoParquetSource("https://host/tx.parquet", { core: { fetch: asCoreFetch(server.fetch) } });
  await source.getMetadata();
  await source.close();
  await assert.rejects(() => source.getMetadata(), /closed/);
  await assert.rejects(() => source.getSchema(), /closed/);
  const telemetry = source.getTelemetry();
  assert.equal(telemetry.source, "manifest");
  assert.equal(typeof telemetry.requests, "number");
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "close while open is in flight: that call and later ones reject", async () => {
  const server = txServer();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const gated: FetchLike = async (url, init) => {
    await gate;
    return server.fetch(url, init);
  };
  const errors: Error[] = [];
  const source = createCOGeoParquetSource("https://host/tx.parquet", {
    core: { fetch: asCoreFetch(gated), onError: (error) => { errors.push(error); } },
  });
  const pending = source.getMetadata();
  await source.close();
  release();
  await assert.rejects(() => pending);
  await assert.rejects(() => source.getSchema(), /closed/);
  assert.equal(errors.length, 0, "closing is not an open failure");
  assert.equal(typeof source.getTelemetry().requests, "number");
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "createDataSource picks our loader", async () => {
  const server = txServer();
  const source = await createDataSource("https://host/tx.parquet", [COGeoParquetSourceLoader], {
    core: { fetch: asCoreFetch(server.fetch) },
  });
  assert.ok(source instanceof COGeoParquetSource);
  assert.equal((await source.getMetadata({ formatSpecificMetadata: true })).formatSpecificMetadata?.["source"], "manifest");
  await source.close();
  assert.equal(COGeoParquetSourceLoader.testURL("x.parquet"), true);
  assert.equal(COGeoParquetSourceLoader.testURL("x.fgb"), false);
});

fixtureTest(["attrs.parquet", "attrs.gpqm"], ATTRS_FIXTURES, "getSchema types attribute fields exactly as read() yields them", async () => {
  const parquet = fileServer(path.join(DATA, "attrs.parquet"));
  const manifest = fileServer(path.join(DATA, "attrs.gpqm"));
  const fetch = routedFetch({ "attrs.parquet": parquet.impl, "attrs.gpqm": manifest.impl });
  const source = createCOGeoParquetSource("https://host/attrs.parquet", {
    core: { fetch: asCoreFetch(fetch) },
    cogeoparquet: { columns: ["class", "height"] },
  });
  const schema = await source.getSchema();
  assert.deepEqual(schema.fields.map((f) => f.name), ["lod_level", "geometry", "class", "height"]);
  let batch: RecordBatch | undefined;
  for await (const b of source.read({})) {
    if (b.numRows > 0) { batch = b; break; }
  }
  assert.ok(batch !== undefined);
  assert.deepEqual(convertArrowToSchema(batch.schema).fields, schema.fields);
  await source.close();
});

fixtureTest(["tx.parquet", "tx.gpqm"], VIEWER_FIXTURES, "close during read rejects the read and issues nothing more", async () => {
  const server = txServer();
  const source = createCOGeoParquetSource("https://host/tx.parquet", {
    core: { fetch: asCoreFetch(server.fetch) },
    cogeoparquet: { concurrency: 1 },
  });
  const iterator = source.read({ budget: 2_000_000 })[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).done, false);
  await source.close();
  const atClose = server.parquet.requests.length;
  await assert.rejects(() => iterator.next(), /closed/);
  await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
  assert.equal(server.parquet.requests.length, atClose, "no request starts after close()");
});

test("barrel imports under plain Node", async () => {
  const barrel = await import("../src/index.js");
  const names = Object.keys(barrel);
  for (const name of ["COGeoParquetSource", "createCOGeoParquetSource", "COGeoParquetSourceLoader", "DEFAULT_BUDGET"]) {
    assert.ok(names.includes(name), `${name} is exported from the barrel`);
  }
  assert.equal(barrel.COGeoParquetSourceLoader.testURL("x.parquet"), true);
  // Walk the barrel's STATIC import closure (relative `./x.js` imports only; dynamic
  // `import()` is excluded) and check no reader, deck.gl or geoarrow module is reachable.
  const distSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src");
  const forbidden = /(?:from|import)\s*["'](hyparquet[^"']*|@loaders\.gl\/tables[^"']*|@deck\.gl\/[^"']*|@geoarrow\/deck\.gl-geoarrow)["']/;
  const staticImport = /(?:from|import)\s*["'](\.\/[^"']+\.js)["']/g;
  const closure = new Set<string>();
  const queue = ["index.js"];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (closure.has(file)) continue;
    closure.add(file);
    // Comments mention module names (index.js documents why layers.js is excluded).
    const text = readFileSync(path.join(distSrc, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.ok(!forbidden.test(text), `${file} statically imports a reader, deck.gl or geoarrow`);
    for (const m of text.matchAll(staticImport)) queue.push(m[1]!.replace(/^\.\//, ""));
  }
  for (const banned of ["hyparquet.js", "plain.js", "loaders-reader.js", "layers.js"]) {
    assert.ok(!closure.has(banned), `${banned} is not in the barrel's static closure`);
  }
});
