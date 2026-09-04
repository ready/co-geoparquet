/**
 * `hyparquet.ts`: the default `RowGroupFetcher`, and the only module in this package that
 * knows what Parquet is.
 *
 * Three groups of tests, for three kinds of risk:
 *
 *   1. **Pure decode/metadata logic**, exercised directly: `rowsToFeatureBatch`'s
 *      depth-generic walk over hyparquet's nested JS values (all four depths -- an earlier
 *      attempt at this project's geometry handling special-cased 1-2 and broke on real
 *      depth-3 building footprints), and the `geo`-metadata readers behind `ready.depth`
 *      and `ready.bbox`.
 *   2. **The byte-bounded decode cache**, whose absence crashed the tab on a continental
 *      pan: it must evict by BYTES, oldest first, and never drop its last entry.
 *   3. **The whole stack, end to end, against a real cogp artifact** -- `viewer/data`'s
 *      shipped `tx.parquet` (5M points, 501 row groups, 47.5 MB) read through a
 *      file-backed `fetchImpl` that honours Range and HEAD exactly as S3 does. This is
 *      what pins down the properties nothing smaller can: one range request per row group,
 *      an `If-Match` on every one of them, a decode cache hit costing zero requests, a
 *      decoded batch NOT being cached when its plan aborted, and `ObjectChangedError` when
 *      the object is overwritten mid-session.
 *
 * A remote read against the S3-hosted artifacts is deliberately NOT here -- that is a
 * benchmark, not a unit test (see the report for the numbers). The local file gives the
 * same code path with none of the flakiness.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { CACHE_BYTE_BUDGET, DEFAULT_COLUMNS, bboxFromParquet, createDecodeCache, createHyparquetFetcher, depthFromParquet, geoMetadata, rowsToFeatureBatch, } from "../src/hyparquet.js";
import { ObjectChangedError, isAbort } from "../src/buffer.js";
// dist/test -> render -> packages -> cogp (same walk as conformance.test.ts).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const TX_PARQUET = path.join(REPO_ROOT, "viewer/data/tx.parquet");
// ---- rowsToFeatureBatch --------------------------------------------------------------
//
// hyparquet decodes a GeoArrow `struct<x,y>` column to a plain JS object `{x, y}` and a
// `list<...>` column to a plain JS array of children, so the fixtures below are literally
// what `parquetRead`'s `onComplete` hands over for each depth (verified against
// `viewer/data/lines.parquet`, whose first row decodes to
// `[[{x,y},{x,y},{x,y}], 0]`).
test("rowsToFeatureBatch: depth 0 (Point) -- one coordinate per feature, no offsets", () => {
    const batch = rowsToFeatureBatch([
        [{ x: 1, y: 2 }, 0],
        [{ x: 3, y: 4 }, 1],
    ], 0);
    assert.deepEqual([...batch.x], [1, 3]);
    assert.deepEqual([...batch.y], [2, 4]);
    assert.deepEqual([...batch.lodLevel], [0, 1]);
    assert.deepEqual(batch.offsets, []);
});
test("rowsToFeatureBatch: depth 1 (LineString) -- one vertex-offsets array", () => {
    const batch = rowsToFeatureBatch([
        [[{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }], 0],
        [[{ x: 9, y: 9 }, { x: 8, y: 8 }], 2],
    ], 1);
    assert.deepEqual([...batch.x], [0, 1, 2, 9, 8]);
    assert.deepEqual([...batch.lodLevel], [0, 2]);
    assert.equal(batch.offsets.length, 1);
    assert.deepEqual([...batch.offsets[0]], [0, 3, 5]);
});
test("rowsToFeatureBatch: depth 2 (Polygon) -- rings per feature, vertices per ring", () => {
    const ring = (n, at) => Array.from({ length: n }, (_, i) => ({ x: at + i, y: 0 }));
    const batch = rowsToFeatureBatch([
        [[ring(4, 0), ring(3, 100)], 0], // one polygon, outer ring + one hole
        [[ring(5, 200)], 1],
    ], 2);
    // OUTERMOST first: [ringOffsetsPerFeature, vertexOffsetsPerRing].
    assert.deepEqual([...batch.offsets[0]], [0, 2, 3]);
    assert.deepEqual([...batch.offsets[1]], [0, 4, 7, 12]);
    assert.equal(batch.x.length, 12);
    assert.deepEqual([...batch.x].slice(0, 4), [0, 1, 2, 3]);
});
test("rowsToFeatureBatch: depth 3 (MultiPolygon) -- parts, rings, vertices", () => {
    const ring = (n) => Array.from({ length: n }, () => ({ x: 0, y: 0 }));
    const batch = rowsToFeatureBatch([
        // One feature, two parts: the first with an outer ring + a hole, the second with one ring.
        [[[ring(4), ring(3)], [ring(5)]], 0],
    ], 3);
    assert.equal(batch.offsets.length, 3);
    assert.deepEqual([...batch.offsets[0]], [0, 2]); // 2 parts in feature 0
    assert.deepEqual([...batch.offsets[1]], [0, 2, 3]); // 2 rings, then 1
    assert.deepEqual([...batch.offsets[2]], [0, 4, 7, 12]); // vertices per ring
});
test("rowsToFeatureBatch: an empty row range decodes to an empty batch, not a throw", () => {
    const batch = rowsToFeatureBatch([], 2);
    assert.equal(batch.x.length, 0);
    assert.deepEqual(batch.offsets.map((o) => [...o]), [[0], [0]]);
});
// ---- geo metadata --------------------------------------------------------------------
function withGeo(geo) {
    return { key_value_metadata: [{ key: "geo", value: JSON.stringify(geo) }] };
}
test("depthFromParquet: every GeoParquet encoding name maps to its nesting depth", () => {
    const cases = [
        ["point", 0], ["linestring", 1], ["multipoint", 1],
        ["polygon", 2], ["multilinestring", 2], ["multipolygon", 3],
    ];
    for (const [encoding, depth] of cases) {
        const meta = withGeo({ primary_column: "geometry", columns: { geometry: { encoding } } });
        assert.equal(depthFromParquet(meta), depth, `encoding ${encoding}`);
    }
    // Case-insensitive, as GeoParquet writers are not consistent about it.
    assert.equal(depthFromParquet(withGeo({ columns: { geometry: { encoding: "MultiPolygon" } } })), 3);
});
test("depthFromParquet: no geo metadata, unparseable geo, or an unknown encoding is undefined", () => {
    assert.equal(depthFromParquet({}), undefined);
    assert.equal(depthFromParquet({ key_value_metadata: [{ key: "geo", value: "{not json" }] }), undefined);
    assert.equal(depthFromParquet(withGeo({ columns: { geometry: {} } })), undefined);
    assert.equal(depthFromParquet(withGeo({ columns: { geometry: { encoding: "wkb" } } })), undefined);
});
test("depthFromParquet: reads `primary_column`, not the literal name 'geometry'", () => {
    const meta = withGeo({ primary_column: "shape", columns: { shape: { encoding: "polygon" } } });
    assert.equal(depthFromParquet(meta), 2);
});
test("bboxFromParquet: a well-formed bbox comes through, anything else is null", () => {
    const bbox = [-106.6, 25.8, -93.5, 36.5];
    assert.deepEqual(bboxFromParquet(withGeo({ columns: { geometry: { bbox } } })), bbox);
    assert.equal(bboxFromParquet(withGeo({ columns: { geometry: {} } })), null);
    assert.equal(bboxFromParquet(withGeo({ columns: { geometry: { bbox: [1, 2, 3] } } })), null);
    assert.equal(bboxFromParquet(withGeo({ columns: { geometry: { bbox: [1, 2, 3, "x"] } } })), null);
    assert.equal(bboxFromParquet({}), null);
});
test("geoMetadata: returns the parsed `geo` value, or null", () => {
    assert.deepEqual(geoMetadata(withGeo({ version: "1.1.0" })), { version: "1.1.0" });
    assert.equal(geoMetadata({ key_value_metadata: [{ key: "other", value: "{}" }] }), null);
    assert.equal(geoMetadata({}), null);
});
// ---- the decode cache ----------------------------------------------------------------
/** A batch whose retained size is `bytes`, give or take the offsets array. */
function batchOf(bytes) {
    // x + y are Float64 (8 bytes each per coordinate), lodLevel 1 byte per feature.
    const coords = Math.max(1, Math.floor(bytes / 16));
    return {
        lodLevel: new Uint8Array(0),
        x: new Float64Array(coords),
        y: new Float64Array(coords),
        offsets: [],
    };
}
test("createDecodeCache: evicts oldest-first once the byte budget is exceeded", () => {
    const cache = createDecodeCache({ cacheBytes: 1000 });
    cache.put("a", batchOf(400));
    cache.put("b", batchOf(400));
    assert.equal(cache.size, 2);
    assert.equal(cache.evicted, 0);
    cache.put("c", batchOf(400));
    // Insertion order is eviction order (Map preserves it), which for a pan is close enough
    // to LRU without tracking access times.
    assert.equal(cache.get("a"), undefined, "the oldest entry went");
    assert.ok(cache.get("b"));
    assert.ok(cache.get("c"));
    assert.equal(cache.evicted, 1);
    assert.ok(cache.bytes <= 1000);
});
test("createDecodeCache: a single entry larger than the whole budget is still held", () => {
    // Otherwise a row group bigger than the budget could never be returned at all -- the
    // cache would evict it before the caller ever saw it.
    const cache = createDecodeCache({ cacheBytes: 100 });
    cache.put("huge", batchOf(10_000));
    assert.ok(cache.get("huge"));
    assert.equal(cache.size, 1);
});
test("createDecodeCache: clear() resets entries and bytes but keeps the eviction count", () => {
    const cache = createDecodeCache({ cacheBytes: 1000 });
    cache.put("a", batchOf(400));
    cache.put("b", batchOf(400));
    cache.put("c", batchOf(400));
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.bytes, 0);
    assert.equal(cache.evicted, 1, "an eviction that happened is still a fact about the session");
});
test("CACHE_BYTE_BUDGET is 192 MiB, and DEFAULT_COLUMNS is the two columns cogp can carry", () => {
    assert.equal(CACHE_BYTE_BUDGET, 192 * 1024 * 1024);
    // `lod_level` is the optional one -- narrowed away per file by
    // `readableDefaultColumns` when the artifact was built without it, which is the default
    // (see test/lod-column-optional.test.ts).
    assert.deepEqual(DEFAULT_COLUMNS, ["geometry", "lod_level"]);
});
// ---- end to end, over a real artifact -------------------------------------------------
/**
 * A `fetch` that serves a local file the way S3 does: `bytes=a-b` -> 206 with
 * `Content-Range`, HEAD -> 200 with `Content-Length`, plus an `ETag` and `If-Match`
 * enforcement (412) so the pinning path is the real one rather than a stub.
 */
