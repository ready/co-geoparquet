/**
 * Accepting a PARQUET url: finding the manifest beside it, and what happens when there
 * isn't one.
 *
 * `COGeoParquetLayer` has always been given a manifest -- which is right for a co-geoparquet
 * artifact, and useless for the far more common thing a user has in hand: a plain
 * GeoParquet file. This exercises the whole seam that closes that gap, in the four pieces
 * it is made of:
 *
 *   1. **`companionManifestUrl`** -- the URL derivation. Pure string arithmetic, and the
 *      one place a typo would produce a probe of the wrong object (which, in `"plain"`
 *      mode, would silently download a whole file instead of reading its manifest).
 *   2. **`resolveManifestSource`** -- prop normalisation, now over three ways to name an
 *      artifact rather than two.
 *   3. **`planParquetSource`** -- the probe and the decision it drives, against a fake
 *      `fetch`: 206/200 mean the manifest is there, 403/404/a network failure mean it is
 *      not, and what happens then is the caller's `missingManifest` choice --
 *      `MissingManifestError` or the plain path.
 *   4. **The synthetic manifest and plan** a plain file is read through -- `plainManifest`
 *      and `plainPlan`, which tile the file contiguously and select every row group at
 *      level 0, so the row-group set arithmetic downstream (`planKeys`/`retainKeys`, one
 *      sublayer per row group) is the same code on both paths.
 *
 * The plain READ itself is not here: it does not go through hyparquet at all. A
 * manifest-less file is read on the standard GeoArrow route -- parquet-wasm straight to
 * Arrow record batches -- which is `src/plain.ts`, tested in `plain-mode.test.ts` (over a
 * real HTTP listener, because parquet-wasm owns its own fetches and there is no `fetchImpl`
 * seam to shim).
 *
 * `layers.ts` itself is not imported here, for the reason its own docstring gives
 * (`@geoarrow/deck.gl-geoarrow`'s compiled ESM does not load under plain Node), which is
 * why the probe/decision logic lives in `layer-support.ts` as a function the layer calls
 * rather than inline in `_open`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  MissingManifestError,
  companionManifestUrl,
  planParquetSource,
  plainModeNotice,
  plainManifest,
  plainPlan,
  resolveManifestSource,
} from "../src/layer-support.js";
import { createHyparquetFetcher, rowsToFeatureBatch } from "../src/hyparquet.js";
import { requireField } from "../src/manifest.js";
import type { Manifest } from "../src/manifest.js";
import type { FetchLike } from "../src/buffer.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const LINES = path.join(REPO_ROOT, "viewer/data/lines.parquet");

const STUB_MANIFEST: Manifest = { magic: "GPQM3", header: { fields: [] }, layers: [] };

// ---- 1. companionManifestUrl ----------------------------------------------------------

test("companionManifestUrl: the final .parquet becomes .gpqm, path and host untouched", () => {
  assert.equal(
    companionManifestUrl("https://host/co-geoparquet/la-segments.parquet"),
    "https://host/co-geoparquet/la-segments.gpqm");
});

test("companionManifestUrl: the extension match is case-insensitive", () => {
  assert.equal(companionManifestUrl("https://host/a/X.PARQUET"), "https://host/a/X.gpqm");
  assert.equal(companionManifestUrl("https://host/a/X.Parquet"), "https://host/a/X.gpqm");
});

test("companionManifestUrl: .parq and .pq are recognized too", () => {
  assert.equal(companionManifestUrl("https://host/a/x.parq"), "https://host/a/x.gpqm");
  assert.equal(companionManifestUrl("https://host/a/x.pq"), "https://host/a/x.gpqm");
});

test("companionManifestUrl: only the FINAL extension is replaced", () => {
  // A directory named `.parquet`, or a file whose stem contains the word, must not be
  // rewritten anywhere but at the end.
  assert.equal(
    companionManifestUrl("https://host/parquet/my.parquet.parquet"),
    "https://host/parquet/my.parquet.gpqm");
});

test("companionManifestUrl: a query string and fragment survive, and are not searched", () => {
  assert.equal(
    companionManifestUrl("https://host/a/x.parquet?token=abc.parquet#frag"),
    "https://host/a/x.gpqm?token=abc.parquet#frag");
});

test("companionManifestUrl: relative URLs stay relative (the viewer serves ./data/...)", () => {
  assert.equal(companionManifestUrl("./data/plain_demo.parquet"), "./data/plain_demo.gpqm");
  assert.equal(companionManifestUrl("data/x.pq"), "data/x.gpqm");
});

test("companionManifestUrl: no recognized extension appends .gpqm rather than guessing", () => {
  // The probe is what settles whether the companion exists, so appending is safe and keeps
  // an extensionless object (an S3 key without a suffix) loadable at all.
  assert.equal(companionManifestUrl("https://host/objects/abc123"), "https://host/objects/abc123.gpqm");
});

// ---- 2. resolveManifestSource, now over three props -----------------------------------

test("resolveManifestSource: a parquetUrl alone resolves to kind 'parquet'", () => {
  assert.deepEqual(
    resolveManifestSource({ parquetUrl: "https://host/x.parquet" }),
    { kind: "parquet", parquetUrl: "https://host/x.parquet" });
});

test("resolveManifestSource: none of the three supplied names all three", () => {
  assert.throws(() => resolveManifestSource({}), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /manifestUrl/);
    assert.match(err.message, /manifest/);
    assert.match(err.message, /parquetUrl/);
    assert.match(err.message, /neither was|none was/);
    return true;
  });
});

test("resolveManifestSource: manifestUrl and manifest together still throw", () => {
  assert.throws(
    () => resolveManifestSource({ manifestUrl: "x.gpqm", manifest: STUB_MANIFEST }),
    /both were|only one/);
});

test("resolveManifestSource: parquetUrl BESIDE a manifest source keeps its old meaning", () => {
  // `parquetUrl` predates this feature as the companion-Parquet OVERRIDE (see
  // `resolveParquetUrl`): with a manifest in hand it names where the Parquet lives, and the
  // manifest -- not a probe -- is the source. Only a parquetUrl ALONE means "go find the
  // manifest beside this file".
  assert.deepEqual(
    resolveManifestSource({ manifestUrl: "x.gpqm", parquetUrl: "https://mirror/x.parquet" }),
    { kind: "url", url: "x.gpqm" });
  assert.deepEqual(
    resolveManifestSource({ manifest: STUB_MANIFEST, parquetUrl: "https://mirror/x.parquet" }),
    { kind: "inline", manifest: STUB_MANIFEST });
});

// ---- 3. the probe, and the decision it drives -----------------------------------------

/** A `fetch` that answers every request for `url` with `status`, and records the requests
 *  it saw -- enough to assert the probe is a `Range: bytes=0-0` GET with a HEAD fallback. */
