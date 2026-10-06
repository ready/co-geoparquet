/**
 * `vertex_err.feature_cap` and `level_codes` -- the reader half of a `--selector stroke`
 * build.
 *
 * With `feature_cap: true` every feature's codes are capped at its own importance code, so
 * a line's MAX code is its importance and a threshold above it leaves none of its vertices.
 * Two reader behaviours follow, and both are pinned here:
 *
 *   - `simplifyBatch` HIDES such a line (zero vertices) when every code is below
 *     `qHide = min(qMin, level_codes[0][0])`, instead of flooring it at its two ends --
 *     never on layer 0, never on a ring, never without the header saying so;
 *   - `planView` stops climbing at the first layer whose `level_codes[L][1] < qMin`, with
 *     the row budget still free to stop it earlier.
 *
 * Synthetic batches and manifests for the rules; `viewer/data/la-lines-stroke` (gitignored,
 * so those tests SKIP when absent) for the claim that a real artifact has the shape the
 * rules assume.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { simplifyBatch } from "../src/geoarrow.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import { decodeManifest, featureCapGuard, levelCodes, readableVertexErr } from "../src/manifest.js";
import type { Manifest, ManifestFieldArray, ManifestHeader, ManifestLayer } from "../src/manifest.js";
import { planView } from "../src/query.js";
import { buildRowGroupBatch } from "../src/view-plan.js";
import { createHyparquetFetcher } from "../src/hyparquet.js";
import type { FetchLike } from "../src/buffer.js";
import { parquetMetadataAsync } from "hyparquet";

function offsetsOf(sizes: readonly number[]): Int32Array {
  const out = new Int32Array(sizes.length + 1);
  for (let i = 0; i < sizes.length; i++) out[i + 1] = out[i]! + sizes[i]!;
  return out;
}

/** A LineString batch: one feature per entry of `codes`, its vertices coded as given. */
function lines(codes: readonly (readonly number[])[]): FeatureBatch {
  const errs = codes.flat();
  return {
    lodLevel: new Uint8Array(codes.length),
    x: Float64Array.from(errs, (_, i) => i),
    y: Float64Array.from(errs, (_, i) => -i),
    offsets: [offsetsOf(codes.map((c) => c.length))],
    vertexErr: Uint8Array.from(errs),
  };
}

function sizes(batch: FeatureBatch): number[] {
  const inner = batch.offsets[batch.offsets.length - 1]!;
  return Array.from({ length: inner.length - 1 }, (_, i) => inner[i + 1]! - inner[i]!);
}

// ---- manifest: levelCodes / featureCapGuard -------------------------------------------

const VERR = { encoding: "log2x8", units: "grid", feature_cap: true } as const;
const CODES: [number, number][] = [[135, 157], [118, 134], [94, 117], [11, 93]];

function numberField(values: number[]): ManifestFieldArray {
  return { representation: "number", values: Float64Array.from(values) };
}

/** `n` layers, each one row group covering the whole curve with `rows[L]` rows. */
function synthetic(header: Partial<ManifestHeader>, rows: readonly number[]): Manifest {
  const layers: ManifestLayer[] = rows.map((r) => ({
    rowGroupCount: 1,
    hilbertStart: BigInt64Array.from([0n, 2n ** 62n]),
    fields: new Map([["row_count", numberField([r])]]),
  }));
  return { magic: "GPQM3", header: { fields: ["row_count"], ...header }, layers };
}

test("levelCodes / featureCapGuard: a well-formed stroke header", () => {
  const m = synthetic({ vertex_err: VERR, level_codes: CODES }, [1, 1, 1, 1]);
  assert.deepEqual(levelCodes(m), CODES);
  assert.equal(featureCapGuard(m), 135);
});

test("levelCodes: anything malformed is ignored (undefined), never thrown", () => {
  const bad: unknown[] = [
    undefined, null, "x", {}, [],
    CODES.slice(0, 3),                                   // not one pair per layer
    [[135, 157], [118, 134], [94, 117], [11]],           // short pair
    [[135, 157], [118, 134], [94, 117], [93, 11]],       // min > max
    [[135, 157], [118, 134], [94, 117], [11, 256]],      // past the code range
    [[135, 157], [118, 134.5], [94, 117], [11, 93]],     // not an integer
    [[135, 157], [118, 160], [94, 117], [11, 93]],       // a finer layer's max rises
  ];
  for (const level_codes of bad) {
    const m = synthetic({ vertex_err: VERR, level_codes } as Partial<ManifestHeader>, [1, 1, 1, 1]);
    assert.equal(levelCodes(m), undefined, JSON.stringify(level_codes));
    assert.equal(featureCapGuard(m), undefined, JSON.stringify(level_codes));
  }
});

