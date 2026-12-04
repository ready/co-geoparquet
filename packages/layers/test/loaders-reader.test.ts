/**
 * `cogeoparquet.reader: "loaders.gl"` (`src/loaders-reader.ts`): the manifest path with row
 * groups read through loaders.gl's `ParquetSource` instead of hyparquet.
 *
 * The bar is PARITY: for the same plan, the loaders.gl reader yields the same row groups, row
 * counts, vertex counts and coordinate values (and `vertex_err`, attributes, thinning) as the
 * hyparquet reader. Both readers run over the same real `node:http` range server, because
 * `ParquetSource` issues its own requests.
 *
 * Fixtures are the gitignored `viewer/data` artifacts; a test whose fixture is missing is
 * skipped with the command that rebuilds it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { createDataSource } from "@loaders.gl/core";
import { ParquetLoader } from "@loaders.gl/tables/parquet";
import type { ParquetSource } from "@loaders.gl/tables/parquet";

import { createCOGeoParquetSource } from "../src/source.js";
import type { COGeoParquetSource, COGeoParquetSourceOptions, ManifestReader } from "../src/source.js";
import { decodeManifest, requireField } from "../src/manifest.js";
import { arrowAttributeSample } from "../src/loaders-reader.js";
import { isPlanAborted } from "../src/view-plan.js";
import type { DrawableRowGroup } from "../src/view-plan.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import { Float64, Int32, Int64, TimestampMillisecond, Utf8 } from "apache-arrow";
import type { Data } from "apache-arrow";
import { httpFileServer } from "./support/file-fetch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");
const VIEWER_FIXTURES = ".venv/bin/python packages/layers/test/support/gen_viewer_fixtures.py";

function fixtureTest(files: readonly string[], name: string, fn: () => Promise<void>): void {
  const missing = files.filter((f) => !existsSync(path.join(DATA, f)));
  if (missing.length === 0) test(name, fn);
  else test(name, { skip: `needs viewer/data/{${missing.join(",")}}, which are gitignored -- build with \`${VIEWER_FIXTURES}\` (or the gen_*.py beside it)` }, fn);
}

function open(origin: string, name: string, reader: ManifestReader | undefined, extra: NonNullable<COGeoParquetSourceOptions["cogeoparquet"]> = {}, core: COGeoParquetSourceOptions["core"] = {}): COGeoParquetSource {
  return createCOGeoParquetSource(`${origin}/${name}.parquet`, {
    core: { onError: () => {}, ...core },
    cogeoparquet: { ...(reader === undefined ? {} : { reader }), ...extra },
  });
}

async function collect(iterable: AsyncIterable<DrawableRowGroup>): Promise<Map<string, DrawableRowGroup>> {
  const out = new Map<string, DrawableRowGroup>();
  for await (const item of iterable) out.set(`${item.level}:${item.group}`, item);
  return out;
}

function assertSamePart(a: FeatureBatch, b: FeatureBatch, where: string): void {
  assert.deepEqual(b.lodLevel, a.lodLevel, `${where}: lodLevel`);
  assert.deepEqual(b.x, a.x, `${where}: x`);
  assert.deepEqual(b.y, a.y, `${where}: y`);
  assert.deepEqual(b.offsets, a.offsets, `${where}: offsets`);
  assert.deepEqual(b.vertexErr, a.vertexErr, `${where}: vertexErr`);
  assert.deepEqual(
    b.attributes === undefined ? undefined : new Map([...b.attributes].map(([k, v]) => [k, Array.from(v)])),
    a.attributes === undefined ? undefined : new Map([...a.attributes].map(([k, v]) => [k, Array.from(v)])),
    `${where}: attributes`);
}

/** The drawn geometry column's buffers: each list level's offsets, then x and y. */
function drawn(item: DrawableRowGroup): unknown[] {
  let data: Data = item.batch.getChild("geometry")!.data[0]!;
  const out: unknown[] = [];
  while (data.children.length === 1) {
    out.push(Array.from(data.valueOffsets));
    data = data.children[0]!;
  }
  out.push(Array.from(data.children[0]!.values as Float64Array), Array.from(data.children[1]!.values as Float64Array));
  return out;
}