function fakeFetch(status: number | Error, headStatus?: number | Error) {
  const seen: { method: string; range: string | null }[] = [];
  const impl: FetchLike = (_url, init = {}) => {
    const method = init.method ?? "GET";
    seen.push({ method, range: init.headers?.["Range"] ?? null });
    const answer = method === "HEAD" ? (headStatus ?? 405) : status;
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve({
      status: answer,
      ok: answer >= 200 && answer < 300,
      headers: { get: () => null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    });
  };
  return { impl, seen };
}

test("planParquetSource: a 206 means the manifest is there -- probed with Range: bytes=0-0", async () => {
  const { impl, seen } = fakeFetch(206);
  const plan = await planParquetSource("https://host/a/x.parquet", { fetchImpl: impl });
  assert.deepEqual(plan, {
    kind: "manifest",
    parquetUrl: "https://host/a/x.parquet",
    manifestUrl: "https://host/a/x.gpqm",
    status: 206,
  });
  assert.deepEqual(seen, [{ method: "GET", range: "bytes=0-0" }]);
});

test("planParquetSource: a 200 (a server that ignores Range) also means present", async () => {
  const { impl } = fakeFetch(200);
  const plan = await planParquetSource("https://host/a/x.parquet", { fetchImpl: impl });
  assert.equal(plan.kind, "manifest");
});

test("planParquetSource: a 404 with missingManifest 'error' throws MissingManifestError", async () => {
  const { impl } = fakeFetch(404);
  await assert.rejects(
    () => planParquetSource("https://host/a/x.parquet", { fetchImpl: impl, missingManifest: "error" }),
    (err: unknown) => {
      assert.ok(err instanceof MissingManifestError);
      assert.equal(err.name, "MissingManifestError");
      assert.equal(err.parquetUrl, "https://host/a/x.parquet");
      assert.equal(err.manifestUrl, "https://host/a/x.gpqm");
      // The message must say what was probed and how to make one exist.
      assert.match(err.message, /https:\/\/host\/a\/x\.gpqm/);
      assert.match(err.message, /co-geoparquet build/);
      assert.match(err.message, /plain/);
      return true;
    });
});

test("planParquetSource: a 403 in 'error' mode is reported as ambiguous, not as a missing file", async () => {
  // On most hosts 403 is a permissions or CORS failure on a manifest that exists; only an
  // S3 bucket without public ListBucket answers 403 for a missing object. The error says so
  // and carries the status, so the caller can tell it from a plain 404.
  const { impl } = fakeFetch(403);
  await assert.rejects(
    () => planParquetSource("https://host/a/x.parquet", { fetchImpl: impl, missingManifest: "error" }),
    (err: unknown) => {
      assert.ok(err instanceof MissingManifestError);
      assert.equal(err.status, 403);
      assert.match(err.message, /403/);
      assert.match(err.message, /permissions or CORS/);
      return true;
    });
});

test("planParquetSource: a 403 with an explicit 'plain' opt-in is treated as absent", async () => {
  const { impl } = fakeFetch(403);
  const plan = await planParquetSource("https://host/a/x.parquet", { fetchImpl: impl, missingManifest: "plain" });
  assert.equal(plan.kind, "plain");
  assert.equal(plan.status, 403);
});

test("planParquetSource: with no missingManifest given, a missing manifest falls back to plain", async () => {
  // The default is "plain": handed a bare `.parquet`, the layer uses the manifest beside it
  // when there is one and reads the file normally when there is not. `"error"` is the
  // opt-in, for a caller who wants a missing manifest reported rather than worked around.
  const { impl } = fakeFetch(404);
  const plan = await planParquetSource("https://host/a/x.parquet", { fetchImpl: impl });
  assert.deepEqual(plan, {
    kind: "plain",
    parquetUrl: "https://host/a/x.parquet",
    manifestUrl: "https://host/a/x.gpqm",
    status: 404,
  });
});

test("planParquetSource: an explicit 'error' still refuses a missing manifest", async () => {
  const { impl } = fakeFetch(404);
  await assert.rejects(
    () => planParquetSource("https://host/a/x.parquet", { fetchImpl: impl, missingManifest: "error" }),
    (err: unknown) => {
      assert.ok(err instanceof MissingManifestError);
      assert.equal(err.status, 404);
      return true;
    });
});

test("planParquetSource: a 404 in 'plain' mode resolves to the plain path instead", async () => {
  const { impl } = fakeFetch(404);
  const plan = await planParquetSource("https://host/a/x.parquet", {
    fetchImpl: impl, missingManifest: "plain",
  });
  assert.deepEqual(plan, {
    kind: "plain",
    parquetUrl: "https://host/a/x.parquet",
    manifestUrl: "https://host/a/x.gpqm",
    status: 404,
  });
});

test("planParquetSource: a network error is 'absent' too, not a crash", async () => {
  // Neither request gets an answer -- a DNS failure, a CORS rejection, an offline tab.
  const { impl } = fakeFetch(new TypeError("Failed to fetch"), new TypeError("Failed to fetch"));
  const plan = await planParquetSource("https://host/a/x.parquet", {
    fetchImpl: impl, missingManifest: "plain",
  });
  assert.equal(plan.kind, "plain");
  assert.equal(plan.status, null);
});

test("planParquetSource: an unclear Range answer falls back to HEAD, mirroring probeObject", async () => {
  // 405 Method Not Allowed / a Range-hostile host: the GET says nothing about existence, so
  // HEAD decides. A 200 there means the manifest is present after all.
  const { impl, seen } = fakeFetch(405, 200);
  const plan = await planParquetSource("https://host/a/x.parquet", { fetchImpl: impl });
  assert.equal(plan.kind, "manifest");
  assert.deepEqual(seen.map((s) => s.method), ["GET", "HEAD"]);
});

// ---- the synthetic manifest + plan a plain file is read through ------------------------
//
// Plain mode has no manifest and no viewport planning, but it streams through exactly the
// same `streamViewPlan` the manifest path does -- so it needs the two things that function
// reads: a manifest layer carrying `row_start`/`row_count`, and a plan that picks every row
// group at level 0. Both are derived from the Parquet footer's own row-group row counts.

test("plainManifest: row_start/row_count tile the file contiguously, in row order", () => {
  const manifest = plainManifest([11, 35, 141]);
  const layer = manifest.layers[0]!;
  assert.equal(manifest.layers.length, 1);
  assert.equal(layer.rowGroupCount, 3);
  assert.deepEqual([...requireField(layer, "row_start", "number")], [0, 11, 46]);
  assert.deepEqual([...requireField(layer, "row_count", "number")], [11, 35, 141]);
  assert.equal(manifest.header.rows, 187);
  // GeoArrow-encoded by construction: plain mode refuses anything else before it gets here.
  assert.equal(manifest.header.encoding, "geoarrow");
});

test("plainPlan: level 0, every row group, no Hilbert ranges", () => {
  const plan = plainPlan(plainManifest([11, 35, 141]));
  assert.equal(plan.level, 0);
  assert.deepEqual(plan.picked, [{ level: 0, groups: [0, 1, 2] }]);
  assert.deepEqual(plan.ranges, []);
  assert.equal(plan.plannedRows, 187);
  assert.equal(plan.estimatedRows, 187);
});

test("plainPlan: a file with no row groups plans nothing (level -1), like planView", () => {
  const plan = plainPlan(plainManifest([]));
  assert.equal(plan.level, -1);
  assert.deepEqual(plan.picked, []);
});

// ---- rowsToFeatureBatch with a geometry column that is not called "geometry" -----------
//
// The manifest's `parquet_schema` names the geometry column, and co-geoparquet always calls it
// `geometry` -- but the name is read from the artifact rather than assumed, and this is
// the seam where a differently-named one would break.

test("rowsToFeatureBatch: the geometry column name is configurable", () => {
  const batch = rowsToFeatureBatch([[{ x: 1, y: 2 }, "res"]], 0, {
    columns: ["geom", "class"], geometryColumn: "geom",
  });
  assert.deepEqual([...batch.x], [1]);
  assert.deepEqual(Array.from(batch.attributes!.get("class")!), ["res"]);
});

// ---- stats().manifestUrl: which manifest a manifest-backed read actually used ---------

/** The same file-backed `fetch` shim `footer-free.test.ts` uses: real Range semantics over
 *  a local file, so the whole buffer/coalescing/decode stack runs unmodified. */
function fileServer(filePath: string) {
  const fd = openSync(filePath, "r");
  const size = statSync(filePath).size;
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
    if (!m) return respond(200, { "Content-Length": String(size) });
    const start = Number(m[1]);
    const end = Math.min(size - 1, Number(m[2]));
    const buf = Buffer.alloc(end - start + 1);
    readSync(fd, buf, 0, buf.length, start);
    return respond(206, {
      "Content-Range": `bytes ${start}-${end}/${size}`,
      ETag: '"plain-test"',
    }, buf);
  };
  return { impl, size };
}

