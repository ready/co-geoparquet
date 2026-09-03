/**
 * The `lod_level` column is OPTIONAL, and nothing in this reader may require it.
 *
 * cogp's writer used to append `lod_level: uint8` to every artifact. It no longer does
 * unless asked (`lod_column=True` / `cogp build --lod-column`), because manifest 0.2 made
 * the column unreadable-by-design for this reader: the geometry span excludes it, and the
 * LOD level of a row group IS the manifest layer it was found in. So the level a batch
 * carries comes from the layer index on the footer-free path already -- and now has to on
 * the FOOTER path too, whenever the file simply has no such column.
 *
 * Two shipped artifacts make the pair testable end to end:
 *   - `viewer/data/tx.parquet`  -- rebuilt without the column (`geometry` alone)
 *   - `viewer/data/lines.parquet` -- an older build that still carries it
 *
 * The failure this pins down is not subtle: `parquetRead` validates every requested column
 * name against the file's schema and throws on an unknown one, so a reader that keeps
 * `lod_level` in its request list cannot open a default-built artifact at all through the
 * footer path.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { buildRecordBatch, selectLevel } from "../src/geoarrow.js";
import { DEFAULT_COLUMNS, createHyparquetFetcher, readableDefaultColumns, rowsToFeatureBatch, } from "../src/hyparquet.js";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");
/** A `fetch` serving one local file over byte ranges, the way S3 does. */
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
            return respond(416, {});
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), size - 1);
        const buf = Buffer.allocUnsafe(end - start + 1);
        readSync(fd, buf, 0, buf.length, start);
        return respond(206, {
            "Content-Range": `bytes ${start}-${end}/${size}`,
            "Content-Length": String(buf.length),
            ETag: '"v1"',
        }, buf);
    };
    return { impl, size };
}
/** A `FileMetaData` carrying only what `parquetColumns` reads: the flat schema list. */
function metadataWithColumns(columns) {
    return {
        schema: [
            { name: "schema", num_children: columns.length },
            ...columns.map((name) => (name === "geometry"
                // The GeoArrow geometry column is a group of two DOUBLE leaves.
                ? [{ name: "geometry", num_children: 2 },
                    { name: "x", type: "DOUBLE" }, { name: "y", type: "DOUBLE" }]
                : [{ name, type: "INT32" }])).flat(),
        ],
    };
}
// ---- readableDefaultColumns ----------------------------------------------------------
test("readableDefaultColumns: keeps lod_level when the file declares it", () => {
    assert.deepEqual(readableDefaultColumns(metadataWithColumns(["lod_level", "geometry"])), ["geometry", "lod_level"]);
});
test("readableDefaultColumns: drops lod_level when the file does not declare it", () => {
    // The default artifact shape since the column became opt-in.
    assert.deepEqual(readableDefaultColumns(metadataWithColumns(["geometry"])), ["geometry"]);
    // ...and DEFAULT_COLUMNS itself still names both, so the narrowing is per file, not a
    // change to what this reader can read.
    assert.deepEqual(DEFAULT_COLUMNS, ["geometry", "lod_level"]);
});
test("readableDefaultColumns: a passthrough attribute is not mistaken for the LOD column", () => {
    assert.deepEqual(readableDefaultColumns(metadataWithColumns(["category", "geometry"])), ["geometry"]);
});
// ---- rowsToFeatureBatch ---------------------------------------------------------------
test("rowsToFeatureBatch: attribute columns still work on a read with no lod_level", () => {
    // The shape a default-built artifact with attributes produces: `[geometry, ...attrs]`
    // with the level supplied by the row group's layer.
    const batch = rowsToFeatureBatch([[{ x: 1, y: 2 }, "res"], [{ x: 3, y: 4 }, "com"]], 0, { columns: ["geometry", "class"], level: 3 });
    assert.deepEqual([...batch.lodLevel], [3, 3]);
    assert.deepEqual(Array.from(batch.attributes.get("class")), ["res", "com"]);
});
// ---- the footer path over a real artifact WITHOUT the column ---------------------------
test("footer path: an artifact with no lod_level column reads, taking the level from the layer", async () => {
    const server = fileServer(path.join(DATA, "tx.parquet"));
    // No `manifest`: that is the footer path, the one that used to name `lod_level` in every
    // read. `tx.parquet` no longer has the column.
    const fetcher = createHyparquetFetcher({
        parquetUrl: "https://host/tx.parquet", fetchImpl: server.impl,
    });
    try {
        const { metadata, source } = await fetcher.ready;
        assert.equal(source, "footer");
        assert.deepEqual(metadata.schema.slice(1).map((e) => e.name), ["geometry", "x", "y"], "fixture must be an artifact built WITHOUT the lod_level column");
        const rows = Number(metadata.row_groups[0].num_rows);
        const batch = await fetcher.fetchRowGroup({ level: 0, start: 0, end: rows });
        assert.equal(batch.lodLevel.length, rows);
        assert.deepEqual([...new Set(batch.lodLevel)], [0], "the layer index IS the level");
        assert.equal(batch.attributes, undefined, "nothing was carried as an attribute");
        // `selectLevel` is an identity on such a batch -- every row is at the layer's level by
        // construction -- so it must return the same object, not a copy of 10,000 coordinates.
        assert.equal(selectLevel(batch, 0), batch);
        // And the built Arrow batch still exposes a `lod_level` field, because it is built from
        // `batch.lodLevel` rather than from a Parquet column: the demo viewer's `lodColor`
        // accessor (`data.data.getChild("lod_level")`) keeps working on an artifact that has
        // no such column.
        const record = buildRecordBatch(0, batch);
        assert.deepEqual(record.schema.fields.map((f) => f.name), ["lod_level", "geometry"]);
        assert.equal(record.getChild("lod_level").get(0), 0);
    }
    finally {
        fetcher.dispose();
    }
});
test("footer path: asking for `lod_level` on an artifact that has none is still answered", async () => {
    // A caller (the demo viewer's column picker, say) may name it explicitly. It must not
    // reach `parquetRead`, which would throw on the unknown name -- the level is answered
    // from the layer instead, and no bogus attribute column appears.
    const server = fileServer(path.join(DATA, "tx.parquet"));
    const fetcher = createHyparquetFetcher({
        parquetUrl: "https://host/tx.parquet", columns: ["lod_level"], fetchImpl: server.impl,
    });
    try {
        const { metadata } = await fetcher.ready;
        const rows = Number(metadata.row_groups[1].num_rows);
        const start = Number(metadata.row_groups[0].num_rows);
        const batch = await fetcher.fetchRowGroup({ level: 2, start, end: start + rows });
        assert.deepEqual([...new Set(batch.lodLevel)], [2]);
        assert.equal(batch.attributes, undefined);
    }
    finally {
        fetcher.dispose();
    }
});
test("footer path: a genuinely unknown attribute column still fails, and says so", async () => {
    // The narrowing above is specific to `lod_level`, which this reader can always answer
    // without the column. A misspelled attribute name is a caller bug and must not be
    // swallowed into a silently missing column.
    const server = fileServer(path.join(DATA, "tx.parquet"));
    const fetcher = createHyparquetFetcher({
        parquetUrl: "https://host/tx.parquet", columns: ["no_such_column"], fetchImpl: server.impl,
    });
    try {
        const { metadata } = await fetcher.ready;
        const rows = Number(metadata.row_groups[0].num_rows);
        await assert.rejects(() => fetcher.fetchRowGroup({ level: 0, start: 0, end: rows }), /no_such_column/);
    }
    finally {
        fetcher.dispose();
    }
});
// ---- the footer path over a real artifact WITH the column ------------------------------
test("footer path: an artifact that does carry lod_level is read from the column, not the layer", async () => {
    // `lines.parquet` predates the opt-in and still has it. Proof that the column is the
    // source here: the level passed in is deliberately wrong (99), and the batch reports the
    // levels the FILE says.
    const server = fileServer(path.join(DATA, "lines.parquet"));
    const fetcher = createHyparquetFetcher({
        parquetUrl: "https://host/lines.parquet", fetchImpl: server.impl,
    });
    try {
        const { metadata } = await fetcher.ready;
        assert.ok(metadata.schema.slice(1).some((e) => e.name === "lod_level"), "fixture must be an artifact built WITH the lod_level column");
        const rows = Number(metadata.row_groups[0].num_rows);
        const batch = await fetcher.fetchRowGroup({ level: 99, start: 0, end: rows });
        assert.equal(batch.lodLevel.length, rows);
        assert.ok(![...batch.lodLevel].includes(99), "the level came from the layer, not the column");
        assert.equal(batch.attributes, undefined, "lod_level is a known column, not an attribute");
    }
    finally {
        fetcher.dispose();
    }
});
//# sourceMappingURL=lod-column-optional.test.js.map