test("levelCodes / featureCapGuard: need a readable vertex_err; the guard needs feature_cap", () => {
  const rows = [1, 1, 1, 1];
  // No vertex_err, or one this reader cannot decode: the codes are on that column's scale.
  assert.equal(levelCodes(synthetic({ level_codes: CODES }, rows)), undefined);
  const future = synthetic({ vertex_err: { encoding: "log4x16", feature_cap: true }, level_codes: CODES }, rows);
  assert.equal(readableVertexErr(future.header), false);
  assert.equal(levelCodes(future), undefined);
  assert.equal(featureCapGuard(future), undefined);
  // Codes without feature_cap: usable by the planner, but no line is ever hidden.
  const uncapped = synthetic({ vertex_err: { encoding: "log2x8" }, level_codes: CODES }, rows);
  assert.deepEqual(levelCodes(uncapped), CODES);
  assert.equal(featureCapGuard(uncapped), undefined);
  // feature_cap without level_codes: no guard, so no hiding either.
  assert.equal(featureCapGuard(synthetic({ vertex_err: VERR }, rows)), undefined);
});

// ---- simplifyBatch: hiding -------------------------------------------------------------

test("simplifyBatch: a feature-capped line below qHide is hidden, at or above it is floored", () => {
  // Each line's max is its stroke code (ends included); interiors are capped below it.
  const batch = lines([
    [50, 10, 30, 50],   // importance 50
    [60, 5, 60],        // importance 60
    [70, 20, 70, 70],   // importance 70
  ]);
  // qMin 60, guard 135 -> qHide 60: only the 50 line goes; the 60 line is AT qHide and keeps
  // both ends; the 70 line keeps everything >= 60.
  const out = simplifyBatch(batch, 60, "lines", 135);
  assert.deepEqual(sizes(out), [0, 2, 3]);
  assert.deepEqual(Array.from(out.vertexErr!), [60, 60, 70, 70, 70]);
  // Rows are untouched: a hidden line is an empty list, not a missing feature.
  assert.equal(out.lodLevel, batch.lodLevel);
  // Without a guard (any non-feature_cap artifact) nothing is hidden: the old floor of 2.
  assert.deepEqual(sizes(simplifyBatch(batch, 60, "lines")), [2, 2, 3]);
});

test("simplifyBatch: qHide is capped by the guard, so layer-0 features are never hidden", () => {
  // Guard 135 (layer 0's lowest code). At qMin 200 everything is below the threshold, but
  // only lines below 135 are hidden; a 135 line is floored at its ends.
  const batch = lines([[135, 1, 2, 135], [134, 1, 134], [157, 3, 157]]);
  const out = simplifyBatch(batch, 200, "lines", 135);
  assert.deepEqual(sizes(out), [2, 0, 2]);
  assert.ok(out.x.length > 0, "the coarsest level can never go blank");
});

test("simplifyBatch: rings ignore the guard entirely", () => {
  // One square polygon whose codes are all well below the threshold.
  const ring: FeatureBatch = {
    lodLevel: new Uint8Array(1),
    x: Float64Array.from([0, 1, 1, 0, 0, 0.5]),
    y: Float64Array.from([0, 0, 1, 1, 0.5, 0]),
    offsets: [offsetsOf([1]), offsetsOf([6])],
    vertexErr: Uint8Array.from([10, 9, 8, 7, 6, 10]),
  };
  for (const lists of [undefined, "rings"] as const) {
    const out = simplifyBatch(ring, 100, lists, 135);
    assert.deepEqual(sizes(out), [4], `lists=${lists}: minimal closed quad, not hidden`);
  }
});

test("simplifyBatch: hiding a MultiLineString part leaves its siblings and the feature", () => {
  const batch: FeatureBatch = {
    lodLevel: new Uint8Array(1),
    x: Float64Array.from([0, 1, 2, 3, 4]),
    y: Float64Array.from([0, 1, 2, 3, 4]),
    offsets: [offsetsOf([2]), offsetsOf([2, 3])],
    vertexErr: Uint8Array.from([40, 40, 90, 10, 90]),
  };
  const out = simplifyBatch(batch, 60, "lines", 135);
  assert.deepEqual(sizes(out), [0, 2]);
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 2], "the feature still has both parts");
});

test("buildRowGroupBatch: a hidden line builds a valid Arrow batch with an empty path", () => {
  const batch = lines([[50, 10, 50], [90, 90]]);
  const built = buildRowGroupBatch(1, 0, batch, undefined, { qMin: 60, lists: "lines", hideGuard: 135 });
  assert.equal(built.rows, 2);
  assert.equal(built.verticesDrawn, 2);
  const geometry = built.batch.getChild("geometry")!;
  assert.equal(geometry.length, 2);
  assert.equal(geometry.get(0)!.length, 0, "hidden line: zero vertices");
  assert.equal(geometry.get(1)!.length, 2);
});

