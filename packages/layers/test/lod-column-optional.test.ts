/**
 * The `lod_level` column is OPTIONAL, and nothing in this reader may require it.
 *
 * co-geoparquet's writer used to append `lod_level: uint8` to every artifact. It no longer does
 * unless asked (`lod_column=True` / `co-geoparquet build --lod-column`): the LOD level of a
 * row group IS the manifest layer it was found in, so the level a batch carries comes from
 * the layer index -- on the manifest's footer and on the file's own alike -- whether or not
 * the file has such a column.
 *
 * Two shipped artifacts make the pair testable end to end:
 *   - `viewer/data/tx.parquet`  -- rebuilt without the column (`geometry` alone)
 *   - `viewer/data/lines.parquet` -- an older build that still carries it
 *
 * The failure this pins down is not subtle: a reader that keeps `lod_level` in its request
 * list cannot read a default-built artifact at all, because the column is not there.
 *
 * "Footer path" below is the reader opened on the FILE's footer (a manifest without its
 * trimmed `footer`), the path that sees every column the file has.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { Field, Float64, RecordBatch, Struct, Utf8, vectorFromArray } from "apache-arrow";

import { buildRecordBatch, selectLevel } from "../src/geoarrow.js";
import { createLoadersFetcher, recordBatchToFeatureBatch } from "../src/loaders-reader.js";
import type { LoadersFetcherOptions } from "../src/loaders-reader.js";
import { decodeManifest } from "../src/manifest.js";
import type { Manifest } from "../src/manifest.js";
import { fileServer, withoutFooter } from "./support/file-fetch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");

function manifestOf(name: string): Manifest {
  const bytes = gunzipSync(readFileSync(path.join(DATA, `${name}.gpqm`)));
  return decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

/** A reader of `viewer/data/<name>.parquet` opened on the file's own footer. */
function footerPath(name: string, extra: Partial<LoadersFetcherOptions> = {}) {
  return createLoadersFetcher({
    parquetUrl: `https://host/${name}.parquet`,
    manifest: withoutFooter(manifestOf(name)),
    fetchImpl: fileServer(path.join(DATA, `${name}.parquet`)).impl,
    ...extra,
  });
}

// ---- recordBatchToFeatureBatch ---------------------------------------------------------

test("recordBatchToFeatureBatch: attribute columns still work on a batch with no lod_level", () => {
  // The shape a default-built artifact with attributes produces: `[geometry, ...attrs]`
  // with the level supplied by the row group's layer.
  const xy = new Struct([new Field("x", new Float64(), false), new Field("y", new Float64(), false)]);
  const batch = recordBatchToFeatureBatch(new RecordBatch({
    geometry: vectorFromArray([{ x: 1, y: 2 }, { x: 3, y: 4 }], xy).data[0]!,
    class: vectorFromArray(["res", "com"], new Utf8()).data[0]!,
  }), 0, { level: 3, geometryColumn: "geometry", vertexErrColumn: null, attributes: ["class"] });
  assert.deepEqual([...batch.lodLevel], [3, 3]);
  assert.deepEqual(Array.from(batch.attributes!.get("class")!), ["res", "com"]);
});

// ---- the footer path over a real artifact WITHOUT the column ---------------------------

test("footer path: an artifact with no lod_level column reads, taking the level from the layer",
     async () => {
  // `tx.parquet` no longer has the column.
  const fetcher = footerPath("tx");
  try {
    const { rowGroupRows, source } = await fetcher.ready;
    assert.equal(source, "footer");
    assert.deepEqual((await fetcher.schema()).map((c) => c.name), ["geometry"],
                     "fixture must be an artifact built WITHOUT the lod_level column");

    const rows = rowGroupRows[0]!;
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
    assert.equal(record.getChild("lod_level")!.get(0), 0);
  } finally {
    fetcher.dispose();
  }
});

test("footer path: asking for `lod_level` on an artifact that has none is still answered",
     async () => {
  // A caller (the demo viewer's column picker, say) may name it explicitly. It must not
  // reach the Parquet read, which would fail on the unknown name -- the level is answered
  // from the layer instead, and no bogus attribute column appears.
  const fetcher = footerPath("tx", { columns: ["lod_level"] });
  try {
    const { rowGroupRows } = await fetcher.ready;
    const rows = rowGroupRows[1]!;
    const start = rowGroupRows[0]!;
    const batch = await fetcher.fetchRowGroup({ level: 2, start, end: start + rows });
    assert.deepEqual([...new Set(batch.lodLevel)], [2]);
    assert.equal(batch.attributes, undefined);
  } finally {
    fetcher.dispose();
  }
});

test("footer path: a genuinely unknown attribute column still fails, and says so", async () => {
  // The narrowing above is specific to `lod_level`, which this reader can always answer
  // without the column. A misspelled attribute name is a caller bug and must not be
  // swallowed into a silently missing column.
  const fetcher = footerPath("tx", { columns: ["no_such_column"] });
  try {
    const { rowGroupRows } = await fetcher.ready;
    const rows = rowGroupRows[0]!;
    await assert.rejects(() => fetcher.fetchRowGroup({ level: 0, start: 0, end: rows }),
                         /no_such_column/);
  } finally {
    fetcher.dispose();
  }
});

// ---- the footer path over a real artifact WITH the column ------------------------------

test("footer path: lod_level is not requested even when the artifact carries it",
     async () => {
  // `lines.parquet` predates the opt-in and still has the column. It is not read anyway:
  // the layer index IS the level, so the batch reports the level it was ASKED for (99 here,
  // deliberately not a level the file contains) rather than what the column says.
  const fetcher = footerPath("lines");
  try {
    const { rowGroupRows } = await fetcher.ready;
    assert.ok((await fetcher.schema()).some((c) => c.name === "lod_level"),
              "fixture must be an artifact built WITH the lod_level column");
    const rows = rowGroupRows[0]!;
    const batch = await fetcher.fetchRowGroup({ level: 99, start: 0, end: rows });
    assert.equal(batch.lodLevel.length, rows);
    assert.ok([...batch.lodLevel].every((v) => v === 99),
              "the level comes from the layer, and the column is never fetched");
    assert.equal(batch.attributes, undefined, "lod_level is a known column, not an attribute");
  } finally {
    fetcher.dispose();
  }
});
