/**
 * Footer-free geometry reads: `hyparquet.ts` synthesizing the Parquet metadata hyparquet
 * needs out of a manifest layout 0.2 header, instead of reading (and thrift-parsing) the
 * Parquet footer first.
 *
 * The footer is not a small read. ca-buildings' is 11.08 MB and ca-segments' 3.6 MB, fetched
 * and parsed before a single pixel -- while the manifest that exists precisely to avoid it
 * sits in memory, already carrying every byte range the read will use. What it does NOT
 * carry is the handful of Parquet-internal facts hyparquet's decoder asks for
 * (`data_page_offset`, `total_compressed_size`, `num_values`, `type`, `path_in_schema`,
 * `codec`, and the schema tree for nested assembly), which is what 0.2's four new header
 * keys add.
 *
 * Four groups of tests:
 *
 *   1. **`planManifestGeometry`**, the decision function: it either produces a
 *      `FileMetaData` or says why it cannot, and every "cannot" has to be a FALLBACK to the
 *      footer rather than a failure -- a 0.1 manifest, or one from a producer that omits a
 *      0.2 key, must still render.
 *   2. **`splitGeometrySpan`**, the page-header walk. The manifest records ONE range for the
 *      GeoArrow `x` and `y` leaves, because that is the one fetch; hyparquet decodes two
 *      columns and needs the boundary. Parquet page headers are self-describing, so the
 *      boundary is derivable from bytes already fetched -- and getting it wrong by one byte
 *      does not produce approximate geometry, it produces a thrift parse failure.
 *   3. **Equality against the footer path, on real artifacts.** The only assertion that
 *      really proves the synthesized metadata: read `viewer/data`'s shipped Parquets both
 *      ways and require byte-identical `FeatureBatch`es. Three geometry depths (points,
 *      LineString, Polygon), because the schema subtree and therefore the leaf paths differ
 *      per depth.
 *   4. **What the footer-free path costs**: no footer bytes at all, and one range request
 *      per row group read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { parquetMetadataAsync } from "hyparquet";
import { createHyparquetFetcher, depthForGeometryTypes, planManifestGeometry, splitGeometrySpan, } from "../src/hyparquet.js";
import { decodeManifest } from "../src/manifest.js";
import { isAbort } from "../src/buffer.js";
import { downgradeTo01, schemaSubtreeRootless, upgradeTo02 } from "./support/upgrade-manifest.js";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");
// ---- a local artifact, served the way S3 does ----------------------------------------
/** Same file-backed `fetch` shim hyparquet.test.ts uses, reduced to what these tests need
 *  (no ETag games) and recording every range so requests can be counted. */
function fileServer(filePath) {
    const fd = openSync(filePath, "r");
    const size = statSync(filePath).size;
    const ranges = [];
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
            return respond(416, {});
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), size - 1);
        ranges.push([start, end + 1]);
        const buf = Buffer.allocUnsafe(end - start + 1);
        readSync(fd, buf, 0, buf.length, start);
        return respond(206, {
            "Content-Range": `bytes ${start}-${end}/${size}`,
            "Content-Length": String(buf.length),
            ETag: '"v1"',
        }, buf);
    };
    return { impl, ranges, size };
}
function readManifestFile(name) {
    const bytes = gunzipSync(readFileSync(path.join(DATA, `${name}.gpqm`)));
    return decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}
/** The Parquet footer, read straight off disk -- what `upgradeTo02` copies 0.2's new header
 *  keys out of, and what the footer-path comparison reads through. */
async function footerOf(name) {
    const buf = readFileSync(path.join(DATA, `${name}.parquet`));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return parquetMetadataAsync({ byteLength: ab.byteLength, slice: (a, b) => ab.slice(a, b) });
}
/**
 * Both manifest layouts for one shipped artifact, whichever one it happens to ship as.
 *
 * `viewer/data/tx.*` is rebuilt to 0.2 as part of this work while `lines`/`polygons` are
 * still 0.1, and both will be 0.2 eventually -- so neither layout can be assumed, and each
 * is derived from the other plus the file's own footer (see the support module).
 */