/** Wait until neither source has a read in flight, so a server is never closed under one. */
async function quiesce(...sources: COGeoParquetSource[]): Promise<void> {
  for (let i = 0; i < 400 && sources.some((s) => s.getTelemetry().inflight > 0); i++) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 25); });
  }
}

/** A box covering the middle `fraction` of `source`'s own bbox. */
async function innerBox(source: COGeoParquetSource, fraction: number): Promise<[[number, number], [number, number]]> {
  const [[w, s], [e, n]] = (await source.getMetadata()).layers[0]!.boundingBox!;
  const cx = (w + e) / 2;
  const cy = (s + n) / 2;
  const hx = ((e - w) * fraction) / 2;
  const hy = ((n - s) * fraction) / 2;
  return [[cx - hx, cy - hy], [cx + hx, cy + hy]];
}

// ---- parity ----------------------------------------------------------------------------

const PARITY: readonly { name: string; columns?: readonly string[]; box?: number; budget?: number }[] = [
  { name: "lines" },
  { name: "lines_verr" },
  { name: "polygons" },
  { name: "polygons_noverr" },
  { name: "polygons_verr" },
  { name: "polygons_verr_lod" },
  { name: "attrs", columns: ["class", "height"] },
  // 47 MB: a small box at a modest budget keeps it to a handful of row groups.
  { name: "tx", box: 0.05, budget: 20_000 },
];

for (const { name, columns, box, budget } of PARITY) {
  for (const simplify of [true, false]) {
    fixtureTest([`${name}.parquet`, `${name}.gpqm`],
      `${name}${columns ? ` [${columns.join(",")}]` : ""}, simplify ${simplify ? "on" : "off"}: loaders.gl reads what hyparquet reads`,
      async () => {
        const server = await httpFileServer(DATA);
        const extra = columns === undefined ? {} : { columns };
        const hyp = open(server.origin, name, "hyparquet", extra);
        const ldr = open(server.origin, name, "loaders.gl", extra);
        try {
          const options = {
            ...(box === undefined ? {} : { boundingBox: await innerBox(hyp, box) }),
            ...(budget === undefined ? {} : { budget }),
            // A low zoom gives a large threshold, so thinning really drops vertices.
            ...(simplify ? { zoom: 3, simplify: 1 } : { simplify: false as const }),
          };
          const explained = await hyp.explain(options);
          assert.deepEqual((await ldr.explain(options)).viewPlan, explained.viewPlan, "the same plan");
          assert.ok(explained.viewPlan.picked.some((p) => p.groups.length > 0), "the plan reads something");
          const a = await collect(hyp.readRowGroups(explained.viewPlan, { simplify: explained.simplify }));
          const b = await collect(ldr.readRowGroups(explained.viewPlan, { simplify: explained.simplify }));
          assert.deepEqual([...b.keys()].sort(), [...a.keys()].sort(), "the same row groups");
          for (const [key, item] of a) {
            const other = b.get(key)!;
            assert.equal(other.rows, item.rows, `${key}: rows`);
            assert.equal(other.verticesDecoded, item.verticesDecoded, `${key}: verticesDecoded`);
            assert.equal(other.verticesDrawn, item.verticesDrawn, `${key}: verticesDrawn`);
            assertSamePart(item.part!, other.part!, key);
            assert.deepEqual(
              other.batch.schema.fields.map((f) => `${f.name}:${String(f.type)}`),
              item.batch.schema.fields.map((f) => `${f.name}:${String(f.type)}`), `${key}: batch schema`);
            // The geometry the layer draws, value for value.
            assert.deepEqual(drawn(other), drawn(item), `${key}: drawn geometry`);
          }
          assert.deepEqual(
            (await ldr.getSchema()).fields.map((f) => `${f.name}:${f.type}`),
            (await hyp.getSchema()).fields.map((f) => `${f.name}:${f.type}`), "the announced schema");
          const telemetry = ldr.getTelemetry();
          assert.equal(telemetry.source, "footer", "ParquetSource locates row groups from a footer");
          assert.ok(telemetry.footerBytes > 0, "and opening read it, so footerBytes says so");
          assert.equal(telemetry.inflight, 0);
          assert.equal(telemetry.failed, 0);
        } finally {
          await quiesce(hyp, ldr);
          await hyp.close();
          await ldr.close();
          await server.close();
        }
      });
  }
}

