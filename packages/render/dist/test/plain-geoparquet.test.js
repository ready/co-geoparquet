/**
 * Accepting a PARQUET url: finding the manifest beside it, and what happens when there
 * isn't one.
 *
 * `COGeoParquetLayer` has always been given a manifest -- which is right for a cogp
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
 *   4. **The plain read itself**, over a real GeoParquet file (`viewer/data/lines.parquet`,
 *      served by a file-backed `fetch` shim exactly as `footer-free.test.ts` does): every
 *      row group, all rows, at level 0, with `stats().source === "plain"`. The assertion
 *      that matters is the ROW COUNT -- the manifest path reads a Hilbert-planned,
 *      LOD-filtered subset, and plain mode must read the file WHOLE or it is quietly
 *      showing a fraction of the data.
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
import { MissingManifestError, UnsupportedGeoParquetError, companionManifestUrl, planParquetSource, plainManifest, plainPlan, resolveManifestSource, } from "../src/layer-support.js";
import { createHyparquetFetcher, plainGeometry, rowsToFeatureBatch } from "../src/hyparquet.js";
import { requireField } from "../src/manifest.js";
import { streamViewPlan } from "../src/view-plan.js";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const LINES = path.join(REPO_ROOT, "viewer/data/lines.parquet");
const STUB_MANIFEST = { magic: "GPQM3", header: { fields: [] }, layers: [] };
// ---- 1. companionManifestUrl ----------------------------------------------------------
test("companionManifestUrl: the final .parquet becomes .gpqm, path and host untouched", () => {
    assert.equal(companionManifestUrl("https://host/cogp/la-segments.parquet"), "https://host/cogp/la-segments.gpqm");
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
    assert.equal(companionManifestUrl("https://host/parquet/my.parquet.parquet"), "https://host/parquet/my.parquet.gpqm");
});
test("companionManifestUrl: a query string and fragment survive, and are not searched", () => {
    assert.equal(companionManifestUrl("https://host/a/x.parquet?token=abc.parquet#frag"), "https://host/a/x.gpqm?token=abc.parquet#frag");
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
    assert.deepEqual(resolveManifestSource({ parquetUrl: "https://host/x.parquet" }), { kind: "parquet", parquetUrl: "https://host/x.parquet" });
});
test("resolveManifestSource: none of the three supplied names all three", () => {
    assert.throws(() => resolveManifestSource({}), (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /manifestUrl/);
        assert.match(err.message, /manifest/);
        assert.match(err.message, /parquetUrl/);
        assert.match(err.message, /neither was|none was/);
        return true;
    });
});
test("resolveManifestSource: manifestUrl and manifest together still throw", () => {
    assert.throws(() => resolveManifestSource({ manifestUrl: "x.gpqm", manifest: STUB_MANIFEST }), /both were|only one/);
});
test("resolveManifestSource: parquetUrl BESIDE a manifest source keeps its old meaning", () => {
    // `parquetUrl` predates this feature as the companion-Parquet OVERRIDE (see
    // `resolveParquetUrl`): with a manifest in hand it names where the Parquet lives, and the
    // manifest -- not a probe -- is the source. Only a parquetUrl ALONE means "go find the
    // manifest beside this file".
    assert.deepEqual(resolveManifestSource({ manifestUrl: "x.gpqm", parquetUrl: "https://mirror/x.parquet" }), { kind: "url", url: "x.gpqm" });
    assert.deepEqual(resolveManifestSource({ manifest: STUB_MANIFEST, parquetUrl: "https://mirror/x.parquet" }), { kind: "inline", manifest: STUB_MANIFEST });
});
// ---- 3. the probe, and the decision it drives -----------------------------------------
/** A `fetch` that answers every request for `url` with `status`, and records the requests
 *  it saw -- enough to assert the probe is a `Range: bytes=0-0` GET with a HEAD fallback. */