test("simplifyBatch with a guard: thinning at q then q' >= q equals thinning at q' directly", () => {
  let seed = 20261006;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  /** The writer's feature_cap shape: DP codes (ends 255) capped at a per-line stroke code. */
  const build = (): FeatureBatch => {
    const codes: number[][] = [];
    for (let f = 0; f < 40; f++) {
      const stroke = Math.floor(rnd() * 200);
      const n = 2 + Math.floor(rnd() * 10);
      codes.push(Array.from({ length: n }, (_, v) =>
        Math.min(v === 0 || v === n - 1 ? 255 : Math.floor(rnd() * 255), stroke)));
    }
    return lines(codes);
  };
  let hidden = 0;
  for (let trial = 0; trial < 12; trial++) {
    const batch = build();
    for (const guard of [0, 60, 135, 255]) {
      for (const [q, qq] of [[20, 60], [1, 1], [60, 200], [10, 254], [100, 100], [5, 255], [50, 140]] as const) {
        const twoStep = simplifyBatch(simplifyBatch(batch, q, "lines", guard), qq, "lines", guard);
        const direct = simplifyBatch(batch, qq, "lines", guard);
        const why = `trial ${trial} guard ${guard}: q=${q} then q'=${qq}`;
        assert.deepEqual(Array.from(twoStep.x), Array.from(direct.x), `${why}: x`);
        assert.deepEqual(Array.from(twoStep.vertexErr ?? []), Array.from(direct.vertexErr ?? []), `${why}: err`);
        assert.deepEqual(Array.from(twoStep.offsets[0]!), Array.from(direct.offsets[0]!), `${why}: offsets`);
        hidden += sizes(direct).filter((s) => s === 0).length;
      }
    }
  }
  assert.ok(hidden > 0, "hiding was never exercised, so this proved nothing about it");
});

// ---- planView: the code plan ------------------------------------------------------------

const WORLD = [-179, -85, 179, 85] as const;

test("planView: with level_codes, a layer is planned only if its max code reaches qMin", () => {
  const m = synthetic({ vertex_err: VERR, level_codes: CODES }, [10, 10, 10, 10]);
  const levels = (qMin: number, budget = 1e9): number[] =>
    planView(m, WORLD, budget, { qMin }).picked.map((p) => p.level);
  assert.deepEqual(levels(0), [0, 1, 2, 3], "not thinning: budget alone");
  assert.deepEqual(levels(93), [0, 1, 2, 3], "layer 3's max is 93: AT qMin is kept");
  assert.deepEqual(levels(94), [0, 1, 2]);
  assert.deepEqual(levels(134), [0, 1]);
  assert.deepEqual(levels(135), [0], "layer 0 is always planned");
  assert.deepEqual(levels(255), [0]);
  // The coarser of the two: the budget may stop the climb earlier, never later.
  assert.deepEqual(levels(50, 25), [0, 1], "budget is coarser than the code plan");
  assert.deepEqual(levels(120, 25), [0, 1], "both stop at layer 1");
  assert.deepEqual(levels(120, 15), [0], "budget wins");
});

test("planView: without (usable) level_codes, qMin changes nothing", () => {
  for (const header of [
    {},
    { vertex_err: { encoding: "log2x8" } },
    { vertex_err: VERR },
    { vertex_err: VERR, level_codes: [[1, 2]] },
    { vertex_err: { encoding: "unknown", feature_cap: true }, level_codes: CODES },
  ]) {
    const m = synthetic(header as Partial<ManifestHeader>, [10, 10, 10, 10]);
    for (const budget of [1e9, 25]) {
      assert.deepEqual(
        planView(m, WORLD, budget, { qMin: 200 }), planView(m, WORLD, budget),
        `${JSON.stringify(header)} @ ${budget}`);
    }
  }
});

// ---- the real artifact -------------------------------------------------------------------

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");
const STROKE = "la-lines-stroke";
const skip = [`${STROKE}.gpqm`, `${STROKE}.parquet`, "la-lines-length.gpqm"]
  .every((f) => existsSync(path.join(DATA, f)))
  ? undefined
  : "needs viewer/data/la-lines-{stroke,length}.{gpqm,parquet} -- build them with " +
    "`co-geoparquet build --selector stroke --vertex-err` (and `--selector length`)";

