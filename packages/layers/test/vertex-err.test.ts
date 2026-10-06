/**
 * Reading the optional `vertex_err` column -- footer-free, over real artifacts.
 *
 * `vertex_err: list<uint8>` is written immediately BEFORE `geometry`, so its chunk ends
 * exactly where the geometry span begins and one range fetches both
 * (docs/FORMAT.md's "`vertex_err`": `[byte_offset_geom - byte_length_verr,
 * byte_offset_geom + byte_length_geom)`). The manifest declares its presence twice -- the
 * header key `vertex_err` and the per-row-group `byte_length_verr` array -- and declares
 * its SCHEMA nowhere: `parquet_schema` is the geometry subtree alone, deliberately, so
 * that ~300 bytes does not grow with every optional column.
 *
 * That is the one thing this file really has to prove. hyparquet needs a schema subtree to
 * assemble a `list<uint8>`, so the reader synthesizes one -- and a synthesized subtree that
 * differs from the file's own in a repetition type or a converted type does not produce
 * approximate values, it produces a decode failure or silent nonsense. So the synthesized
 * elements are compared ELEMENT BY ELEMENT against the real footer's, and the decoded
 * values against the same file read through the footer.
 *
 * The artifacts come from `test/support/gen_verr.py` (see the module docstring in
 * `footer-free.test.ts` for why `viewer/data` is where the real-file tests look):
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
import { existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { parquetMetadataAsync } from "hyparquet";
import type { ColumnMetaData, FileMetaData, SchemaElement } from "hyparquet";

import { createHyparquetFetcher, planManifestGeometry } from "../src/hyparquet.js";
import { decodeManifest, geometrySpan, vertexErrSpan } from "../src/manifest.js";
import type { Manifest } from "../src/manifest.js";
import { qMinForZoom, simplifyBatch, VERTEX_ERR_KEEP } from "../src/geoarrow.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import type { FetchLike } from "../src/buffer.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");

/** The same file-backed `fetch` shim the other real-artifact tests use, recording every
 *  range so bytes and requests can be counted. */
