/**
 * Reading the optional `vertex_err` column over real artifacts.
 *
 * `vertex_err: list<uint8>` is written immediately BEFORE `geometry`, so its chunk ends
 * exactly where the geometry span begins (docs/FORMAT.md's "`vertex_err`"). The manifest
 * declares its presence twice -- the header key `vertex_err` and the per-row-group
 * `byte_length_verr` array -- and the trimmed footer it embeds carries the column's schema
 * and chunk metadata, so `ParquetSource` can decode it without the file's own footer.
 *
 * That is the one thing this file really has to prove: a trimmed footer that described the
 * column wrongly would not produce approximate values, it would produce a decode failure or
 * silent nonsense. So the values read through the manifest's footer are compared against
 * the same file read through its own footer.
 *
 * The artifacts come from `test/support/gen_verr.py`:
 *
 *     .venv/bin/python packages/layers/test/support/gen_verr.py
 *
 * `polygons_verr` is 300 12-gons (depth 2) and `lines_verr` 300 24-vertex LineStrings
 * (depth 1) -- both shapes DP can actually thin, unlike the 5-vertex quads
 * `conformance/generate.py` uses, where every vertex is a corner. `viewer/data/*.parquet`
 * is gitignored, so every test below SKIPS with that command in its message when the
 * fixtures are absent, rather than failing on a fresh clone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { createLoadersFetcher } from "../src/loaders-reader.js";
import { decodeManifest, geometrySpan, vertexErrSpan } from "../src/manifest.js";
import type { Manifest } from "../src/manifest.js";
import { qMinForZoom, simplifyBatch, VERTEX_ERR_KEEP } from "../src/geoarrow.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import { fileServer, withoutFooter } from "./support/file-fetch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");

function readManifestFile(name: string): Manifest {
  const bytes = gunzipSync(readFileSync(path.join(DATA, `${name}.gpqm`)));
  return decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

const VERR_ARTIFACTS = [
  { name: "polygons_verr", depth: 2 },
  { name: "lines_verr", depth: 1 },
] as const;

/** Every fixture this file reads, in `viewer/data`. */
const FIXTURES = ["polygons_verr", "polygons_noverr", "polygons_verr_lod", "lines_verr"];

/**
 * `test`, but skipped with an actionable message when the fixtures are not on disk.
 *
 * `viewer/data/*.parquet` and `*.gpqm` are gitignored (apart from `tx.*`), so a fresh clone
 * has none of these -- and a suite that FAILS there is a suite nobody trusts, since the
 * failure says nothing about the code. Skipping names the one command that fixes it.
 */
const missing = FIXTURES.filter((name) =>
  !existsSync(path.join(DATA, `${name}.parquet`)) || !existsSync(path.join(DATA, `${name}.gpqm`)));
const skip = missing.length === 0
  ? undefined
  : `needs viewer/data/{${missing.join(",")}}.{parquet,gpqm}, which are gitignored -- ` +
    "build them with `.venv/bin/python packages/layers/test/support/gen_verr.py`";
const verrTest = (name: string, fn: () => void | Promise<void>): void => {
  if (skip === undefined) test(name, fn);
  else test(name, { skip }, fn);
};

// ---- the manifest side ----------------------------------------------------------------

verrTest("vertexErrSpan: the chunk ends exactly where the geometry span begins", () => {
  for (const { name } of VERR_ARTIFACTS) {
    const manifest = readManifestFile(name);
    for (const layer of manifest.layers) {
      for (let group = 0; group < layer.rowGroupCount; group++) {
        const geom = geometrySpan(layer, group);
        const verr = vertexErrSpan(layer, group);
        assert.ok(verr !== undefined, `${name}: rg ${group} declares byte_length_verr`);
        assert.equal(verr![1], geom[0], `${name}: rg ${group} verr end == geom start`);
        assert.ok(verr![0] < verr![1], `${name}: rg ${group} verr span is non-empty`);
      }
    }
  }
});