function readManifestFile(name: string): Manifest {
  let bytes = readFileSync(path.join(DATA, `${name}.gpqm`));
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = gunzipSync(bytes);
  return decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

function fileServer(filePath: string): FetchLike {
  const fd = openSync(filePath, "r");
  const size = statSync(filePath).size;
  return (_url, init = {}) => {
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
    const m = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.["Range"] ?? "");
    if (!m) return respond(416, {});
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
}

test("la-lines-stroke: the header decodes to a guard and a code plan; la-lines-length to neither", { skip }, () => {
  const stroke = readManifestFile(STROKE);
  const codes = levelCodes(stroke);
  assert.ok(codes !== undefined && codes.length === stroke.layers.length);
  assert.equal(featureCapGuard(stroke), codes[0]![0]);
  const length = readManifestFile("la-lines-length");
  assert.equal(levelCodes(length), undefined);
  assert.equal(featureCapGuard(length), undefined);
  // A whole-artifact view thinned past layer 1's top code plans layer 0 alone, however big
  // the budget; the length artifact's plan does not move with qMin at all.
  const bbox = stroke.header.bbox as unknown as readonly [number, number, number, number];
  assert.deepEqual(
    planView(stroke, bbox, 1e9, { qMin: codes[1]![1] + 1 }).picked.map((p) => p.level), [0]);
  assert.deepEqual(planView(length, bbox, 1e9, { qMin: 200 }), planView(length, bbox, 1e9));
});

/** The `vertex_err` leaf's repetition in the file's own footer. The footer-free reader
 *  synthesizes it as REQUIRED (`hyparquet.ts`'s `synthesizeVertexErrSubtree`); a file that
 *  wrote it OPTIONAL decodes as garbage on that path, so that is a writer bug to report
 *  rather than something this test can assert through. */
async function vertexErrLeafRepetition(file: string): Promise<string | undefined> {
  const fd = openSync(file, "r");
  const byteLength = statSync(file).size;
  const metadata = await parquetMetadataAsync({
    byteLength,
    slice: (start: number, end = byteLength) => {
      const buf = Buffer.allocUnsafe(end - start);
      readSync(fd, buf, 0, buf.length, start);
      return new Uint8Array(buf).buffer;
    },
  });
  const i = metadata.schema.findIndex((e) => e.name === "vertex_err");
  return i < 0 ? undefined : metadata.schema[i + 2]?.repetition_type;
}

test("la-lines-stroke: every feature's max code lies in its layer's level_codes range", { skip }, async (t) => {
  const leaf = await vertexErrLeafRepetition(path.join(DATA, `${STROKE}.parquet`));
  if (leaf !== "REQUIRED") {
    t.skip(`${STROKE}.parquet writes vertex_err's element as ${leaf}, not REQUIRED -- ` +
      "rebuild it with a writer whose capped column keeps the non-nullable element type");
    return;
  }
  const manifest = readManifestFile(STROKE);
  const codes = levelCodes(manifest)!;
  const fetcher = createHyparquetFetcher({
    parquetUrl: `https://host/${STROKE}.parquet`,
    manifest,
    vertexErr: true,
    fetchImpl: fileServer(path.join(DATA, `${STROKE}.parquet`)),
  });
  await fetcher.ready;
  for (const [L, layer] of manifest.layers.entries()) {
    const rowStart = layer.fields.get("row_start")!;
    const rowCount = layer.fields.get("row_count")!;
    // First and last row group of each layer: enough to catch a misnumbered ladder.
    for (const i of new Set([0, layer.rowGroupCount - 1])) {
      const start = Number(rowStart.values[i]!);
      const batch = await fetcher.fetchRowGroup({ level: L, start, end: start + Number(rowCount.values[i]!) });
      const err = batch.vertexErr!;
      const inner = batch.offsets[0]!;
      for (let f = 0; f < inner.length - 1; f++) {
        let max = 0;
        for (let v = inner[f]!; v < inner[f + 1]!; v++) max = Math.max(max, err[v]!);
        assert.ok(max >= codes[L]![0] && max <= codes[L]![1],
          `layer ${L} rg ${i} feature ${f}: max code ${max} outside ${JSON.stringify(codes[L])}`);
      }
      // And the reader's rule on it, at maximum thinning: a feature is hidden exactly when
      // its importance is below layer 0's floor -- so nothing in layer 0 ever is. (Adjacent
      // layers may share a boundary code, so "layer > 0" alone does not decide it.)
      const guard = codes[0]![0];
      const thinned = simplifyBatch(batch, 255, "lines", guard);
      const out = sizes(thinned);
      for (let f = 0; f < inner.length - 1; f++) {
        let max = 0;
        for (let v = inner[f]!; v < inner[f + 1]!; v++) max = Math.max(max, err[v]!);
        assert.equal(out[f] === 0, max < guard, `layer ${L} rg ${i} feature ${f}: code ${max}`);
      }
    }
  }
});