async function pairFor(name) {
    const shipped = readManifestFile(name);
    const footer = await footerOf(name);
    const is02 = Array.isArray(shipped.header.parquet_schema);
    return {
        v01: is02 ? downgradeTo01(shipped, footer) : shipped,
        v02: is02 ? shipped : upgradeTo02(shipped, footer),
        footer,
    };
}
// ---- planManifestGeometry -------------------------------------------------------------
test("planManifestGeometry: a 0.2 manifest yields one row group per manifest row group, in file order", async () => {
    const { v02, footer } = await pairFor("tx");
    const result = planManifestGeometry(v02);
    assert.equal(result.kind, "manifest", `fell back: ${result.kind === "footer" ? result.reason : ""}`);
    if (result.kind !== "manifest")
        return;
    const { metadata, spans } = result.plan;
    assert.equal(metadata.row_groups.length, footer.row_groups.length);
    assert.equal(metadata.num_rows, footer.num_rows);
    // Row counts and geometry offsets must agree with the footer row group by row group --
    // hyparquet computes each group's first file row by summing `num_rows`, so one wrong
    // count silently shifts every row group after it.
    for (let i = 0; i < metadata.row_groups.length; i++) {
        const got = metadata.row_groups[i];
        const want = footer.row_groups[i];
        assert.equal(got.num_rows, want.num_rows, `row group ${i} num_rows`);
        const wantChunks = want.columns.filter((c) => c.meta_data?.path_in_schema[0] === "geometry");
        assert.equal(got.columns.length, wantChunks.length, `row group ${i} chunk count`);
        assert.deepEqual(got.columns.map((c) => c.meta_data?.path_in_schema), wantChunks.map((c) => c.meta_data?.path_in_schema), `row group ${i} leaf paths`);
    }
    assert.equal(spans.length, footer.row_groups.length, "one planned span per row group");
});
test("planManifestGeometry: the synthesized schema is the footer's, root element and all", async () => {
    const { v02, footer } = await pairFor("tx");
    const result = planManifestGeometry(v02);
    assert.equal(result.kind, "manifest");
    if (result.kind !== "manifest")
        return;
    const schema = result.plan.metadata.schema;
    // A prepended root, then the geometry subtree verbatim. `num_children` on the root is
    // what makes hyparquet's `schemaTree` walk find the geometry column at all.
    assert.equal(schema[0].name, "schema");
    assert.equal(schema[0].num_children, 1);
    assert.deepEqual(schema.slice(1).map((e) => e.name), footer.schema.filter((e) => ["geometry", "x", "y"].includes(e.name)).map((e) => e.name));
    assert.equal(result.plan.geometryColumn, "geometry");
    assert.equal(result.plan.leafCount, 2, "GeoArrow points: an x leaf and a y leaf");
    assert.equal(result.plan.depth, 0);
});
test("planManifestGeometry: depth and leaf paths follow the schema subtree, per geometry depth", async () => {
    for (const [name, depth, leafPath] of [
        ["tx", 0, ["geometry", "x"]],
        ["lines", 1, ["geometry", "list", "element", "x"]],
        ["polygons", 2, ["geometry", "list", "element", "list", "element", "x"]],
    ]) {
        const { v02 } = await pairFor(name);
        const result = planManifestGeometry(v02);
        assert.equal(result.kind, "manifest", name);
        if (result.kind !== "manifest")
            continue;
        assert.equal(result.plan.depth, depth, `${name} depth`);
        assert.deepEqual(result.plan.metadata.row_groups[0].columns[0].meta_data.path_in_schema, [...leafPath], `${name} leaf path`);
    }
});
test("planManifestGeometry: a 0.1 manifest falls back to the footer, saying which key is missing", async () => {
    const { v01 } = await pairFor("tx");
    const result = planManifestGeometry(v01);
    assert.equal(result.kind, "footer");
    if (result.kind !== "footer")
        return;
    assert.match(result.reason, /parquet_schema/);
});
test("planManifestGeometry: a `parquet_schema` with no root element is read the same way", async () => {
    // 0.2 calls the key "the geometry column's Parquet schema subtree"; cogp's writer copies
    // it out of the footer WITH the file's root element ahead of it, and a producer that
    // copies only the column's own subtree is equally within that description. Both must
    // yield the same synthesized metadata -- see `hyparquet.ts#interpretSchema`.
    const { v02, footer } = await pairFor("tx");
    const rootless = {
        ...v02,
        header: { ...v02.header, parquet_schema: schemaSubtreeRootless(footer.schema, "geometry") },
    };
    const withRoot = planManifestGeometry(v02);
    const without = planManifestGeometry(rootless);
    assert.equal(without.kind, "manifest");
    if (without.kind !== "manifest" || withRoot.kind !== "manifest")
        return;
    assert.equal(without.plan.geometryColumn, "geometry");
    assert.equal(without.plan.leafCount, 2);
    assert.equal(without.plan.depth, 0);
    assert.deepEqual(without.plan.metadata.schema, withRoot.plan.metadata.schema);
});
test("planManifestGeometry: each missing 0.2 header key falls back, and names itself", async () => {
    const { v02 } = await pairFor("tx");
    const without = (key) => {
        const header = { ...v02.header };
        delete header[key];
        return { ...v02, header: header };
    };
    for (const key of ["parquet_schema", "codec"]) {
        const result = planManifestGeometry(without(key));
        assert.equal(result.kind, "footer", `${key} should have forced a fallback`);
        if (result.kind === "footer")
            assert.match(result.reason, new RegExp(key));
    }
});
test("planManifestGeometry: a multi-leaf geometry with no num_values falls back", async () => {
    const { v02 } = await pairFor("tx");
    // Without `num_values` the page walk has no stopping condition, so the x/y boundary
    // inside the single geometry range is unknowable and the footer is the only source.
    const layers = v02.layers.map((layer) => {
        const fields = new Map(layer.fields);
        fields.delete("num_values");
        return { ...layer, fields };
    });
    const result = planManifestGeometry({ ...v02, layers });
    assert.equal(result.kind, "footer");
    if (result.kind === "footer")
        assert.match(result.reason, /num_values/);
});
test("planManifestGeometry: row groups that do not tile the file fall back rather than mis-read", async () => {
    const { v02 } = await pairFor("tx");
    // hyparquet derives each row group's first file row by summing `num_rows`, so a gap in
    // `row_start` would shift every later row group's rows without any error -- exactly the
    // silent-wrong-data case a fallback exists for.
    const layers = v02.layers.map((layer, level) => {
        if (level !== 0)
            return layer;
        const rowStart = Float64Array.from(layer.fields.get("row_start").values);
        rowStart[1] = rowStart[1] + 7;
        const fields = new Map(layer.fields);
        fields.set("row_start", { representation: "number", values: rowStart });
        return { ...layer, fields };
    });
    const result = planManifestGeometry({ ...v02, layers });
    assert.equal(result.kind, "footer");
    if (result.kind === "footer")
        assert.match(result.reason, /do not tile the file/i);
});
test("planManifestGeometry: geometry_types disagreeing with the schema is an error, not a guess", async () => {
    const { v02 } = await pairFor("tx");
    // An artifact whose header says Polygon while its Parquet schema says Point cannot be
    // rendered either way round: walking hyparquet's decoded rows to the wrong depth throws
    // or silently produces nonsense. Better to say so than to pick one.
    const header = { ...v02.header, geometry_types: ["Polygon"] };
    assert.throws(() => planManifestGeometry({ ...v02, header }), /geometry_types|depth/i);
});
test("depthForGeometryTypes: every GeoJSON geometry name maps to its GeoArrow nesting depth", () => {
    assert.equal(depthForGeometryTypes(["Point"]), 0);
    assert.equal(depthForGeometryTypes(["MultiPoint"]), 1);
    assert.equal(depthForGeometryTypes(["LineString"]), 1);
    assert.equal(depthForGeometryTypes(["MultiLineString"]), 2);
    assert.equal(depthForGeometryTypes(["Polygon"]), 2);
    assert.equal(depthForGeometryTypes(["MultiPolygon"]), 3);
    // Case-insensitive, and "this artifact does not say" for anything unrecognised.
    assert.equal(depthForGeometryTypes(["multipolygon"]), 3);
    assert.equal(depthForGeometryTypes([]), undefined);
    assert.equal(depthForGeometryTypes(undefined), undefined);
    assert.equal(depthForGeometryTypes(["GeometryCollection"]), undefined);
});
// ---- splitGeometrySpan: the page-header walk -----------------------------------------
test("splitGeometrySpan: a single-leaf (WKB) span needs no walk at all", () => {
    assert.deepEqual(splitGeometrySpan(new ArrayBuffer(1234), 10, 1), [1234]);
});
test("splitGeometrySpan: walks x's pages and returns the exact leaf sizes", async () => {
    // Ground truth is the footer's own `total_compressed_size` for each leaf: the walk must
    // reproduce it byte for byte from the page headers alone.
    for (const name of ["tx", "lines", "polygons"]) {
        const footer = await footerOf(name);
        const buf = readFileSync(path.join(DATA, `${name}.parquet`));
        for (const i of [0, 1, 2]) {
            const chunks = (footer.row_groups[i]?.columns ?? [])
                .filter((c) => c.meta_data?.path_in_schema[0] === "geometry")
                .map((c) => c.meta_data);
            if (chunks.length !== 2)
                continue;
            const [x, y] = chunks;
            const start = Number(x.dictionary_page_offset ?? x.data_page_offset);
            const end = Number(y.dictionary_page_offset ?? y.data_page_offset) + Number(y.total_compressed_size);
            const span = buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + end);
            assert.deepEqual(splitGeometrySpan(span, Number(x.num_values), 2), [Number(x.total_compressed_size), Number(y.total_compressed_size)], `${name} row group ${i}`);
        }
    }
});
test("splitGeometrySpan: a num_values the pages cannot account for throws, and says so", async () => {
    const footer = await footerOf("tx");
    const buf = readFileSync(path.join(DATA, "tx.parquet"));
    const chunks = footer.row_groups[0].columns
        .filter((c) => c.meta_data?.path_in_schema[0] === "geometry")
        .map((c) => c.meta_data);
    const start = Number(chunks[0].data_page_offset);
    const end = Number(chunks[1].data_page_offset) + Number(chunks[1].total_compressed_size);
    const span = buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + end);
    // One value too many: the walk runs off the end of the second leaf's pages rather than
    // stopping at the boundary, which must be an error and not a silently wrong split.
    assert.throws(() => splitGeometrySpan(span, Number(chunks[0].num_values) * 3, 2), /num_values|page/i);
});
// ---- equality with the footer path, on real artifacts --------------------------------
function assertSameBatch(got, want, what) {
    assert.deepEqual([...got.lodLevel], [...want.lodLevel], `${what}: lodLevel`);
    assert.deepEqual([...got.x], [...want.x], `${what}: x`);
    assert.deepEqual([...got.y], [...want.y], `${what}: y`);
    assert.deepEqual(got.offsets.map((o) => [...o]), want.offsets.map((o) => [...o]), `${what}: offsets`);
}
for (const name of ["tx", "lines", "polygons"]) {
    test(`footer-free reads of ${name} are byte-identical to footer reads`, async () => {
        const { v01, v02 } = await pairFor(name);
        const parquetUrl = `https://host/${name}.parquet`;
        const viaFooter = fileServer(path.join(DATA, `${name}.parquet`));
        const viaManifest = fileServer(path.join(DATA, `${name}.parquet`));
        const footerFetcher = createHyparquetFetcher({ parquetUrl, manifest: v01, fetchImpl: viaFooter.impl });
        const manifestFetcher = createHyparquetFetcher({ parquetUrl, manifest: v02, fetchImpl: viaManifest.impl });
        try {
            const a = await footerFetcher.ready;
            const b = await manifestFetcher.ready;
            assert.equal(a.source, "footer");
            assert.equal(b.source, "manifest");
            assert.equal(b.depth, a.depth, "the manifest's declared depth matches the file's own");
            assert.deepEqual(b.bbox, a.bbox, "the manifest's bbox matches the footer's geo bbox");
            // Read a few row groups from each LOD level: the coarse levels are one row group and
            // the fine ones many, and the leaf split is per row group, so a bug that only shows
            // up on the second page or the second level would hide in a single read.
            for (let level = 0; level < v02.layers.length; level++) {
                const rowStart = v02.layers[level].fields.get("row_start").values;
                const rowCount = v02.layers[level].fields.get("row_count").values;
                for (const group of [0, 1, v02.layers[level].rowGroupCount - 1]) {
                    if (group < 0 || group >= v02.layers[level].rowGroupCount)
                        continue;
                    const start = rowStart[group];
                    const end = start + rowCount[group];
                    const want = await footerFetcher.fetchRowGroup({ level, start, end });
                    const got = await manifestFetcher.fetchRowGroup({ level, start, end });
                    assert.ok(want.lodLevel.length > 0, `L${level} rg${group} decoded nothing`);
                    assertSameBatch(got, want, `${name} L${level} rg${group}`);
                }
            }
        }
        finally {
            footerFetcher.dispose();
            manifestFetcher.dispose();
        }
    });
}
// ---- what it costs -------------------------------------------------------------------
test("createHyparquetFetcher: a 0.2 manifest reads ZERO footer bytes, and one range per row group", async () => {
    const { v02 } = await pairFor("tx");
    const server = fileServer(path.join(DATA, "tx.parquet"));
    const fetcher = createHyparquetFetcher({
        parquetUrl: "https://host/tx.parquet", manifest: v02, fetchImpl: server.impl,
    });
    try {
        const ready = await fetcher.ready;
        assert.equal(ready.source, "manifest");
        assert.equal(ready.footerReason, null);
        // `ready` costs the one-byte object probe and nothing else: no 512 KB footer read, no
        // thrift parse of 501 row groups' column metadata.
        assert.equal(server.ranges.length, 1, `ranges: ${JSON.stringify(server.ranges)}`);
        assert.deepEqual(server.ranges[0], [0, 1], "the byte-length/ETag probe");
        assert.equal(fetcher.stats().footerBytes, 0);
        assert.equal(fetcher.stats().source, "manifest");
        assert.equal(fetcher.stats().coalescedSpans, 501, "one span per manifest row group");
        // One row group: one request, covering exactly the manifest's geometry span -- the page
        // walk that splits x from y reads the bytes it was already going to fetch.
        const rowStart = v02.layers[0].fields.get("row_start").values;
        const rowCount = v02.layers[0].fields.get("row_count").values;
        const batch = await fetcher.fetchRowGroup({ level: 0, start: rowStart[0], end: rowCount[0] });
        assert.equal(batch.x.length, rowCount[0]);
        assert.deepEqual([...new Set(batch.lodLevel)], [0], "lod_level comes from the layer index, unread");
        assert.equal(server.ranges.length, 2, `ranges: ${JSON.stringify(server.ranges)}`);
        assert.equal(fetcher.stats().footerBytes, 0, "still no footer");
    }
    finally {
        fetcher.dispose();
    }
});
test("createHyparquetFetcher: the footer path reports the bytes the footer cost", async () => {
    const { v01 } = await pairFor("tx");
    const server = fileServer(path.join(DATA, "tx.parquet"));
    const fetcher = createHyparquetFetcher({
        parquetUrl: "https://host/tx.parquet", manifest: v01, fetchImpl: server.impl,
    });
    try {
        const ready = await fetcher.ready;
        assert.equal(ready.source, "footer");
        assert.match(ready.footerReason ?? "", /parquet_schema/);
        // The number the 0.2 rebuild removes, measured rather than asserted to a constant:
        // hyparquet reads the last 512 KB and then whatever more the metadata needs.
        assert.ok(fetcher.stats().footerBytes > 0, "the footer read was not counted");
        assert.equal(fetcher.stats().source, "footer");
    }
    finally {
        fetcher.dispose();
    }
});
test("createHyparquetFetcher: an aborted footer-free read is not cached, and retries cleanly", async () => {
    // The footer-free path puts a new await in front of `parquetRead` -- the page walk that
    // splits x from y -- so cancellation has to survive it: the walk itself reads bytes, and
    // a walk that failed must not be memoized as failed (a superseded plan is routine, and
    // the next plan that wants this row group has to be able to try again).
    const { v02 } = await pairFor("tx");
    const controller = new AbortController();
    let armed = false;
    const server = fileServer(path.join(DATA, "tx.parquet"));
    const abortingImpl = async (url, init) => {
        const res = await server.impl(url, init);
        if (armed)
            controller.abort();
        return res;
    };
    const fetcher = createHyparquetFetcher({
        parquetUrl: "https://host/tx.parquet", manifest: v02, fetchImpl: abortingImpl,
    });
    try {
        // Armed only after `ready`, so the abort lands on the row group's own span read rather
        // than on the byte-length probe (which would leave the fetcher unusable, since a
        // superseded plan's signal stays latched -- see `rangeBuffer`'s `signal` option).
        await fetcher.ready;
        const rowCount = v02.layers[0].fields.get("row_count").values[0];
        armed = true;
        const e = await fetcher
            .fetchRowGroup({ level: 0, start: 0, end: rowCount, signal: controller.signal })
            .then(() => null, (err) => err);
        assert.ok(isAbort(e), `expected an abort, got ${String(e)}`);
        assert.equal(fetcher.stats().cachedRowGroups, 0, "the aborted plan's batch was cached");
        armed = false;
        const requests = fetcher.stats().requests;
        const batch = await fetcher.fetchRowGroup({ level: 0, start: 0, end: rowCount });
        assert.equal(batch.x.length, rowCount);
        assert.equal(fetcher.stats().cachedRowGroups, 1);
        assert.equal(fetcher.stats().requests, requests, "the byte cache survived the abort");
        assert.equal(fetcher.stats().footerBytes, 0, "still no footer, even after a retry");
    }
    finally {
        fetcher.dispose();
    }
});
test("planManifestGeometry: the page walk is done once per row group, not once per read", async () => {
    // Two reads of the same row group must not walk twice -- and the walk must not cost a
    // request of its own even the first time, because it reads the span the leaf reads share.
    const { v02 } = await pairFor("tx");
    const result = planManifestGeometry(v02);
    assert.equal(result.kind, "manifest");
    if (result.kind !== "manifest")
        return;
    const plan = result.plan;
    const slices = [];
    const inner = {
        byteLength: 47_558_256,
        slice: (start, end) => {
            slices.push([start, end ?? 47_558_256]);
            const buf = readFileSync(path.join(DATA, "tx.parquet"));
            return Promise.resolve(buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + (end ?? buf.byteLength)));
        },
    };
    const chunkText = () => JSON.stringify(plan.metadata.row_groups[0].columns, (_k, v) => (typeof v === "bigint" ? String(v) : v));
    const before = chunkText();
    await Promise.all([plan.resolveLeaves(0, inner), plan.resolveLeaves(0, inner)]);
    assert.equal(slices.length, 1, `walked ${slices.length} times: ${JSON.stringify(slices)}`);
    await plan.resolveLeaves(0, inner);
    assert.equal(slices.length, 1, "a later read walked again");
    assert.notEqual(chunkText(), before, "nothing was patched");
    // And the patched offsets are the footer's own, which is the whole claim.
    const footer = await footerOf("tx");
    const want = footer.row_groups[0].columns.filter((c) => c.meta_data?.path_in_schema[0] === "geometry");
    assert.deepEqual(plan.metadata.row_groups[0].columns.map((c) => [
        Number(c.meta_data.data_page_offset), Number(c.meta_data.total_compressed_size),
    ]), want.map((c) => [Number(c.meta_data.data_page_offset), Number(c.meta_data.total_compressed_size)]));
});
test("createHyparquetFetcher: with no manifest at all it reads the footer, as it always has", async () => {
    const server = fileServer(path.join(DATA, "tx.parquet"));
    const fetcher = createHyparquetFetcher({ parquetUrl: "https://host/tx.parquet", fetchImpl: server.impl });
    try {
        const ready = await fetcher.ready;
        assert.equal(ready.source, "footer");
        assert.match(ready.footerReason ?? "", /manifest/);
        assert.equal(ready.depth, 0);
    }
    finally {
        fetcher.dispose();
    }
});
//# sourceMappingURL=footer-free.test.js.map