test("plain mode: stats().manifestUrl records the manifest a manifest-backed read used", async () => {
  const { impl } = fileServer(LINES);
  const fetcher = createHyparquetFetcher({
    parquetUrl: "https://host/lines.parquet",
    manifestUrl: "https://host/lines.gpqm",
    fetchImpl: impl,
  });
  try {
    await fetcher.ready;
    assert.equal(fetcher.stats().manifestUrl, "https://host/lines.gpqm");
  } finally {
    fetcher.dispose();
  }
});

// ---- the notice plain mode prints ------------------------------------------------------

test("plainModeNotice: names the file and the path taken", () => {
  const notice = plainModeNotice("https://host/a/x.parquet");
  assert.match(notice, /https:\/\/host\/a\/x\.parquet/);
  assert.match(notice, /plain GeoParquet/);
});

test("plainModeNotice: carries no size, byte or row-group figures", () => {
  // Reading a manifest-less file normally is the DEFAULT path, not an incident, so the
  // notice says which route was taken and stops. It used to quote the file's size and row
  // group count, which made an ordinary load read like a warning about a 2 GB download.
  const notice = plainModeNotice("https://host/a/x.parquet");
  assert.doesNotMatch(notice, /\bMB\b|\bGB\b|\bbytes?\b|row groups?/i);
  // No bare numbers either -- the digits in the URL are the only ones allowed through.
  assert.doesNotMatch(notice.replace("https://host/a/x.parquet", ""), /[0-9]/);
});