verrTest("vertexErrSpan: an artifact built WITHOUT the column declares no span", () => {
  const manifest = readManifestFile("polygons");
  assert.equal(vertexErrSpan(manifest.layers[0]!, 0), undefined);
  assert.equal(manifest.header.vertex_err, undefined);
});

// ---- the decoded values ---------------------------------------------------------------

/** Every row group of `name`, read through the fetcher in file order -- one call per row
 *  group, which is what `streamViewPlan` does. */
async function readAll(
  name: string,
  options: {
    readonly vertexErr?: boolean;
    readonly manifest?: Manifest;
    /** Open on the FILE's own footer (the manifest's trimmed one removed): the reference
     *  path, which sees every column exactly as written. */
    readonly fileFooter?: boolean;
    readonly columns?: readonly string[];
  } = {},
) {
  const base = options.manifest ?? readManifestFile(name);
  const fetcher = createLoadersFetcher({
    parquetUrl: `https://host/${name}.parquet`,
    manifest: options.fileFooter === true ? withoutFooter(base) : base,
    ...(options.vertexErr === undefined ? {} : { vertexErr: options.vertexErr }),
    ...(options.columns === undefined ? {} : { columns: options.columns }),
    fetchImpl: fileServer(path.join(DATA, `${name}.parquet`)).impl,
  });
  try {
    const ready = await fetcher.ready;
    const batches: FeatureBatch[] = [];
    let start = 0;
    for (const rows of ready.rowGroupRows) {
      batches.push(await fetcher.fetchRowGroup({ level: 0, start, end: start + rows }));
      start += rows;
    }
    return { batches, ready, stats: fetcher.stats() };
  } finally {
    fetcher.dispose();
  }
}

verrTest("the manifest-footer read decodes vertex_err aligned one-to-one with x/y", async () => {
  for (const { name, depth } of VERR_ARTIFACTS) {
    const { batches, stats } = await readAll(name, { vertexErr: true });
    assert.equal(stats.source, "manifest", `${name}: the file's footer was not read`);
    assert.equal(stats.footerBytes, 0, `${name}: no footer read`);
    for (const [i, batch] of batches.entries()) {
      assert.equal(batch.offsets.length, depth, `${name}: rg ${i} depth`);
      assert.ok(batch.vertexErr !== undefined, `${name}: rg ${i} carries vertexErr`);
      assert.equal(batch.vertexErr!.length, batch.x.length, `${name}: rg ${i} one value per vertex`);
      assert.equal(batch.vertexErr!.constructor, Uint8Array, `${name}: rg ${i} is a Uint8Array`);
    }
  }
});

verrTest("every list's first and last vertex carries its highest code", async () => {
  // The property that makes thinning safe: a ring can never be torn open at its seam, and
  // a line keeps both ends for as long as any of it stands. A ring's ends are the 255
  // 'never drop' sentinel. `lines_verr` is a stroke build (`feature_cap`), where every code
  // is capped at the feature's own, so a line's ends carry that feature code instead --
  // still the list's maximum, never below an interior vertex. Read off a real artifact
  // rather than assumed.
  for (const { name } of VERR_ARTIFACTS) {
    const capped = readManifestFile(name).header.vertex_err?.feature_cap === true;
    const { batches } = await readAll(name, { vertexErr: true });
    for (const batch of batches) {
      const inner = batch.offsets[batch.offsets.length - 1]!;
      for (let l = 0; l < inner.length - 1; l++) {
        const from = inner[l]!;
        const to = inner[l + 1]!;
        if (to - from === 0) continue;
        const codes = batch.vertexErr!.subarray(from, to);
        const top = capped ? Math.max(...codes) : VERTEX_ERR_KEEP;
        assert.equal(codes[0], top, `${name}: list ${l} first`);
        assert.equal(codes[codes.length - 1], top, `${name}: list ${l} last`);
      }
    }
  }
});