fixtureTest(["lines_verr.parquet", "lines_verr.gpqm"], "simplify really thins on the parity fixtures (lines_verr)", async () => {
  const server = await httpFileServer(DATA);
  const source = open(server.origin, "lines_verr", "loaders.gl");
  try {
    const explained = await source.explain({ zoom: 3, simplify: 1 });
    assert.ok((explained.simplify.qMin ?? 0) > 0, "a positive threshold");
    const items = await collect(source.readRowGroups(explained.viewPlan, { simplify: explained.simplify }));
    const decoded = [...items.values()].reduce((n, i) => n + i.verticesDecoded, 0);
    const drawn = [...items.values()].reduce((n, i) => n + i.verticesDrawn, 0);
    assert.ok(drawn < decoded, `thinning dropped vertices: ${drawn} < ${decoded}`);
    // Re-thinning from `part` needs no request.
    const before = source.getTelemetry().requests;
    const item = [...items.values()][0]!;
    const rebuilt = source.rebuild(item, { ...explained.simplify, qMin: 0 });
    assert.equal(rebuilt.verticesDrawn, item.verticesDecoded);
    assert.equal(source.getTelemetry().requests, before);
  } finally {
    await quiesce(source);
    await source.close();
    await server.close();
  }
});

// ---- row-group addressing ----------------------------------------------------------------

fixtureTest(["polygons_verr_lod.parquet", "polygons_verr_lod.gpqm"], "manifest row_start is ParquetSource's rowOffset at the level-by-level global index", async () => {
  const server = await httpFileServer(DATA);
  const bytes = gunzipSync(readFileSync(path.join(DATA, "polygons_verr_lod.gpqm")));
  const manifest = decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const source = await createDataSource(`${server.origin}/polygons_verr_lod.parquet`, [ParquetLoader], {}) as unknown as ParquetSource;
  try {
    const metadata = await source.getMetadata();
    assert.ok(manifest.layers.length > 1, "a multi-level ladder");
    let global = 0;
    for (const layer of manifest.layers) {
      const rowStart = requireField(layer, "row_start", "number");
      const rowCount = requireField(layer, "row_count", "number");
      for (let group = 0; group < layer.rowGroupCount; group++, global++) {
        const fileGroup = metadata.rowGroups[global]!;
        assert.equal(fileGroup.rowOffset, rowStart[group], `row group ${global}: rowOffset`);
        assert.equal(fileGroup.rowCount, rowCount[group], `row group ${global}: rowCount`);
      }
    }
    assert.equal(global, metadata.rowGroups.length, "every row group of the file is in the manifest");
  } finally {
    await source.close();
    await server.close();
  }
});

// ---- defaults and options ------------------------------------------------------------------

fixtureTest(["lines.parquet", "lines.gpqm"], "the reader defaults to hyparquet (footer-free); loaders.gl reports its footer read", async () => {
  const server = await httpFileServer(DATA);
  const byDefault = open(server.origin, "lines", undefined);
  const ldr = open(server.origin, "lines", "loaders.gl");
  try {
    await byDefault.getMetadata();
    await ldr.getMetadata();
    assert.equal(byDefault.getTelemetry().source, "manifest");
    assert.equal(byDefault.getTelemetry().footerBytes, 0);
    const telemetry = ldr.getTelemetry();
    assert.equal(telemetry.source, "footer");
    assert.ok(telemetry.footerBytes > 0);
    assert.equal(telemetry.etagEnforcement, "unpinned");
    const metadata = await ldr.getMetadata({ formatSpecificMetadata: true });
    assert.equal(metadata.formatSpecificMetadata?.["source"], "footer");
    assert.match(String(metadata.formatSpecificMetadata?.["footerReason"]), /ParquetSource/);
    assert.ok(metadata.formatSpecificMetadata?.["manifest"] !== undefined, "the manifest still rides along");
  } finally {
    await byDefault.close();
    await ldr.close();
    await server.close();
  }
});

test("an unknown reader is refused when the source opens", async () => {
  const source = createCOGeoParquetSource("https://host/x.parquet", {
    core: { onError: () => {}, fetch: (() => Promise.reject(new Error("no request expected"))) as unknown as typeof fetch },
    cogeoparquet: { reader: "parquet-wasm" as ManifestReader },
  });
  await assert.rejects(() => source.getMetadata(), /unknown reader "parquet-wasm"/);
});