function fakeFetch(status, headStatus) {
    const seen = [];
    const impl = (_url, init = {}) => {
        const method = init.method ?? "GET";
        seen.push({ method, range: init.headers?.["Range"] ?? null });
        const answer = method === "HEAD" ? (headStatus ?? 405) : status;
        if (answer instanceof Error)
            return Promise.reject(answer);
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
test("planParquetSource: a 404 in the default 'error' mode throws MissingManifestError", async () => {
    const { impl } = fakeFetch(404);
    await assert.rejects(() => planParquetSource("https://host/a/x.parquet", { fetchImpl: impl }), (err) => {
        assert.ok(err instanceof MissingManifestError);
        assert.equal(err.name, "MissingManifestError");
        assert.equal(err.parquetUrl, "https://host/a/x.parquet");
        assert.equal(err.manifestUrl, "https://host/a/x.gpqm");
        // The message must say what was probed and how to make one exist.
        assert.match(err.message, /https:\/\/host\/a\/x\.gpqm/);
        assert.match(err.message, /cogp build/);
        assert.match(err.message, /plain/);
        return true;
    });
});
test("planParquetSource: a 403 is treated the same as a 404 (absent, not a failure)", async () => {
    const { impl } = fakeFetch(403);
    await assert.rejects(() => planParquetSource("https://host/a/x.parquet", { fetchImpl: impl }), MissingManifestError);
    const { impl: impl2 } = fakeFetch(403);
    assert.equal((await planParquetSource("https://host/a/x.parquet", { fetchImpl: impl2, missingManifest: "plain" })).kind, "plain");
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
// ---- UnsupportedGeoParquetError: what plain mode refuses to guess at -------------------
test("plainGeometry: GeoArrow linestring metadata gives the column and its depth", () => {
    const metadata = {
        key_value_metadata: [{
                key: "geo",
                value: JSON.stringify({
                    primary_column: "geometry",
                    columns: { geometry: { encoding: "linestring" } },
                }),
            }],
    };
    assert.deepEqual(plainGeometry(metadata, "https://host/x.parquet"), { column: "geometry", depth: 1 });
});
test("plainGeometry: a non-default primary_column is honoured", () => {
    const metadata = {
        key_value_metadata: [{
                key: "geo",
                value: JSON.stringify({ primary_column: "geom", columns: { geom: { encoding: "multipolygon" } } }),
            }],
    };
    assert.deepEqual(plainGeometry(metadata, "https://host/x.parquet"), { column: "geom", depth: 3 });
});
test("plainGeometry: no `geo` metadata at all throws UnsupportedGeoParquetError", () => {
    assert.throws(() => plainGeometry({ key_value_metadata: [] }, "https://host/x.parquet"), (err) => {
        assert.ok(err instanceof UnsupportedGeoParquetError);
        assert.equal(err.name, "UnsupportedGeoParquetError");
        assert.equal(err.parquetUrl, "https://host/x.parquet");
        assert.equal(err.encoding, null);
        assert.match(err.message, /geo/);
        assert.match(err.message, /GeoArrow/);
        return true;
    });
});
test("plainGeometry: WKB geometry throws, with its own message and the rebuild flag", () => {
    const metadata = {
        key_value_metadata: [{
                key: "geo",
                value: JSON.stringify({ primary_column: "geometry", columns: { geometry: { encoding: "wkb" } } }),
            }],
    };
    assert.throws(() => plainGeometry(metadata, "https://host/x.parquet"), (err) => {
        assert.ok(err instanceof UnsupportedGeoParquetError);
        assert.equal(err.encoding, "wkb");
        assert.match(err.message, /"wkb"/);
        assert.match(err.message, /--encoding geoarrow/);
        return true;
    });
});
// ---- the synthetic manifest + plan a plain file is read through ------------------------
//
// Plain mode has no manifest and no viewport planning, but it streams through exactly the
// same `streamViewPlan` the manifest path does -- so it needs the two things that function
// reads: a manifest layer carrying `row_start`/`row_count`, and a plan that picks every row
// group at level 0. Both are derived from the Parquet footer's own row-group row counts.
test("plainManifest: row_start/row_count tile the file contiguously, in row order", () => {
    const manifest = plainManifest([11, 35, 141]);
    const layer = manifest.layers[0];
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
test("rowsToFeatureBatch: the geometry column name is configurable (plain GeoParquet)", () => {
    const batch = rowsToFeatureBatch([[{ x: 1, y: 2 }, "res"]], 0, {
        columns: ["geom", "class"], geometryColumn: "geom",
    });
    assert.deepEqual([...batch.x], [1]);
    assert.deepEqual(Array.from(batch.attributes.get("class")), ["res"]);
});
// ---- 4. the plain read, over a real GeoParquet file ------------------------------------
/** The same file-backed `fetch` shim `footer-free.test.ts` uses: real Range semantics over
 *  a local file, so the whole buffer/coalescing/decode stack runs unmodified. */
function fileServer(filePath) {
    const fd = openSync(filePath, "r");
    const size = statSync(filePath).size;
    const impl = (_url, init = {}) => {
        const headers = init.headers ?? {};
        const respond = (status, hdrs, body) => Promise.resolve({
            status, ok: status >= 200 && status < 300,
            headers: {
                get: (name) => Object.entries(hdrs).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] ?? null,
            },
            arrayBuffer: () => Promise.resolve(body ? new Uint8Array(body).slice().buffer : new ArrayBuffer(0)),
        });
        if (init.method === "HEAD")
            return respond(200, { "Content-Length": String(size) });
        const m = /^bytes=(\d+)-(\d+)$/.exec(headers["Range"] ?? "");
        if (!m)
            return respond(200, { "Content-Length": String(size) });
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
test("plain mode: a real GeoParquet reads WHOLE -- every row group, every row, level 0", async () => {
    const { impl, size } = fileServer(LINES);
    const fetcher = createHyparquetFetcher({
        parquetUrl: "https://host/lines.parquet", plain: true, fetchImpl: impl,
    });
    try {
        const ready = await fetcher.ready;
        // lines.parquet is a GeoArrow LineString artifact: 10 row groups, 3,000 rows.
        assert.equal(ready.source, "plain");
        assert.equal(ready.depth, 1);
        assert.equal(ready.byteLength, size);
        assert.equal(ready.rowGroupRows.length, 10);
        assert.equal(ready.rowGroupRows.reduce((a, b) => a + b, 0), 3000);
        assert.ok(ready.bbox, "a plain file's `geo` bbox still frames it");
        const manifest = plainManifest(ready.rowGroupRows);
        const plan = plainPlan(manifest);
        const seen = [];
        let rows = 0;
        for await (const item of streamViewPlan(manifest, plan, undefined, fetcher.fetchRowGroup)) {
            assert.equal(item.level, 0);
            seen.push(item.group);
            rows += item.rows;
        }
        // Every row group, and -- the point of "plain" -- every ROW. `lines.parquet` carries a
        // `lod_level` column whose levels are NOT all 0; reading it here would filter most of
        // the file away, so plain mode deliberately does not read it.
        assert.deepEqual(seen.sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        assert.equal(rows, 3000);
        const stats = fetcher.stats();
        assert.equal(stats.source, "plain");
        // Offsets came from the footer -- the one path where that read is required.
        assert.ok(stats.footerBytes > 0, "plain mode must read the footer");
        assert.equal(stats.coalescedSpans, 10, "one coalesced span per row group");
        assert.equal(stats.manifestUrl, null, "there is no manifest to record");
    }
    finally {
        fetcher.dispose();
    }
});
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
    }
    finally {
        fetcher.dispose();
    }
});
//# sourceMappingURL=plain-geoparquet.test.js.map