/** `a` and `b` decode the same geometry and `vertex_err`, row group by row group. */
function assertSameReads(name: string, a: readonly FeatureBatch[], b: readonly FeatureBatch[]): void {
  assert.equal(a.length, b.length, `${name}: row group count`);
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    assert.deepEqual(Array.from(x.vertexErr ?? []), Array.from(y.vertexErr ?? []), `${name}: rg ${i} vertexErr`);
    assert.deepEqual(Array.from(x.x), Array.from(y.x), `${name}: rg ${i} x`);
    assert.deepEqual(Array.from(x.y), Array.from(y.y), `${name}: rg ${i} y`);
    assert.deepEqual(Array.from(x.lodLevel), Array.from(y.lodLevel), `${name}: rg ${i} lodLevel`);
    for (let level = 0; level < x.offsets.length; level++) {
      assert.deepEqual(Array.from(x.offsets[level]!), Array.from(y.offsets[level]!),
                       `${name}: rg ${i} offsets[${level}]`);
    }
  }
}

verrTest("vertex_err through the manifest's footer equals the file's footer, byte for byte", async () => {
  // The assertion that really proves the trimmed footer: the same bytes, decoded through
  // two footers, must produce identical arrays.
  for (const { name } of VERR_ARTIFACTS) {
    const viaManifest = await readAll(name, { vertexErr: true });
    const viaFooter = await readAll(name, { vertexErr: true, fileFooter: true });
    assert.equal(viaManifest.stats.source, "manifest");
    assert.equal(viaFooter.stats.source, "footer");
    assert.ok(viaFooter.batches.every((b) => b.vertexErr !== undefined), `${name}: the reference reads it too`);
    assertSameReads(name, viaManifest.batches, viaFooter.batches);
  }
});

verrTest("not asking for vertex_err reads the geometry alone, and decodes it identically", async () => {
  const withVerr = await readAll("polygons_verr", { vertexErr: true });
  const without = await readAll("polygons_verr", { vertexErr: false });
  for (const batch of without.batches) {
    assert.equal(batch.vertexErr, undefined, "no column asked for, none carried");
  }
  // The geometry is identical either way: reading the extra column cannot perturb what the
  // geometry decodes to.
  for (let i = 0; i < without.batches.length; i++) {
    assert.deepEqual(
      Array.from(without.batches[i]!.x), Array.from(withVerr.batches[i]!.x), `rg ${i} x`);
    assert.deepEqual(
      Array.from(without.batches[i]!.y), Array.from(withVerr.batches[i]!.y), `rg ${i} y`);
  }
});

verrTest("asking for vertex_err on an artifact without it is a no-op, not a footer read", async () => {
  // `polygons_noverr` is the same 300 polygons built WITHOUT the column. Falling back to the
  // file's footer here would make `simplify` (on by default) cost every such artifact its
  // footer read.
  const on = await readAll("polygons_verr", { vertexErr: true });
  const off = await readAll("polygons_verr", { vertexErr: false });
  const absent = await readAll("polygons_noverr", { vertexErr: true });
  assert.equal(readManifestFile("polygons_noverr").header.vertex_err, undefined);
  assert.equal(on.batches[0]!.vertexErr !== undefined, true);
  assert.equal(off.batches[0]!.vertexErr, undefined);
  assert.equal(absent.batches[0]!.vertexErr, undefined, "asking for an absent column is a no-op");
  assert.equal(absent.stats.source, "manifest", "and does not cost a footer read");
  assert.equal(absent.stats.footerBytes, 0);
  assert.ok(absent.batches.every((b) => b.x.length > 0), "geometry still decodes");
});