fixtureTest(["attrs.parquet", "attrs.gpqm"], "columns narrow on the loaders.gl reader; an unknown attribute fails the read", async () => {
  const server = await httpFileServer(DATA);
  const narrowed = open(server.origin, "attrs", "loaders.gl", { columns: ["height"] });
  const unknown = open(server.origin, "attrs", "loaders.gl", { columns: ["nope"] });
  try {
    const batches = [];
    for await (const batch of narrowed.read({ simplify: false })) batches.push(batch);
    assert.ok(batches.length > 0);
    for (const batch of batches) {
      assert.deepEqual(batch.schema.fields.map((f) => f.name), ["lod_level", "geometry", "height"]);
    }
    const iterator = unknown.read({ simplify: false })[Symbol.asyncIterator]();
    await assert.rejects(() => iterator.next(), /"nope" not in/);
  } finally {
    await quiesce(narrowed, unknown);
    await narrowed.close();
    await unknown.close();
    await server.close();
  }
});

/** The Parquet footer of `file`: the thrift `FileMetaData` before the trailing length + magic. */
function footerOf(file: string): Uint8Array {
  const size = statSync(file).size;
  const fd = openSync(file, "r");
  try {
    const tail = Buffer.alloc(8);
    readSync(fd, tail, 0, 8, size - 8);
    const length = tail.readUInt32LE(0);
    const footer = Buffer.alloc(length);
    readSync(fd, footer, 0, length, size - 8 - length);
    return new Uint8Array(footer);
  } finally {
    closeSync(fd);
  }
}

fixtureTest(["polygons_verr.parquet", "polygons_verr.gpqm"], "footer: bytes and a URL are accepted; a URL is fetched once through the source's fetch", async () => {
  const server = await httpFileServer(DATA);
  const footer = footerOf(path.join(DATA, "polygons_verr.parquet"));
  const footerUrls: string[] = [];
  const routed = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/footer.bin")) {
      footerUrls.push(url);
      return Promise.resolve(new Response(footer.slice().buffer, { status: 200, headers: { "Content-Length": String(footer.byteLength) } }));
    }
    return fetch(input, init);
  }) as typeof fetch;
  const reference = open(server.origin, "polygons_verr", "hyparquet");
  const fromBytes = open(server.origin, "polygons_verr", "loaders.gl", { footer });
  const fromBuffer = open(server.origin, "polygons_verr", "loaders.gl", { footer: footer.slice().buffer });
  const fromUrl = open(server.origin, "polygons_verr", "loaders.gl", { footer: "https://elsewhere/footer.bin" }, { fetch: routed });
  try {
    const explained = await reference.explain({ simplify: false });
    const expected = await collect(reference.readRowGroups(explained.viewPlan, { simplify: explained.simplify }));
    for (const source of [fromBytes, fromBuffer, fromUrl]) {
      const got = await collect(source.readRowGroups(explained.viewPlan, { simplify: explained.simplify }));
      assert.deepEqual([...got.keys()].sort(), [...expected.keys()].sort());
      for (const [key, item] of expected) assertSamePart(item.part!, got.get(key)!.part!, key);
    }
    assert.equal(footerUrls.length, 1, "the footer URL is fetched once");
    // The fetched footer counts towards footerBytes, on top of whatever opening read.
    assert.ok(fromUrl.getTelemetry().footerBytes >= footer.byteLength);
    const reason = (await fromBytes.getMetadata({ formatSpecificMetadata: true })).formatSpecificMetadata?.["footerReason"];
    assert.match(String(reason), /caller-supplied footer/);
  } finally {
    await quiesce(reference, fromBytes, fromBuffer, fromUrl);
    for (const source of [reference, fromBytes, fromBuffer, fromUrl]) await source.close();
    await server.close();
  }
});

