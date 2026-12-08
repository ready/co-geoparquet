/**
 * Where loaders.gl's ParquetSource decodes: `core.worker` / `parquet.workerUrl` reach it from
 * the source's (and the layer's `loadOptions`) options; nothing else does. And the fetch
 * wrapper that trims an over-long `206` (Vite's dev server answers `bytes=0-0` with the
 * whole file).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parquetSourceOptions, pickWorkerOptions, trimOverlongRanges } from "../src/net.js";

test("pickWorkerOptions keeps the worker options and drops the rest", () => {
  const fetch = (): void => {};
  assert.deepEqual(
    pickWorkerOptions({
      core: { worker: false, reuseWorkers: true, maxConcurrency: 2, fetch, onError: fetch },
      parquet: { workerUrl: "/assets/parquet-source-worker.js", footer: new ArrayBuffer(1) },
    }),
    {
      core: { worker: false, reuseWorkers: true, maxConcurrency: 2 },
      parquet: { workerUrl: "/assets/parquet-source-worker.js" },
    },
  );
  assert.deepEqual(pickWorkerOptions(undefined), {});
  assert.deepEqual(pickWorkerOptions({ core: { onError: fetch } }), {});
});

test("parquetSourceOptions puts fetch last and merges a supplied footer with workerUrl", () => {
  const fetch = (): void => {};
  const footer = new ArrayBuffer(1);
  assert.deepEqual(
    parquetSourceOptions(fetch, { core: { worker: false }, parquet: { workerUrl: "/w.js" } }, { footer }),
    { core: { worker: false, fetch }, parquet: { workerUrl: "/w.js", footer } },
  );
  assert.deepEqual(parquetSourceOptions(fetch, undefined), { core: { fetch } });
});

// ---- over-long range responses (Vite's dev server answers bytes=0-0 with the whole file) ----


const BODY = new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17]);
const respond = (status: number, headers: Record<string, string>, body: Uint8Array = BODY): typeof fetch =>
  (async () => new Response(body.slice(), { status, headers })) as unknown as typeof fetch;

test("trimOverlongRanges: a 206 longer than asked is cut to the requested bytes", async () => {
  const fetch = trimOverlongRanges(respond(206, { "content-range": "bytes 0-7/8", "content-length": "8", etag: '"v1"' }));
  const r = await fetch("https://host/f", { headers: { Range: "bytes=0-0" } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get("content-range"), "bytes 0-0/8");
  assert.equal(r.headers.get("content-length"), "1");
  assert.equal(r.headers.get("etag"), '"v1"');
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), new Uint8Array([10]));
});

test("trimOverlongRanges: correct 206s, 200s and non-range requests pass through", async () => {
  const exact = trimOverlongRanges(respond(206, { "content-range": "bytes 2-3/8" }, BODY.slice(2, 4)));
  const r1 = await exact("https://host/f", { headers: new Headers({ range: "bytes=2-3" }) });
  assert.equal(r1.headers.get("content-range"), "bytes 2-3/8");
  assert.equal((await r1.arrayBuffer()).byteLength, 2);
  const whole = trimOverlongRanges(respond(200, { "content-length": "8" }));
  const r2 = await whole("https://host/f", { headers: { Range: "bytes=0-0" } });
  assert.equal(r2.status, 200, "a server that ignores Range still fails downstream");
  const plain = trimOverlongRanges(respond(206, { "content-range": "bytes 0-7/8" }));
  const r3 = await plain("https://host/f");
  assert.equal((await r3.arrayBuffer()).byteLength, 8);
});