// ---- manifest-driven ONLY -------------------------------------------------------------
//
// Whether `vertex_err` is read is the MANIFEST HEADER's decision and nothing else's. The
// Parquet schema is not a second opinion, and this is not a style preference:
//
//   * the header's `vertex_err` key is the only thing that names the QUANTISATION
//     (`log2x8`), and a column of the same name written by anything else -- another
//     producer, a later co-geoparquet, a user's own pipeline -- holds bytes whose scale this reader
//     would be guessing at. Thresholding them against `qMinForZoom` drops real geometry at
//     a tolerance nobody chose, which is a wrong PICTURE rather than an error;
//   * "the file has a column called vertex_err" would make the answer depend on which
//     footer a reader happened to open on, for the same file.
//
// So: a manifest with no `vertex_err` key, or an unrecognised encoding -- neither reads the
// column, with either footer, however the Parquet is shaped.

const BOTH_FOOTERS = [false, true] as const;
const footerName = (fileFooter: boolean): string => (fileFooter ? "the file's footer" : "the manifest's footer");

verrTest("a manifest with no vertex_err header key never reads the column, with either footer", async () => {
  // The "another producer's manifest" case, synthesized from a real one by dropping the
  // header key: the Parquet is byte-identical and still has the column.
  const full = readManifestFile("polygons_verr");
  const { vertex_err: _dropped, ...header } = full.header as Record<string, unknown>;
  const stripped = { ...full, header } as Manifest;
  assert.equal(stripped.header.vertex_err, undefined);
  for (const fileFooter of BOTH_FOOTERS) {
    const read = await readAll("polygons_verr", { vertexErr: true, manifest: stripped, fileFooter });
    assert.equal(read.stats.source, fileFooter ? "footer" : "manifest");
    for (const batch of read.batches) assert.equal(batch.vertexErr, undefined, footerName(fileFooter));
  }
});

verrTest("an unrecognised vertex_err encoding is not read, with either footer", async () => {
  // FORMAT.md: "A reader that does not recognise the `encoding` string must not interpret
  // the column." Better to draw un-thinned geometry than to threshold values whose scale
  // this reader is guessing at -- and it is a property of the ARTIFACT, so it holds on
  // either footer.
  const full = readManifestFile("polygons_verr");
  const header = { ...full.header, vertex_err: { encoding: "log2x16", units: "grid" } };
  for (const fileFooter of BOTH_FOOTERS) {
    const read = await readAll("polygons_verr", { vertexErr: true, manifest: { ...full, header }, fileFooter });
    for (const batch of read.batches) assert.equal(batch.vertexErr, undefined, footerName(fileFooter));
    assert.ok(read.batches.every((b) => b.x.length > 0), "geometry still decodes");
  }
});

verrTest("a manifest that DOES declare it reads the column on the file's footer too", async () => {
  // The positive control for the refusals above -- without it they would all pass on a
  // reader that had simply stopped reading the column.
  const viaFooter = await readAll("polygons_verr", { vertexErr: true, fileFooter: true });
  assert.equal(viaFooter.stats.source, "footer");
  for (const batch of viaFooter.batches) {
    assert.ok(batch.vertexErr !== undefined);
    assert.equal(batch.vertexErr!.length, batch.x.length);
  }
});

// ---- thinning a real artifact ---------------------------------------------------------

verrTest("simplifyBatch over a real artifact: vertices fall as the tolerance rises, rings stay closed", async () => {
  const { batches } = await readAll("polygons_verr", { vertexErr: true });
  const merged = batches[batches.length - 1]!;
  const counts: number[] = [];
  for (const zoom of [18, 14, 12, 10, 8]) {
    const qMin = qMinForZoom(zoom, 1);
    const out = simplifyBatch(merged, qMin);
    counts.push(out.x.length);
    // Every surviving ring is still closed: first vertex == last vertex. deck.gl draws a
    // sliver rather than a polygon otherwise, which is the failure this guards.
    const inner = out.offsets[out.offsets.length - 1]!;
    for (let l = 0; l < inner.length - 1; l++) {
      const from = inner[l]!;
      const to = inner[l + 1]!;
      assert.ok(to - from >= 4, `z${zoom}: ring ${l} kept ${to - from} vertices`);
      assert.equal(out.x[from], out.x[to - 1], `z${zoom}: ring ${l} closed (x)`);
      assert.equal(out.y[from], out.y[to - 1], `z${zoom}: ring ${l} closed (y)`);
    }
  }
  for (let i = 1; i < counts.length; i++) {
    assert.ok(counts[i]! <= counts[i - 1]!, `zooming out never adds vertices: ${counts.join(" -> ")}`);
  }
  assert.ok(counts[counts.length - 1]! < counts[0]!, `thinning did something: ${counts.join(" -> ")}`);
});