fixtureTest(["polygons_verr.parquet", "polygons_verr.gpqm"], "footer + fileByteLength + etag: opening sends no request for the Parquet object; a changed ETag is a stale footer", async () => {
  const server = await httpFileServer(DATA);
  const file = path.join(DATA, "polygons_verr.parquet");
  const footer = footerOf(file);
  const fileByteLength = statSync(file).size;
  const parquetRequests: string[] = [];
  const watched = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith(".parquet")) parquetRequests.push(new Headers(init?.headers).get("Range") ?? "(whole)");
    return fetch(input, init);
  }) as typeof fetch;
  const reference = open(server.origin, "polygons_verr", "hyparquet");
  const supplied = open(server.origin, "polygons_verr", "loaders.gl",
    { footer, fileByteLength, etag: '"plain-test"' }, { fetch: watched });
  const stale = open(server.origin, "polygons_verr", "loaders.gl",
    { footer, fileByteLength, etag: '"replaced"' });
  try {
    await supplied.getMetadata();
    assert.deepEqual(parquetRequests, [], "opening read neither the header, the footer nor a probe");
    assert.equal(supplied.getTelemetry().footerBytes, 0);

    const explained = await reference.explain({ simplify: false });
    const expected = await collect(reference.readRowGroups(explained.viewPlan, { simplify: explained.simplify }));
    const got = await collect(supplied.readRowGroups(explained.viewPlan, { simplify: explained.simplify }));
    assert.deepEqual([...got.keys()].sort(), [...expected.keys()].sort());
    for (const [key, item] of expected) assertSamePart(item.part!, got.get(key)!.part!, key);
    assert.ok(parquetRequests.length > 0, "the reads themselves went to the object");

    await assert.rejects(
      () => collect(stale.readRowGroups(explained.viewPlan, { simplify: explained.simplify })),
      /stale footer/);
  } finally {
    await quiesce(reference, supplied, stale);
    for (const source of [reference, supplied, stale]) await source.close();
    await server.close();
  }
});

// ---- cancellation ----------------------------------------------------------------------------

fixtureTest(["tx.parquet", "tx.gpqm"], "abort mid-read: iteration ends as a plan abort and queued reads are never issued", async () => {
  const server = await httpFileServer(DATA);
  const source = open(server.origin, "tx", "loaders.gl", { concurrency: 1 });
  try {
    const explained = await source.explain({ simplify: false, budget: 400_000 });
    const planned = explained.viewPlan.picked.reduce((n, p) => n + p.groups.length, 0);
    assert.ok(planned > 3, `a plan of several row groups (${planned})`);
    const controller = new AbortController();
    let seen = 0;
    let error: unknown;
    try {
      for await (const _ of source.readRowGroups(explained.viewPlan, { signal: controller.signal })) {
        seen += 1;
        controller.abort();
      }
    } catch (e) {
      error = e;
    }
    assert.equal(seen, 1);
    assert.ok(isPlanAborted(error), `rejects as an abort: ${String(error)}`);
    await quiesce(source);
    const telemetry = source.getTelemetry();
    assert.equal(telemetry.inflight, 0);
    assert.equal(telemetry.failed, 0);
    assert.ok(telemetry.completed < planned, `not every row group was read (${telemetry.completed}/${planned})`);
  } finally {
    await quiesce(source);
    await source.close();
    await server.close();
  }
});

fixtureTest(["tx.parquet", "tx.gpqm"], "close mid-read: iteration ends with the closed error and no request starts after", async () => {
  const server = await httpFileServer(DATA);
  const source = open(server.origin, "tx", "loaders.gl", { concurrency: 1 });
  try {
    const explained = await source.explain({ simplify: false, budget: 400_000 });
    let error: unknown;
    try {
      for await (const _ of source.readRowGroups(explained.viewPlan)) {
        await source.close();
      }
    } catch (e) {
      error = e;
    }
    assert.match(String(error), /source is closed/);
    await quiesce(source);
    const atClose = server.seen.length;
    await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
    assert.equal(server.seen.length, atClose, "no request starts after close()");
    await assert.rejects(() => source.getMetadata(), /source is closed/);
  } finally {
    await quiesce(source);
    await server.close();
  }
});

// ---- attribute typing ------------------------------------------------------------------------

test("arrowAttributeSample: the value kinds hyparquet decodes to", () => {
  assert.equal(arrowAttributeSample(new Int32()), 0);
  assert.equal(arrowAttributeSample(new Int64()), 0n);
  assert.equal(arrowAttributeSample(new Float64()), 0);
  assert.equal(arrowAttributeSample(new Utf8()), "");
  assert.ok(arrowAttributeSample(new TimestampMillisecond()) instanceof Date);
});