function fileServer(filePath, options = {}) {
    const fd = openSync(filePath, "r");
    const size = statSync(filePath).size;
    const currentEtag = options.etag ?? (() => '"tx-v1"');
    const ranges = [];
    const ifMatches = [];
    const impl = (_url, init = {}) => {
        const headers = init.headers ?? {};
        const etag = currentEtag();
        const respond = (status, hdrs, body) => Promise.resolve({
            status, ok: status >= 200 && status < 300,
            headers: {
                get: (name) => {
                    const found = Object.entries(hdrs).find(([k]) => k.toLowerCase() === name.toLowerCase());
                    return found?.[1] ?? null;
                },
            },
            arrayBuffer: () => Promise.resolve(body
                ? new Uint8Array(body).slice().buffer
                : new ArrayBuffer(0)),
        });
        const etagHeaders = etag === null ? {} : { ETag: etag };
        if (init.method === "HEAD") {
            return respond(200, { "Content-Length": String(size), ...etagHeaders });
        }
        const ifMatch = headers["If-Match"];
        ifMatches.push(ifMatch);
        if (ifMatch !== undefined && etag !== null && ifMatch !== etag) {
            return respond(412, etagHeaders);
        }
        const m = /^bytes=(\d+)-(\d+)$/.exec(headers["Range"] ?? "");
        if (!m)
            return respond(416, etagHeaders);
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), size - 1);
        ranges.push([start, end + 1]);
        const buf = Buffer.allocUnsafe(end - start + 1);
        readSync(fd, buf, 0, buf.length, start);
        options.onRead?.(start, end + 1);
        return respond(206, {
            "Content-Range": `bytes ${start}-${end}/${size}`,
            "Content-Length": String(buf.length),
            ...etagHeaders,
        }, buf);
    };
    return { impl, ranges, ifMatches, size };
}
test("createHyparquetFetcher: ready reports depth, bbox, byte length and the pinned ETag", async () => {
    const server = fileServer(TX_PARQUET);
    const fetcher = createHyparquetFetcher({ parquetUrl: "https://host/tx.parquet", fetchImpl: server.impl });
    try {
        const ready = await fetcher.ready;
        assert.equal(ready.depth, 0, "tx.parquet is a Point artifact (geo encoding 'point')");
        assert.equal(ready.byteLength, server.size);
        assert.equal(ready.etag, '"tx-v1"');
        assert.equal(ready.metadata.row_groups.length, 501);
        assert.ok(ready.bbox);
        // The Texas bbox out of the artifact's own `geo` metadata -- what `fitToArtifact` frames.
        assert.ok(ready.bbox[0] < -106 && ready.bbox[2] > -94, `unexpected bbox ${String(ready.bbox)}`);
        assert.equal(fetcher.stats().coalescedSpans, 501, "one planned span per row group");
        assert.equal(fetcher.stats().etagEnforcement, "if-match");
    }
    finally {
        fetcher.dispose();
    }
});
test("createHyparquetFetcher: one row group costs ONE range request, and every read is If-Match'd", async () => {
    const server = fileServer(TX_PARQUET);
    const fetcher = createHyparquetFetcher({ parquetUrl: "https://host/tx.parquet", fetchImpl: server.impl });
    try {
        const { metadata } = await fetcher.ready;
        const before = fetcher.stats().requests;
        const rows = Number(metadata.row_groups[3].num_rows);
        const start = Number(metadata.row_groups.slice(0, 3).reduce((a, g) => a + g.num_rows, 0n));
        const batch = await fetcher.fetchRowGroup({ level: 0, start, end: start + rows });
        assert.equal(batch.lodLevel.length, rows);
        assert.equal(batch.x.length, rows, "depth 0: one coordinate per feature");
        // The whole point of `coalescedBuffer`: `geometry.x` and `geometry.y` are two column
        // chunks and one request (three, on an artifact that also carries `lod_level`).
        assert.equal(fetcher.stats().requests - before, 1);
        assert.equal(fetcher.stats().cachedRowGroups, 1);
        // Every read EXCEPT the probe, which is the read that discovers the ETag and so has
        // nothing to pin to yet -- footer, PAR1 tail and column chunks all carry it.
        assert.ok(server.ifMatches.length >= 3, `only ${server.ifMatches.length} reads`);
        assert.equal(server.ifMatches[0], undefined, "the probe should not send If-Match");
        assert.ok(server.ifMatches.slice(1).every((v) => v === '"tx-v1"'), "a read went out unpinned");
        // A second call for the same row group is a decode-cache hit: no request, and the SAME
        // object, so a caller keying GPU uploads off it is not charged for a re-upload.
        const again = await fetcher.fetchRowGroup({ level: 0, start, end: start + rows });
        assert.equal(again, batch);
        assert.equal(fetcher.stats().requests - before, 1);
    }
    finally {
        fetcher.dispose();
    }
});
test("createHyparquetFetcher: a decoded batch whose plan aborted is NOT cached", async () => {
    // Abort AFTER the bytes have been served but before the decode finishes, which is the
    // real sequence for a superseded plan: the read completed, the work is wasted, and
    // caching the result would be harmless -- except that the caller treats a cache hit as
    // "already decoded for the current plan", so a half-populated view could be handed a
    // batch its own plan never asked for.
    const controller = new AbortController();
    let armed = false;
    const server = fileServer(TX_PARQUET, { onRead: () => { if (armed)
            controller.abort(); } });
    const fetcher = createHyparquetFetcher({ parquetUrl: "https://host/tx.parquet", fetchImpl: server.impl });
    try {
        const { metadata } = await fetcher.ready;
        const rows = Number(metadata.row_groups[0].num_rows);
        armed = true;
        const e = await fetcher
            .fetchRowGroup({ level: 0, start: 0, end: rows, signal: controller.signal })
            .then(() => null, (err) => err);
        assert.ok(isAbort(e), `expected an abort, got ${String(e)}`);
        assert.equal(fetcher.stats().cachedRowGroups, 0, "the aborted plan's batch was cached");
        // And the same row group decodes and caches normally once nothing is aborting it. Its
        // bytes are already in the byte cache, so this costs no new request.
        const requests = fetcher.stats().requests;
        armed = false;
        const batch = await fetcher.fetchRowGroup({ level: 0, start: 0, end: rows });
        assert.equal(batch.lodLevel.length, rows);
        assert.equal(fetcher.stats().cachedRowGroups, 1);
        assert.equal(fetcher.stats().requests, requests, "the byte cache survived the abort");
    }
    finally {
        fetcher.dispose();
    }
});
test("createHyparquetFetcher: an artifact overwritten mid-session surfaces ObjectChangedError", async () => {
    let etag = '"tx-v1"';
    const server = fileServer(TX_PARQUET, { etag: () => etag });
    const fetcher = createHyparquetFetcher({ parquetUrl: "https://host/tx.parquet", fetchImpl: server.impl });
    try {
        const { metadata } = await fetcher.ready;
        const rows = Number(metadata.row_groups[0].num_rows);
        // The artifact is rebuilt and republished to the same key while this session reads it.
        etag = '"tx-v2"';
        const e = await fetcher
            .fetchRowGroup({ level: 0, start: 0, end: rows })
            .then(() => null, (err) => err);
        assert.ok(e instanceof ObjectChangedError, `expected ObjectChangedError, got ${String(e)}`);
        assert.match(e.message, /reload/);
        assert.equal(e.expected, '"tx-v1"');
        assert.ok(!isAbort(e), "a changed object must not be mistaken for a superseded plan");
    }
    finally {
        fetcher.dispose();
    }
});
test("createHyparquetFetcher: a host exposing no ETag reads unpinned, and says so", async () => {
    const server = fileServer(TX_PARQUET, { etag: () => null });
    const fetcher = createHyparquetFetcher({ parquetUrl: "https://host/tx.parquet", fetchImpl: server.impl });
    try {
        assert.equal((await fetcher.ready).etag, null);
        const stats = fetcher.stats();
        assert.equal(stats.etag, null);
        assert.equal(stats.etagEnforcement, "unpinned");
        assert.ok(server.ifMatches.every((v) => v === undefined));
    }
    finally {
        fetcher.dispose();
    }
});
test("createHyparquetFetcher: dispose() drops the decode cache and cancels further reads", async () => {
    const server = fileServer(TX_PARQUET);
    const fetcher = createHyparquetFetcher({ parquetUrl: "https://host/tx.parquet", fetchImpl: server.impl });
    const { metadata } = await fetcher.ready;
    const rows = Number(metadata.row_groups[0].num_rows);
    await fetcher.fetchRowGroup({ level: 0, start: 0, end: rows });
    assert.equal(fetcher.stats().cachedRowGroups, 1);
    fetcher.dispose();
    assert.equal(fetcher.stats().cachedRowGroups, 0);
    // A read issued after dispose must not resurrect the file: the fetcher's own controller
    // is aborted, so `rangeBuffer` refuses to issue anything.
    const rows1 = Number(metadata.row_groups[1].num_rows);
    const e = await fetcher
        .fetchRowGroup({ level: 0, start: rows, end: rows + rows1 })
        .then(() => null, (err) => err);
    assert.ok(isAbort(e), `expected an abort after dispose, got ${String(e)}`);
});
test("createHyparquetFetcher: an explicit `depth` covers an artifact with no readable geo metadata", async () => {
    const server = fileServer(TX_PARQUET);
    // `geoparquet: false` is how a caller would end up here in practice -- or an artifact
    // written by a producer that omits `geo`. Without a fallback there is nothing to walk
    // hyparquet's nested rows with, so this is an error, not a silent guess.
    const fetcher = createHyparquetFetcher({
        parquetUrl: "https://host/tx.parquet", fetchImpl: server.impl, depth: 0,
    });
    try {
        assert.equal((await fetcher.ready).depth, 0);
    }
    finally {
        fetcher.dispose();
    }
});
test("createHyparquetFetcher: a superseded plan's aborted reads are re-issued for the plan that replaced it", async () => {
    // The observed failure, in one process: over S3 (but never over a fast local server) a
    // plan's span reads are still in flight when the camera is re-framed, so the plan that
    // supersedes it -- selecting the same row groups -- joins those in-flight promises inside
    // `buffer.ts`'s memo layers and then dies of the FIRST plan's abort. See
    // `ForeignAbortOptions`; this pins the wiring, i.e. that this module actually hands both
    // memo layers the same plan-signal latch it hands `rangeBuffer`.
    const server = fileServer(TX_PARQUET);
    /** While armed, every range read is held open (and rejects if its own signal aborts),
     *  which is what a high-latency origin does and a local file never does. The probe and
     *  footer reads are NOT held -- `ready` has to resolve first. */
    let holding = false;
    const held = [];
    const impl = (url, init = {}) => {
        if (!holding)
            return server.impl(url, init);
        return new Promise((resolve, reject) => {
            const signal = init.signal;
            const onAbort = () => {
                reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
            };
            if (signal?.aborted) {
                onAbort();
                return;
            }
            signal?.addEventListener("abort", onAbort);
            held.push(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve(server.impl(url, init));
            });
        });
    };
    const release = () => { holding = false; while (held.length)
        held.shift()(); };
    const settle = async () => { await new Promise((r) => { setTimeout(r, 0); }); };
    const fetcher = createHyparquetFetcher({ parquetUrl: "https://host/tx.parquet", fetchImpl: impl });
    try {
        const { metadata } = await fetcher.ready;
        let at = 0;
        const groups = metadata.row_groups.slice(0, 4).map((g) => {
            const rows = Number(g.num_rows);
            const range = { level: 0, start: at, end: at + rows };
            at += rows;
            return range;
        });
        holding = true;
        const planA = new AbortController();
        const planB = new AbortController();
        const a = groups.map((g) => fetcher.fetchRowGroup({ ...g, signal: planA.signal }));
        for (const p of a)
            p.catch(() => { });
        for (let i = 0; i < 20 && held.length < groups.length; i++)
            await settle();
        assert.equal(held.length, groups.length, "plan A's span reads are in flight");
        // The camera is re-framed: plan B selects the same row groups, so each of its reads
        // joins one of plan A's in-flight promises rather than issuing its own -- which is the
        // hazard, and is asserted here because a plan that issued fresh reads would survive an
        // abort of plan A's for reasons that have nothing to do with this fix.
        const b = groups.map((g) => fetcher.fetchRowGroup({ ...g, signal: planB.signal }));
        // Held from the moment they exist: these reject DURING the tick below when the fix is
        // absent, and a rejected promise nobody holds yet is an unhandled rejection.
        const bSettled = Promise.allSettled(b);
        for (let i = 0; i < 50; i++)
            await settle();
        assert.equal(held.length, groups.length, "plan B issued its own reads instead of sharing");
        // ...and then plan A is cancelled underneath it.
        planA.abort();
        await settle();
        release();
        const arrived = await bSettled;
        for (const [i, settled] of arrived.entries()) {
            assert.equal(settled.status, "fulfilled", `plan B lost row group ${i}: ${String(settled.reason)}`);
        }
        assert.deepEqual(arrived.map((settled) => settled.value.lodLevel.length), groups.map((g) => g.end - g.start), "plan B must get every row group it planned");
        assert.equal(fetcher.stats().retriedAfterForeignAbort, groups.length);
        assert.equal(fetcher.stats().cachedRowGroups, groups.length);
        // Plan A's own calls still fail as aborted -- it IS cancelled, and its results are
        // nobody's to draw.
        for (const settled of await Promise.allSettled(a)) {
            assert.equal(settled.status, "rejected");
            assert.ok(isAbort(settled.reason));
        }
    }
    finally {
        fetcher.dispose();
    }
});
//# sourceMappingURL=hyparquet.test.js.map