verrTest("simplifyBatch over a real LineString artifact keeps every feature, thins every line", async () => {
  const { batches } = await readAll("lines_verr", { vertexErr: true });
  const batch = batches[batches.length - 1]!;
  const before = batch.x.length;
  const out = simplifyBatch(batch, qMinForZoom(10, 1));
  assert.equal(out.lodLevel.length, batch.lodLevel.length, "a line is never dropped entirely");
  assert.ok(out.x.length < before, `thinned ${before} -> ${out.x.length}`);
  const inner = out.offsets[0]!;
  for (let l = 0; l < inner.length - 1; l++) {
    assert.ok(inner[l + 1]! - inner[l]! >= 2, `line ${l} keeps at least both ends`);
  }
});

// ---- both optional columns at once ----------------------------------------------------

verrTest("the vertex_err span sits right after lod_level's, ahead of the geometry", () => {
  // `polygons_verr_lod` carries both opt-in columns. Their chunk order inside a row group is
  // `lod_level, vertex_err, geometry` -- so `vertex_err` is still immediately before the
  // geometry (the writer asserts that per row group).
  const manifest = readManifestFile("polygons_verr_lod");
  for (const layer of manifest.layers) {
    for (let group = 0; group < layer.rowGroupCount; group++) {
      const geom = geometrySpan(layer, group);
      const verr = vertexErrSpan(layer, group)!;
      assert.equal(verr[1], geom[0], `rg ${group}: still adjacent with lod_level present`);
    }
  }
});

verrTest("an artifact with both optional columns decodes both, with either footer, identically", async () => {
  const viaManifest = await readAll("polygons_verr_lod", { vertexErr: true });
  const viaFooter = await readAll("polygons_verr_lod", { vertexErr: true, fileFooter: true });
  assert.equal(viaManifest.stats.source, "manifest");
  assert.equal(viaManifest.stats.footerBytes, 0);
  assert.equal(viaFooter.stats.source, "footer");
  // `lodLevel` compares equal too: both fill it from the level asked for, never from the
  // column (`lod-column-optional.test.ts`).
  assertSameReads("polygons_verr_lod", viaManifest.batches, viaFooter.batches);
  for (const batch of [...viaManifest.batches, ...viaFooter.batches]) {
    assert.ok(batch.vertexErr !== undefined);
    assert.equal(batch.attributes, undefined, "neither optional column becomes an attribute");
  }
});

verrTest("naming vertex_err among the attribute `columns` yields the column, not an attribute", async () => {
  // The dedup case: `vertex_err` is not a per-FEATURE value, so it cannot be an attribute
  // (`buildRecordBatch` would refuse the nested list anyway). Asking for it by name reaches
  // `vertexErr`, the batch carries no attribute of that name -- and, the manifest's footer
  // carrying the column, it costs no footer read.
  const { ready, batches } = await readAll("polygons_verr", { vertexErr: true, columns: ["vertex_err"] });
  assert.equal(ready.source, "manifest");
  const batch = batches[0]!;
  assert.ok(batch.vertexErr !== undefined);
  assert.equal(batch.vertexErr!.length, batch.x.length);
  assert.equal(batch.attributes, undefined, "not carried twice, and not as a per-feature value");
});