function fileServer(filePath: string) {
  const fd = openSync(filePath, "r");
  const size = statSync(filePath).size;
  const ranges: [number, number][] = [];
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
    if (!m) return respond(416, {});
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

function readManifestFile(name: string): Manifest {
  const bytes = gunzipSync(readFileSync(path.join(DATA, `${name}.gpqm`)));
  return decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

async function footerOf(name: string): Promise<FileMetaData> {
  const buf = readFileSync(path.join(DATA, `${name}.parquet`));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return parquetMetadataAsync({ byteLength: ab.byteLength, slice: (a, b) => ab.slice(a, b) });
}

/** Size in elements of the depth-first subtree rooted at `i`. */
function subtreeSize(schema: readonly SchemaElement[], i: number): number {
  const children = schema[i]?.num_children ?? 0;
  let size = 1;
  for (let c = 0; c < children; c++) size += subtreeSize(schema, i + size);
  return size;
}

/** One top-level column's subtree of a real footer's schema, without the root. */
function footerSubtree(schema: readonly SchemaElement[], column: string): SchemaElement[] {
  let at = 1;
  for (let c = 0; c < (schema[0]?.num_children ?? 0); c++) {
    const size = subtreeSize(schema, at);
    if (schema[at]?.name === column) return schema.slice(at, at + size);
    at += size;
  }
  throw new Error(`no top-level column "${column}" in this footer`);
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

// ---- the synthesized schema -----------------------------------------------------------

verrTest("planManifestGeometry: the synthesized vertex_err subtree IS the footer's, element for element", async () => {
  for (const { name } of VERR_ARTIFACTS) {
    const manifest = readManifestFile(name);
    const footer = await footerOf(name);
    // `parquet_schema` carries the geometry subtree ALONE -- the premise of the whole
    // exercise. If a future writer starts including `vertex_err`, this assertion is the
    // one that says so, and the synthesis below becomes redundant rather than wrong.
    assert.ok(
      !manifest.header.parquet_schema!.some((e) => e.name === "vertex_err"),
      `${name}: the manifest does not declare the vertex_err subtree`,
    );

    const result = planManifestGeometry(manifest, { vertexErr: true });
    assert.equal(result.kind, "manifest", name);
    if (result.kind !== "manifest") continue;
    assert.equal(result.plan.vertexErrColumn, "vertex_err", `${name}: the column is planned`);

    const want = footerSubtree(footer.schema, "vertex_err");
    // The subtree sits FIRST in the synthesized schema (after the root), because that is
    // where it sits in the file -- the chunk order inside a row group follows schema order,
    // and `splitGeometrySpan` walks the leaves in file order.
    const got: SchemaElement[] = result.plan.metadata.schema.slice(1, 1 + want.length);
    assert.equal(got.length, want.length, `${name}: subtree element count`);
    for (let i = 0; i < want.length; i++) {
      const w = want[i]!;
      const g = got[i]!;
      assert.equal(g.name, w.name, `${name}: element ${i} name`);
      assert.equal(g.repetition_type, w.repetition_type, `${name}: element ${i} repetition_type`);
      assert.equal(g.num_children ?? 0, w.num_children ?? 0, `${name}: element ${i} num_children`);
      assert.equal(g.type, w.type, `${name}: element ${i} physical type`);
      assert.equal(g.converted_type, w.converted_type, `${name}: element ${i} converted_type`);
      assert.deepEqual(g.logical_type, w.logical_type, `${name}: element ${i} logical_type`);
    }
    // The root has to count BOTH columns, or hyparquet's `getSchemaPath` never finds the
    // second one and `parquetRead` rejects the requested column name outright.
    assert.equal(result.plan.metadata.schema[0]!.num_children, 2, `${name}: root num_children`);
  }
});

verrTest("planManifestGeometry: the vertex_err leaf's chunk metadata matches the footer's", async () => {
  const manifest = readManifestFile("polygons_verr");
  const footer = await footerOf("polygons_verr");
  const result = planManifestGeometry(manifest, { vertexErr: true });
  assert.equal(result.kind, "manifest");
  if (result.kind !== "manifest") return;
  // Every row group: the leaf's path, physical type, codec and `num_values` all come from
  // somewhere other than the footer, and each one is an input to the page decoder.
  for (let i = 0; i < footer.row_groups.length; i++) {
    const want: ColumnMetaData = footer.row_groups[i]!.columns
      .find((c) => c.meta_data?.path_in_schema[0] === "vertex_err")!.meta_data!;
    const got: ColumnMetaData = result.plan.metadata.row_groups[i]!.columns[0]!.meta_data!;
    assert.deepEqual(got.path_in_schema, want.path_in_schema, `rg ${i} path`);
    assert.equal(got.type, want.type, `rg ${i} physical type`);
    assert.equal(got.codec, want.codec, `rg ${i} codec`);
    // On a GeoArrow artifact the manifest's `num_values` is the geometry leaf's value count,
    // which IS the vertex count, which IS the vertex_err leaf's value count -- so no extra
    // per-row-group array has to be written for it.
    assert.equal(got.num_values, want.num_values, `rg ${i} num_values`);
  }
});

verrTest("planManifestGeometry: each row group's span widens to cover the vertex_err chunk", () => {
  const manifest = readManifestFile("polygons_verr");
  const without = planManifestGeometry(manifest);
  const withVerr = planManifestGeometry(manifest, { vertexErr: true });
  assert.equal(without.kind, "manifest");
  assert.equal(withVerr.kind, "manifest");
  if (without.kind !== "manifest" || withVerr.kind !== "manifest") return;
  assert.equal(without.plan.vertexErrColumn, null, "not asked for, not planned");
  assert.equal(without.plan.leafCount, 2, "x and y");
  assert.equal(withVerr.plan.leafCount, 3, "vertex_err, x, y");

  const bytes = (spans: readonly { start: number; end: number }[]): number =>
    spans.reduce((a, s) => a + (s.end - s.start), 0);
  const extra = bytes(withVerr.plan.spans) - bytes(without.plan.spans);
  assert.ok(extra > 0, "the widened spans fetch strictly more");
  // Exactly the declared `byte_length_verr` total, not a byte more: the two chunks are
  // adjacent, so widening costs the column's own size and no padding.
  let declared = 0;
  for (const layer of manifest.layers) {
    for (let group = 0; group < layer.rowGroupCount; group++) {
      const verr = vertexErrSpan(layer, group)!;
      declared += verr[1] - verr[0];
    }
  }
  assert.equal(extra, declared);
});

verrTest("planManifestGeometry: a manifest with no vertex_err header key plans none, and still reads geometry", () => {
  // `polygons_noverr` is the same 300 polygons built WITHOUT the column, and is manifest
  // layout 0.2 -- which `viewer/data/polygons.gpqm` (0.1) could not test, since it falls
  // back to the footer for having no `parquet_schema` at all.
  const manifest = readManifestFile("polygons_noverr");
  assert.equal(manifest.header.vertex_err, undefined);
  const result = planManifestGeometry(manifest, { vertexErr: true });
  // Asking for a column the artifact does not have is a NO-OP, not a fallback: geometry is
  // still read footer-free, and thinning becomes the documented identity. Falling back to the
  // footer here would make `simplify` (on by default) cost every artifact its footer read.
  assert.equal(result.kind, "manifest", "no footer fallback for an absent optional column");
  if (result.kind !== "manifest") return;
  assert.equal(result.plan.vertexErrColumn, null);
  assert.equal(result.plan.leafCount, 2);
});

verrTest("planManifestGeometry: an unrecognised vertex_err encoding is not decoded", () => {
  // FORMAT.md: "A reader that does not recognise the `encoding` string must not interpret
  // the column." Better to draw un-thinned geometry than to threshold values whose scale
  // this reader is guessing at.
  const manifest = readManifestFile("polygons_verr");
  const header = { ...manifest.header, vertex_err: { encoding: "log2x16", units: "grid" } };
  const result = planManifestGeometry({ ...manifest, header }, { vertexErr: true });
  assert.equal(result.kind, "manifest");
  if (result.kind !== "manifest") return;
  assert.equal(result.plan.vertexErrColumn, null);
});

// ---- the decoded values ---------------------------------------------------------------

/** Every row group of `name`, read through the fetcher in file order -- one call per row
 *  group, which is what `streamViewPlan` does. */
async function readAll(
  name: string,
  options: {
    readonly vertexErr?: boolean;
    readonly manifest?: Manifest | null;
    /** Attribute columns, which force the FOOTER path (only the footer says where an
     *  attribute's chunks are) while leaving the manifest in hand -- the one way to reach
     *  that path with a manifest, now that the footer path reads `vertex_err` only when the
     *  manifest declares it. */
    readonly columns?: readonly string[];
  } = {},
) {
  const manifest = options.manifest === null ? undefined : options.manifest ?? readManifestFile(name);
  const server = fileServer(path.join(DATA, `${name}.parquet`));
  const fetcher = createHyparquetFetcher({
    parquetUrl: `https://host/${name}.parquet`,
    ...(manifest === undefined ? {} : { manifest }),
    ...(options.vertexErr === undefined ? {} : { vertexErr: options.vertexErr }),
    ...(options.columns === undefined ? {} : { columns: options.columns }),
    fetchImpl: server.impl,
  });
  const ready = await fetcher.ready;
  const batches: FeatureBatch[] = [];
  let start = 0;
  for (const rows of ready.rowGroupRows) {
    batches.push(await fetcher.fetchRowGroup({ level: 0, start, end: start + rows }));
    start += rows;
  }
  return { batches, ready, stats: fetcher.stats, ranges: server.ranges };
}

verrTest("the footer-free read decodes vertex_err aligned one-to-one with x/y", async () => {
  for (const { name, depth } of VERR_ARTIFACTS) {
    const { batches, stats } = await readAll(name, { vertexErr: true });
    assert.equal(stats().source, "manifest", `${name}: no footer was read`);
    assert.equal(stats().footerBytes, 0, `${name}: zero footer bytes`);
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

verrTest("the footer-free vertex_err values equal the footer path's, byte for byte", async () => {
  // The only assertion that really proves the synthesized subtree: the same bytes, decoded
  // two ways, must produce identical arrays.
  //
  // The footer path is reached here by asking for an attribute column -- only the footer
  // says where an attribute's chunks are -- rather than by withholding the manifest, which
  // is how this test used to do it. Withholding it no longer reads the column at all: the
  // decision is the MANIFEST HEADER's alone (see the "manifest-driven only" tests below),
  // so a read with no manifest has nothing to authorise it. `vertex_err` names itself as
  // the attribute column purely because it is a column this fixture certainly has; it
  // dedups into the geometry read rather than becoming an attribute (asserted separately).
  for (const { name } of VERR_ARTIFACTS) {
    const free = await readAll(name, { vertexErr: true });
    const viaFooter = await readAll(name, { vertexErr: true, columns: ["vertex_err"] });
    assert.equal(free.stats().source, "manifest");
    assert.equal(viaFooter.stats().source, "footer");
    assert.equal(free.batches.length, viaFooter.batches.length, `${name}: row group count`);
    for (let i = 0; i < free.batches.length; i++) {
      const a = free.batches[i]!;
      const b = viaFooter.batches[i]!;
      assert.deepEqual(Array.from(a.vertexErr!), Array.from(b.vertexErr!), `${name}: rg ${i} vertexErr`);
      assert.deepEqual(Array.from(a.x), Array.from(b.x), `${name}: rg ${i} x`);
      assert.deepEqual(Array.from(a.y), Array.from(b.y), `${name}: rg ${i} y`);
      for (let level = 0; level < a.offsets.length; level++) {
        assert.deepEqual(
          Array.from(a.offsets[level]!), Array.from(b.offsets[level]!),
          `${name}: rg ${i} offsets[${level}]`,
        );
      }
    }
  }
});

verrTest("not asking for vertex_err reads the geometry alone, and decodes it identically", async () => {
  const withVerr = await readAll("polygons_verr", { vertexErr: true });
  const without = await readAll("polygons_verr", { vertexErr: false });
  for (const batch of without.batches) {
    assert.equal(batch.vertexErr, undefined, "no column asked for, none carried");
  }
  // The geometry is identical either way -- the widened span is a superset, so the extra
  // bytes cannot perturb what the geometry leaves decode to.
  for (let i = 0; i < without.batches.length; i++) {
    assert.deepEqual(
      Array.from(without.batches[i]!.x), Array.from(withVerr.batches[i]!.x), `rg ${i} x`);
    assert.deepEqual(
      Array.from(without.batches[i]!.y), Array.from(withVerr.batches[i]!.y), `rg ${i} y`);
  }
  // Same request count and same planned span count either way: widening a span neither
  // splits it nor adds one. (The byte DELTA is asserted on the planned spans above rather
  // than on the wire, because these fixtures are under `buffer.ts`'s
  // `DEFAULT_WHOLE_FILE_BYTES` and are therefore held whole -- one request for the file,
  // identical for both reads. The real-artifact byte measurement is in the brief's report.)
  assert.equal(withVerr.stats().requests, without.stats().requests);
  assert.equal(withVerr.stats().coalescedSpans, without.stats().coalescedSpans);
});

verrTest("`ready` reports whether the column is actually being read", async () => {
  const on = await readAll("polygons_verr", { vertexErr: true });
  const off = await readAll("polygons_verr", { vertexErr: false });
  const absent = await readAll("polygons_noverr", { vertexErr: true });
  assert.equal(on.batches[0]!.vertexErr !== undefined, true);
  assert.equal(off.batches[0]!.vertexErr, undefined);
  assert.equal(absent.batches[0]!.vertexErr, undefined, "asking for an absent column is a no-op");
  assert.equal(absent.stats().source, "manifest", "and does not cost a footer read");
  assert.equal(absent.stats().footerBytes, 0);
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
//   * "the file has a column called vertex_err" was the old footer-path test, and it made
//     the answer depend on which of the two read paths a caller happened to be on -- a 0.1
//     manifest read the column and a 0.2 one did not, or vice versa, for the same file.
//
// So: a 0.1 manifest, a manifest with no `vertex_err` key, an unrecognised encoding, or no
// manifest at all -- none of them read the column, on either path, however the Parquet is
// shaped.

verrTest("the footer path does NOT read vertex_err when there is no manifest to declare it", async () => {
  // `manifest: null` is a read with no manifest at all (the footer path's original reason
  // for existing). The file certainly has the column -- the footer-free read above decodes
  // it -- and it is still not read.
  for (const { name } of VERR_ARTIFACTS) {
    const noManifest = await readAll(name, { vertexErr: true, manifest: null });
    assert.equal(noManifest.stats().source, "footer", `${name}: on the footer path`);
    for (const [i, batch] of noManifest.batches.entries()) {
      assert.equal(
        batch.vertexErr, undefined,
        `${name}: rg ${i} carries no vertexErr without a manifest that declares it`);
      assert.ok(batch.x.length > 0, `${name}: rg ${i} still decodes its geometry`);
    }
  }
});

verrTest("a manifest with no vertex_err header key never reads the column, on either path", async () => {
  // The 0.1 case, and the "another producer's manifest" case, synthesized from a real one
  // by dropping the header key: the Parquet is byte-identical and still has the column.
  const full = readManifestFile("polygons_verr");
  const { vertex_err: _dropped, ...header } = full.header as Record<string, unknown>;
  const stripped = { ...full, header } as Manifest;
  assert.equal(stripped.header.vertex_err, undefined);

  const free = await readAll("polygons_verr", { vertexErr: true, manifest: stripped });
  assert.equal(free.stats().source, "manifest");
  for (const batch of free.batches) assert.equal(batch.vertexErr, undefined);

  const viaFooter = await readAll("polygons_verr", {
    vertexErr: true, manifest: stripped, columns: ["vertex_err"],
  });
  assert.equal(viaFooter.stats().source, "footer");
  for (const batch of viaFooter.batches) assert.equal(batch.vertexErr, undefined);
});

verrTest("an unrecognised vertex_err encoding is not read on the footer path either", async () => {
  // The footer-path twin of the `planManifestGeometry` test above: FORMAT.md's "a reader
  // that does not recognise the `encoding` string must not interpret the column" is a
  // property of the ARTIFACT, so it cannot hold on one read path and not the other.
  const full = readManifestFile("polygons_verr");
  const header = { ...full.header, vertex_err: { encoding: "log2x16", units: "grid" } };
  const viaFooter = await readAll("polygons_verr", {
    vertexErr: true, manifest: { ...full, header }, columns: ["vertex_err"],
  });
  assert.equal(viaFooter.stats().source, "footer");
  for (const batch of viaFooter.batches) assert.equal(batch.vertexErr, undefined);
});

verrTest("a manifest that DOES declare it reads the column on the footer path", async () => {
  // The positive control for the three refusals above -- without it they would all pass on
  // a reader that had simply stopped reading the column.
  const viaFooter = await readAll("polygons_verr", { vertexErr: true, columns: ["vertex_err"] });
  assert.equal(viaFooter.stats().source, "footer");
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

verrTest("the widened span skips lod_level, which sits AHEAD of vertex_err in the row group", () => {
  // `polygons_verr_lod` carries both opt-in columns. Their chunk order inside a row group is
  // `lod_level, vertex_err, geometry` -- so `vertex_err` is still immediately before the
  // geometry (the writer asserts that per row group) and the widened range still fetches
  // exactly two columns' worth, not three. A reader that had assumed "everything before
  // geometry" would over-fetch the LOD column it does not need.
  const manifest = readManifestFile("polygons_verr_lod");
  const result = planManifestGeometry(manifest, { vertexErr: true });
  assert.equal(result.kind, "manifest");
  if (result.kind !== "manifest") return;
  assert.equal(result.plan.leafCount, 3, "vertex_err, x, y -- lod_level is not in the range");
  let declared = 0;
  for (const layer of manifest.layers) {
    for (let group = 0; group < layer.rowGroupCount; group++) {
      const geom = geometrySpan(layer, group);
      const verr = vertexErrSpan(layer, group)!;
      assert.equal(verr[1], geom[0], `rg ${group}: still adjacent with lod_level present`);
      declared += (geom[1] - geom[0]) + (verr[1] - verr[0]);
    }
  }
  const planned = result.plan.spans.reduce((a, s) => a + (s.end - s.start), 0);
  assert.equal(planned, declared, "the spans cover the two columns and nothing else");
});

verrTest("an artifact with both optional columns decodes both, footer-free and via the footer", async () => {
  const free = await readAll("polygons_verr_lod", { vertexErr: true });
  const viaFooter = await readAll("polygons_verr_lod", { vertexErr: true, columns: ["vertex_err"] });
  assert.equal(free.stats().source, "manifest");
  assert.equal(free.stats().footerBytes, 0);
  assert.equal(viaFooter.stats().source, "footer");
  for (let i = 0; i < free.batches.length; i++) {
    const a = free.batches[i]!;
    const b = viaFooter.batches[i]!;
    assert.deepEqual(Array.from(a.vertexErr!), Array.from(b.vertexErr!), `rg ${i} vertexErr`);
    assert.deepEqual(Array.from(a.x), Array.from(b.x), `rg ${i} x`);
    // `lodLevel` is deliberately NOT compared: the footer path reads the real column while
    // the footer-free path fills it from the `level` this helper was called with (0 for
    // every row group here, since it walks the file in row order rather than layer by
    // layer). That equivalence is `lod-column-optional.test.ts`'s subject; what matters
    // here is that adding `vertex_err` to the read changed neither one's geometry.
    assert.equal(a.lodLevel.length, b.lodLevel.length, `rg ${i} row count`);
    assert.equal(a.attributes, undefined, "neither optional column becomes an attribute");
    assert.equal(b.attributes, undefined);
  }
});

verrTest("naming vertex_err among the attribute `columns` yields the column, not an attribute", async () => {
  // The dedup case: `vertex_err` is not a per-FEATURE value, so it cannot be an attribute
  // (`buildRecordBatch` would refuse the nested list anyway). Asking for it by name reaches
  // `vertexErr`, and the batch carries no attribute of that name.
  const server = fileServer(path.join(DATA, "polygons_verr.parquet"));
  const fetcher = createHyparquetFetcher({
    parquetUrl: "https://host/polygons_verr.parquet",
    manifest: readManifestFile("polygons_verr"),
    columns: ["vertex_err"],
    vertexErr: true,
    fetchImpl: server.impl,
  });
  const ready = await fetcher.ready;
  // Attribute columns force the footer path -- only the footer says where an attribute's
  // chunks are -- so this is also the check that the two do not collide there.
  assert.equal(ready.source, "footer");
  const batch = await fetcher.fetchRowGroup({ level: 0, start: 0, end: ready.rowGroupRows[0]! });
  assert.ok(batch.vertexErr !== undefined);
  assert.equal(batch.vertexErr!.length, batch.x.length);
  assert.equal(batch.attributes, undefined, "not carried twice, and not as a per-feature value");
});
