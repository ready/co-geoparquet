/**
 * Geometry thinning by zoom: `geoarrow.ts`'s `qMinForZoom` and `simplifyBatch`, plus the
 * `vertexErr` column's ride through `selectLevel` / `concatFeatureBatches`.
 *
 * The `vertex_err` column stores each vertex's Douglas-Peucker deviation, quantised as
 * `q = 255` for "never drop" and `clamp(round(8*log2(1+err_grid)), 0, 254)` otherwise
 * (docs/FORMAT.md's "`vertex_err`" section, which is the wire contract). Because the
 * underlying errors are ancestor-monotone, `{v : q[v] >= t}` is EXACTLY the vertex set
 * Douglas-Peucker would produce at tolerance `t` -- so thinning is a threshold, and the
 * only thing a reader has to get right is the structure: every offsets level rebuilt, no
 * ring torn open, and `lod_level`/attribute rows filtered to match whatever features
 * survived.
 *
 * The invariant that shapes all of it: **thinning never removes a feature.** The LOD ladder
 * decides WHICH features are drawn; `vertex_err` decides HOW MANY vertices each of them
 * keeps. So a ring whose kept set falls below a valid minimum is not dropped -- it collapses
 * to its most important vertices instead (see {@link simplifyBatch}), which is what keeps a
 * whole-artifact view from going blank at a zoom where every footprint is sub-pixel.
 *
 * Hand-built batches rather than a real artifact, deliberately: the cases that matter are
 * the DEGENERATE ones (a ring thinned past a valid minimum, a hole that collapses, a
 * MultiLineString part that shares depth 2 with Polygon), and a real file's vertex errors
 * are whatever the geometry happened to be. `vertex-err.test.ts` covers the real-artifact
 * half.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  concatFeatureBatches,
  qMinForZoom,
  selectLevel,
  simplifyBatch,
  thinningLicensed,
  vertexListKindFor,
  vertexListKindFromTypes,
  VERTEX_ERR_KEEP,
} from "../src/geoarrow.js";
import type { FeatureBatch } from "../src/geoarrow.js";
import { ORDER } from "../src/mercator.js";

/** The reader recipe from docs/FORMAT.md, spelled out here rather than imported, so the
 *  test pins the formula instead of restating the implementation. */
function expectedQMin(zoom: number, pixels: number): number {
  const tGrid = (pixels * 2 ** ORDER) / (256 * 2 ** zoom);
  return Math.min(255, Math.max(0, Math.round(8 * Math.log2(1 + tGrid))));
}

/** Vertex offsets, i.e. the innermost offsets level, for lists of the given sizes. */
function offsetsOf(sizes: readonly number[]): Int32Array {
  const out = new Int32Array(sizes.length + 1);
  for (let i = 0; i < sizes.length; i++) out[i + 1] = out[i]! + sizes[i]!;
  return out;
}

const K = VERTEX_ERR_KEEP;

// ---- qMinForZoom ----------------------------------------------------------------------

test("qMinForZoom: is FORMAT.md's t_grid = pixels * 2^31 / (256 * 2^zoom), quantised", () => {
  for (const zoom of [0, 4, 8, 12, 13, 16, 18, 20, 22]) {
    for (const pixels of [0.5, 1, 2]) {
      assert.equal(qMinForZoom(zoom, pixels), expectedQMin(zoom, pixels), `z${zoom} @ ${pixels}px`);
    }
  }
});

test("qMinForZoom: FORMAT.md's own two worked examples land where it says", () => {
  // "one pixel at z13 is ~1,024 grid units (code ~80), and at z18 ~32 grid units (code ~40)"
  assert.equal(qMinForZoom(13, 1), 80);
  assert.equal(qMinForZoom(18, 1), 40);
});

test("qMinForZoom: whole-world tolerance at zoom 0, near-nothing at deep zoom", () => {
  // A pixel at zoom 0 is 1/256th of the world, which is an enormous tolerance in grid
  // units -- so almost everything below it is droppable.
  assert.equal(qMinForZoom(0, 1), 184);
  // Deep enough that a pixel is a handful of grid cells: only near-collinear vertices go.
  assert.equal(qMinForZoom(20, 1), 25);
  assert.equal(qMinForZoom(26, 1), 1);
  // Past the point where a pixel is finer than the grid itself, nothing is droppable --
  // and the answer must not go negative, which would keep NOTHING rather than everything.
  assert.equal(qMinForZoom(40, 1), 0);
  assert.ok(qMinForZoom(40, 0.5) >= 0);
});

test("qMinForZoom: monotone in zoom and in pixels, and never past the 255 sentinel", () => {
  for (let zoom = 0; zoom <= 30; zoom++) {
    assert.ok(qMinForZoom(zoom, 1) >= qMinForZoom(zoom + 1, 1), `z${zoom} vs z${zoom + 1}`);
    assert.ok(qMinForZoom(zoom, 2) >= qMinForZoom(zoom, 1), `z${zoom} 2px vs 1px`);
    assert.ok(qMinForZoom(zoom, 1) <= 255 && qMinForZoom(zoom, 1) >= 0);
  }
  // 255 means "never drop", so a threshold must never exceed it even for an absurd
  // tolerance -- at 255 only the mandatory vertices survive, which is maximum thinning.
  assert.equal(qMinForZoom(-10, 4096), 255);
});

// ---- simplifyBatch: the no-op cases ---------------------------------------------------

test("simplifyBatch: a batch with no vertexErr is returned UNCHANGED, same object", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 2]),
    y: Float64Array.from([0, 1, 0]),
    offsets: [offsetsOf([3])],
  };
  // Identity, not equality: a caller keying GPU uploads off the built batch must not be
  // charged for a re-upload just because an artifact carries no `vertex_err`.
  assert.equal(simplifyBatch(batch, 40), batch);
});

test("simplifyBatch: qMin <= 0 keeps every vertex, and returns the same object", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 2]),
    y: Float64Array.from([0, 1, 0]),
    offsets: [offsetsOf([3])],
    vertexErr: Uint8Array.from([K, 3, K]),
  };
  assert.equal(simplifyBatch(batch, 0), batch);
  assert.equal(simplifyBatch(batch, -5), batch);
});

test("simplifyBatch: a Point batch (depth 0) has no chords to thin, so it is unchanged", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 0]),
    x: Float64Array.from([0, 1]),
    y: Float64Array.from([0, 1]),
    offsets: [],
    vertexErr: Uint8Array.from([K, K]),
  };
  assert.equal(simplifyBatch(batch, 200), batch);
});

test("simplifyBatch: a threshold nothing falls below returns the same object", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 2, 3]),
    y: Float64Array.from([0, 5, 5, 0]),
    offsets: [offsetsOf([4])],
    vertexErr: Uint8Array.from([K, 90, 90, K]),
  };
  assert.equal(simplifyBatch(batch, 40), batch, "nothing dropped -> nothing rebuilt");
});

// ---- simplifyBatch: LineString (depth 1) ---------------------------------------------

test("simplifyBatch: a LineString drops its low-error interior vertices and keeps its ends", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 2, 3, 4]),
    y: Float64Array.from([0, 1, 0, 1, 0]),
    offsets: [offsetsOf([5])],
    vertexErr: Uint8Array.from([K, 10, 90, 10, K]),
  };
  const out = simplifyBatch(batch, 40);
  assert.deepEqual(Array.from(out.x), [0, 2, 4]);
  assert.deepEqual(Array.from(out.y), [0, 0, 0]);
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 3]);
  assert.deepEqual(Array.from(out.vertexErr!), [K, 90, K]);
  assert.deepEqual(Array.from(out.lodLevel), [0], "the feature survives");
});

test("simplifyBatch: a line thinned to nothing but its endpoints still has 2 vertices", () => {
  // The 255 sentinel is what guarantees this: a ring's/line's first and last vertex are
  // `+inf` in the writer, so they encode 255 and survive every threshold.
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 0]),
    x: Float64Array.from([0, 1, 2, 10, 11]),
    y: Float64Array.from([0, 1, 0, 0, 0]),
    offsets: [offsetsOf([3, 2])],
    vertexErr: Uint8Array.from([K, 3, K, K, K]),
  };
  const out = simplifyBatch(batch, 254);
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 2, 4], "two features, 2 vertices each");
  assert.deepEqual(Array.from(out.x), [0, 2, 10, 11]);
  assert.deepEqual(Array.from(out.lodLevel), [0, 0], "no line is ever dropped entirely");
});

// ---- simplifyBatch: Polygon with a hole (depth 2) ------------------------------------

test("simplifyBatch: a Polygon keeps its rings closed and rebuilds BOTH offsets levels", () => {
  // One feature, two rings: a 6-vertex outer (closed: v0 == v5) and a 5-vertex hole.
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 3, 6, 6, 3, 0, /* hole */ 1, 2, 3, 2, 1]),
    y: Float64Array.from([0, 1, 0, 6, 5, 0, /* hole */ 1, 1, 2, 3, 1]),
    offsets: [offsetsOf([2]), offsetsOf([6, 5])],
    vertexErr: Uint8Array.from([K, 10, 90, 90, 10, K, /* hole */ K, 90, 90, 90, K]),
  };
  const out = simplifyBatch(batch, 40);
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 2], "one feature, still two rings");
  assert.deepEqual(Array.from(out.offsets[1]!), [0, 4, 9], "outer 6 -> 4, hole unchanged at 5");
  // Ring closure: each ring's first and last vertex are the same point, still.
  assert.deepEqual(Array.from(out.x), [0, 6, 6, 0, 1, 2, 3, 2, 1]);
  assert.deepEqual(Array.from(out.y), [0, 0, 6, 0, 1, 1, 2, 3, 1]);
  assert.equal(out.x[0], out.x[3], "outer ring first == last (x)");
  assert.equal(out.y[0], out.y[3], "outer ring first == last (y)");
  assert.equal(out.x[4], out.x[8], "hole first == last (x)");
});

test("simplifyBatch: a ring thinned past 4 vertices collapses to its top 3 + closure, not to nothing", () => {
  // Feature 0: a 5-vertex outer ring the threshold leaves alone, plus a 6-vertex hole whose
  // whole interior falls below it. Thresholding alone would leave the hole as first+last --
  // one point drawn twice -- so the floor rule puts back its most important vertices.
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 5, 5, 0, 0, /* hole */ 1, 2, 3, 4, 5, 1]),
    y: Float64Array.from([0, 0, 5, 5, 0, /* hole */ 1, 1, 2, 3, 4, 1]),
    offsets: [offsetsOf([2]), offsetsOf([5, 6])],
    vertexErr: Uint8Array.from([K, 90, 90, 90, K, /* hole */ K, 3, 30, 7, 20, K]),
  };
  const out = simplifyBatch(batch, 40);
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 2], "the feature keeps BOTH rings");
  assert.deepEqual(Array.from(out.offsets[1]!), [0, 5, 9], "outer untouched, hole floored to 4");
  // The hole's three highest codes among its non-closing vertices are 255 (index 0), 30
  // (index 2) and 20 (index 4), taken in ORIGINAL order, then its closing vertex.
  assert.deepEqual(Array.from(out.x.subarray(5)), [1, 3, 5, 1]);
  assert.deepEqual(Array.from(out.vertexErr!.subarray(5)), [K, 30, 20, K]);
  assert.equal(out.x[5], out.x[8], "the floored hole is still closed");
  assert.deepEqual(Array.from(out.lodLevel), [0]);
});

test("simplifyBatch: a Polygon whose OUTER ring goes sub-pixel keeps a minimal quad, and its holes", () => {
  // The blank-map case. At a zoom where a footprint is smaller than one pixel, thresholding
  // alone leaves every ring at first+last -- which used to mean the feature vanished. The LOD
  // ladder decides which features are drawn, so thinning must not overrule it: each ring
  // collapses to 4 vertices and every feature stays.
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 1]),
    x: Float64Array.from([
      0, 1, 2, 1, 0, /* its hole */ 0.2, 0.5, 0.7, 0.2,
      /* feature 1 */ 10, 20, 20, 10,
    ]),
    y: Float64Array.from([
      0, 0, 1, 2, 0, /* its hole */ 0.2, 0.3, 0.9, 0.2,
      /* feature 1 */ 10, 10, 20, 10,
    ]),
    offsets: [offsetsOf([2, 1]), offsetsOf([5, 4, 4])],
    vertexErr: Uint8Array.from([
      K, 3, 9, 5, K, /* hole */ K, 2, 4, K,
      /* feature 1 */ K, 200, 200, K,
    ]),
    attributes: new Map([["name", ["kept too", "kept"]]]),
  };
  const out = simplifyBatch(batch, 40);
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 2, 3], "both features, both ring counts");
  assert.deepEqual(Array.from(out.offsets[1]!), [0, 4, 8, 12]);
  // Outer ring: top 3 of [255, 3, 9, 5] are 255 (idx 0), 9 (idx 2), 5 (idx 3), then closure.
  assert.deepEqual(Array.from(out.x.subarray(0, 4)), [0, 2, 1, 0]);
  // Its hole was already a minimal quad, so the floor returns it unchanged.
  assert.deepEqual(Array.from(out.x.subarray(4, 8)), [0.2, 0.5, 0.7, 0.2]);
  assert.deepEqual(Array.from(out.lodLevel), [0, 1], "no feature is ever dropped");
  assert.deepEqual(Array.from(out.attributes!.get("name")! as ArrayLike<unknown>),
    ["kept too", "kept"], "so no attribute row moves either");
});

test("simplifyBatch: a ring already at or below 4 vertices is returned untouched", () => {
  // The floor can only ever put back vertices the ring already had, so a minimal quad is a
  // fixed point of it however coarse the threshold -- and a 3-vertex ring in the source data
  // stays a 3-vertex ring rather than being padded or dropped.
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 0]),
    x: Float64Array.from([0, 1, 1, 0, /* 3-vertex ring */ 5, 6, 5, /* thinnable */ 9, 9.5, 10, 11, 9]),
    y: Float64Array.from([0, 0, 1, 0, /* 3-vertex ring */ 5, 5, 5, /* thinnable */ 9, 9, 9, 9, 9]),
    offsets: [offsetsOf([2, 1]), offsetsOf([4, 3, 5])],
    vertexErr: Uint8Array.from([K, 5, 7, K, /* */ K, 5, K, /* */ K, 90, 90, 90, K]),
  };
  const out = simplifyBatch(batch, 40);
  assert.deepEqual(Array.from(out.offsets[1]!), [0, 4, 7, 12], "every ring kept its length");
  assert.deepEqual(Array.from(out.x), Array.from(batch.x), "and every vertex");
});

// ---- simplifyBatch: MultiPolygon (depth 3) -------------------------------------------

test("simplifyBatch: a MultiPolygon rebuilds all THREE offsets levels", () => {
  // One feature, two parts. Part 0: a 6-vertex ring that thins to 4. Part 1: a 5-vertex
  // ring, untouched.
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 4, 4, 1, 0, /* part 1 */ 10, 14, 14, 10, 10]),
    y: Float64Array.from([0, 1, 1, 4, 4, 0, /* part 1 */ 10, 10, 14, 14, 10]),
    offsets: [offsetsOf([2]), offsetsOf([1, 1]), offsetsOf([6, 5])],
    vertexErr: Uint8Array.from([K, 3, 90, 90, 3, K, /* part 1 */ K, 90, 90, 90, K]),
  };
  const out = simplifyBatch(batch, 40);
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 2], "one feature, two parts");
  assert.deepEqual(Array.from(out.offsets[1]!), [0, 1, 2], "one ring per part");
  assert.deepEqual(Array.from(out.offsets[2]!), [0, 4, 9]);
  assert.deepEqual(Array.from(out.x), [0, 4, 4, 0, 10, 14, 14, 10, 10]);
});

test("simplifyBatch: every MultiPolygon part survives, however far below a pixel it is", () => {
  // Two parts of one feature plus a second feature, all three of whose rings the threshold
  // would flatten. Every part and every feature stays; the part/ring offsets levels are
  // therefore unchanged, and only the vertex level moves.
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([2, 2]),
    x: Float64Array.from([
      0, 1, 2, 1, 0, /* part 1 */ 5, 6, 7, 5,
      /* feature 1 */ 10, 14, 14, 10, 10,
    ]),
    y: Float64Array.from([
      0, 0, 1, 2, 0, /* part 1 */ 5, 5, 6, 5,
      /* feature 1 */ 10, 10, 14, 14, 10,
    ]),
    offsets: [offsetsOf([2, 1]), offsetsOf([1, 1, 1]), offsetsOf([5, 4, 5])],
    vertexErr: Uint8Array.from([
      K, 3, 9, 5, K, /* part 1 */ K, 2, 4, K,
      /* feature 1 */ K, 90, 90, 90, K,
    ]),
  };
  const out = simplifyBatch(batch, 40);
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 2, 3], "part counts unchanged");
  assert.deepEqual(Array.from(out.offsets[1]!), [0, 1, 2, 3], "ring counts unchanged");
  assert.deepEqual(Array.from(out.offsets[2]!), [0, 4, 8, 13], "only the vertex level moved");
  assert.deepEqual(Array.from(out.lodLevel), [2, 2], "the levels are preserved, not renumbered");
  assert.deepEqual(Array.from(out.x.subarray(0, 4)), [0, 2, 1, 0], "part 0 floored to a quad");
});

test("simplifyBatch: a whole batch below the threshold keeps every feature as a minimal quad", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 2, 1, 0]),
    y: Float64Array.from([0, 0, 1, 2, 0]),
    offsets: [offsetsOf([1]), offsetsOf([5])],
    vertexErr: Uint8Array.from([K, 3, 9, 5, K]),
    attributes: new Map([["name", ["still here"]]]),
  };
  const out = simplifyBatch(batch, 254);
  assert.equal(out.lodLevel.length, 1, "the feature is not dropped");
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 1]);
  assert.deepEqual(Array.from(out.offsets[1]!), [0, 4]);
  assert.deepEqual(Array.from(out.x), [0, 2, 1, 0]);
  assert.equal(out.x[0], out.x[3], "closed");
  assert.deepEqual(Array.from(out.attributes!.get("name")! as ArrayLike<unknown>), ["still here"]);
});

// ---- lines vs rings at the same nesting depth ----------------------------------------

test("vertexListKindFor: geometry_types decide, and depth is the fallback", () => {
  assert.equal(vertexListKindFor(["Polygon"], 2), "rings");
  assert.equal(vertexListKindFor(["MultiPolygon"], 3), "rings");
  assert.equal(vertexListKindFor(["MultiLineString"], 2), "lines");
  assert.equal(vertexListKindFor(["LineString"], 1), "lines");
  assert.equal(vertexListKindFor(["MultiPoint"], 1), "lines");
  // Mixed, and unrecognised: a ring floor on a line would drop it, a line floor on a ring
  // would leave a sliver -- so where the header is ambiguous, DEPTH decides, which is the
  // answer that was right before `geometry_types` was consulted at all.
  assert.equal(vertexListKindFor(["Polygon", "MultiLineString"], 2), "rings");
  assert.equal(vertexListKindFor(undefined, 2), "rings");
  assert.equal(vertexListKindFor([], 2), "rings");
  assert.equal(vertexListKindFor(["GeometryCollection"], 1), "lines");
  assert.equal(vertexListKindFor(undefined, 1), "lines");

  // The variant a LAYER uses, which has no batch in hand and so no depth to fall back on:
  // `undefined` is its answer for every case above where depth decided, and it is what a
  // caller passes straight through to `simplifyBatch` to defer to the batch's own depth.
  assert.equal(vertexListKindFromTypes(["Polygon"]), "rings");
  assert.equal(vertexListKindFromTypes(["MultiLineString"]), "lines");
  assert.equal(vertexListKindFromTypes(["Polygon", "MultiLineString"]), undefined);
  assert.equal(vertexListKindFromTypes(["GeometryCollection"]), undefined);
  assert.equal(vertexListKindFromTypes([]), undefined);
  assert.equal(vertexListKindFromTypes(undefined), undefined);
});

test("simplifyBatch: a depth-2 MultiLineString thins to 2, where a Polygon would floor at 4", () => {
  // The ambiguity `vertexListKindFor` exists for: depth 2 is Polygon OR MultiLineString, and
  // the two want different floors. A 2-vertex line is a line; a 2-vertex ring is a sliver.
  // Two depth-2 batches of the same shape, differing only in whether the innermost list
  // closes: an open 5-vertex part (a MultiLineString's) and a closed 5-vertex one (a
  // Polygon's ring, whose last vertex repeats its first).
  const part = (last: number): FeatureBatch => ({
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 2, 3, last]),
    y: Float64Array.from([0, 1, 0, 1, 0]),
    offsets: [offsetsOf([1]), offsetsOf([5])],
    vertexErr: Uint8Array.from([K, 3, 9, 5, K]),
  });

  const asLines = simplifyBatch(part(4), 40, "lines");
  assert.deepEqual(Array.from(asLines.offsets[1]!), [0, 2], "a line keeps just its ends");
  assert.deepEqual(Array.from(asLines.x), [0, 4]);

  // The floor keeps the 3 highest codes among the non-closing vertices -- 255 (index 0),
  // 9 (index 2), 5 (index 3) -- in original order, then the list's own closing vertex.
  const asRings = simplifyBatch(part(0), 40, "rings");
  assert.deepEqual(Array.from(asRings.offsets[1]!), [0, 4], "a ring is floored to a quad");
  assert.deepEqual(Array.from(asRings.x), [0, 2, 3, 0]);
  assert.equal(asRings.x[0], asRings.x[3], "and stays closed");

  // Default with no kind given: depth 2 reads as rings, which is what it did before the
  // parameter existed.
  assert.deepEqual(Array.from(simplifyBatch(part(0), 40).x), Array.from(asRings.x));
});

test("simplifyBatch: a depth-1 LineString is never floored above 2, kind or no kind", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1, 2, 3, 4]),
    y: Float64Array.from([0, 1, 0, 1, 0]),
    offsets: [offsetsOf([5])],
    vertexErr: Uint8Array.from([K, 3, 9, 5, K]),
  };
  for (const kind of [undefined, "lines", "rings"] as const) {
    const out = kind === undefined ? simplifyBatch(batch, 254) : simplifyBatch(batch, 254, kind);
    assert.deepEqual(Array.from(out.x), [0, 4], `kind=${kind}: both ends, nothing more`);
  }
});

// ---- simplifyBatch: the monotonicity property ----------------------------------------

test("simplifyBatch: thinning at q then q' >= q equals thinning at q' directly", () => {
  // The property the whole column rests on (docs/FORMAT.md: "Thresholds are nested"). It is
  // what lets a layer thin a CACHED batch incrementally as the camera moves out, instead of
  // re-decoding from the coarser one's bytes.
  //
  // Pseudo-random depth-3 batches, seeded so a failure is reproducible.
  let seed = 20250904;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const build = (): FeatureBatch => {
    const featureParts: number[] = [];
    const partRings: number[] = [];
    const ringSizes: number[] = [];
    const errs: number[] = [];
    const xs: number[] = [];
    const ys: number[] = [];
    for (let f = 0; f < 6; f++) {
      const parts = 1 + Math.floor(rnd() * 2);
      featureParts.push(parts);
      for (let p = 0; p < parts; p++) {
        const rings = 1 + Math.floor(rnd() * 2);
        partRings.push(rings);
        for (let r = 0; r < rings; r++) {
          const n = 4 + Math.floor(rnd() * 8);
          ringSizes.push(n);
          for (let v = 0; v < n; v++) {
            xs.push(rnd() * 100);
            ys.push(rnd() * 100);
            // Ends are the 255 sentinel, interiors anything -- exactly the writer's shape.
            errs.push(v === 0 || v === n - 1 ? K : Math.floor(rnd() * 255));
          }
        }
      }
    }
    return {
      lodLevel: new Uint8Array(featureParts.length),
      x: Float64Array.from(xs),
      y: Float64Array.from(ys),
      offsets: [offsetsOf(featureParts), offsetsOf(partRings), offsetsOf(ringSizes)],
      vertexErr: Uint8Array.from(errs),
    };
  };

  const same = (a: FeatureBatch, b: FeatureBatch, why: string): void => {
    assert.deepEqual(Array.from(a.x), Array.from(b.x), `${why}: x`);
    assert.deepEqual(Array.from(a.y), Array.from(b.y), `${why}: y`);
    assert.deepEqual(Array.from(a.vertexErr ?? []), Array.from(b.vertexErr ?? []), `${why}: err`);
    assert.deepEqual(Array.from(a.lodLevel), Array.from(b.lodLevel), `${why}: lodLevel`);
    assert.equal(a.offsets.length, b.offsets.length, `${why}: depth`);
    for (let i = 0; i < a.offsets.length; i++) {
      assert.deepEqual(Array.from(a.offsets[i]!), Array.from(b.offsets[i]!), `${why}: offsets[${i}]`);
    }
  };

  // The floor rule is what makes the property non-obvious, so count the rings it fires on:
  // a property test that never reached the floor would be proving nothing about it.
  let floored = 0;
  for (let trial = 0; trial < 12; trial++) {
    const batch = build();
    for (const [q, qq] of [[20, 60], [1, 1], [60, 200], [10, 254], [100, 100], [5, 255]] as const) {
      same(
        simplifyBatch(simplifyBatch(batch, q), qq),
        simplifyBatch(batch, qq),
        `trial ${trial}: q=${q} then q'=${qq}`,
      );
      // A ring at exactly 4 vertices whose input was longer can only have got there through
      // the floor: thresholding leaves a ring's ends plus whatever cleared the bar, and a
      // ring whose interior all failed would be 2 without it.
      const out = simplifyBatch(batch, qq);
      const inner = out.offsets[2]!;
      const before = batch.offsets[2]!;
      for (let l = 0; l < inner.length - 1; l++) {
        if (inner[l + 1]! - inner[l]! === 4 && before[l + 1]! - before[l]! > 4) floored += 1;
      }
    }
  }
  assert.ok(floored > 0, "the floor rule was never exercised, so this proved nothing about it");
});

test("simplifyBatch: every rebuilt offsets level stays a valid Arrow offsets array", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 0]),
    x: Float64Array.from([0, 1, 2, 3, 4, 5, 10, 11, 12, 13]),
    y: Float64Array.from([0, 1, 0, 1, 0, 0, 10, 11, 10, 10]),
    offsets: [offsetsOf([2, 1]), offsetsOf([1, 1, 1]), offsetsOf([4, 2, 4])],
    vertexErr: Uint8Array.from([K, 90, 90, K, K, K, K, 3, 90, K]),
  };
  for (const q of [1, 10, 40, 90, 200, 255]) {
    const out = simplifyBatch(batch, q);
    let below = out.x.length;
    for (let level = out.offsets.length - 1; level >= 0; level--) {
      const off = out.offsets[level]!;
      assert.equal(off[0], 0, `q=${q} offsets[${level}] starts at 0`);
      assert.equal(off[off.length - 1], below, `q=${q} offsets[${level}] ends at the level below`);
      for (let i = 1; i < off.length; i++) {
        assert.ok(off[i]! >= off[i - 1]!, `q=${q} offsets[${level}] monotone at ${i}`);
      }
      below = off.length - 1;
    }
    assert.equal(out.lodLevel.length, below, `q=${q}: one lodLevel per surviving feature`);
    assert.equal(out.vertexErr?.length, out.x.length, `q=${q}: vertexErr stays aligned with x`);
  }
});

// ---- vertexErr through selectLevel / concatFeatureBatches -----------------------------

test("selectLevel: vertexErr is gathered alongside x/y when rows are filtered", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 1, 0]),
    x: Float64Array.from([0, 1, 10, 11, 20, 21]),
    y: Float64Array.from([0, 1, 10, 11, 20, 21]),
    offsets: [offsetsOf([2, 2, 2])],
    vertexErr: Uint8Array.from([K, K, 7, 8, K, 9]),
  };
  const out = selectLevel(batch, 0);
  assert.deepEqual(Array.from(out.x), [0, 1, 20, 21]);
  assert.deepEqual(Array.from(out.vertexErr!), [K, K, K, 9]);
});

test("selectLevel: a depth-0 (Point) filter carries vertexErr too", () => {
  const batch: FeatureBatch = {
    lodLevel: Uint8Array.from([0, 1, 0]),
    x: Float64Array.from([0, 1, 2]),
    y: Float64Array.from([0, 1, 2]),
    offsets: [],
    vertexErr: Uint8Array.from([1, 2, 3]),
  };
  const out = selectLevel(batch, 0);
  assert.deepEqual(Array.from(out.vertexErr!), [1, 3]);
});

test("concatFeatureBatches: vertexErr concatenates in part order, aligned with x/y", () => {
  const part = (base: number, err: readonly number[]): FeatureBatch => ({
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from(err.map((_, i) => base + i)),
    y: Float64Array.from(err.map(() => base)),
    offsets: [offsetsOf([err.length])],
    vertexErr: Uint8Array.from(err),
  });
  const out = concatFeatureBatches([part(0, [K, 5, K]), part(100, [K, 7, 8, K])]);
  assert.deepEqual(Array.from(out.vertexErr!), [K, 5, K, K, 7, 8, K]);
  assert.equal(out.vertexErr!.length, out.x.length);
  assert.deepEqual(Array.from(out.offsets[0]!), [0, 3, 7]);
});

test("concatFeatureBatches: batches that disagree about vertexErr drop it rather than lie", () => {
  // A batch with the column and one without cannot be merged into an aligned array, and a
  // filled-in default would be a per-vertex error nobody measured -- so the merged batch
  // simply has no `vertexErr`, and thinning it becomes the documented no-op.
  const withErr: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([0, 1]),
    y: Float64Array.from([0, 1]),
    offsets: [offsetsOf([2])],
    vertexErr: Uint8Array.from([K, K]),
  };
  const without: FeatureBatch = {
    lodLevel: Uint8Array.from([0]),
    x: Float64Array.from([2, 3]),
    y: Float64Array.from([2, 3]),
    offsets: [offsetsOf([2])],
  };
  assert.equal(concatFeatureBatches([withErr, without]).vertexErr, undefined);
  assert.equal(concatFeatureBatches([without, withErr]).vertexErr, undefined);
});

// ---------------------------------------------------------------------------
// What licenses thinning in the first place.
//
// A regression guard with a performance bug behind it rather than a visual one. The layer
// used to derive a threshold from the camera on ANY manifest-backed artifact, including the
// ones with no `vertex_err` column to threshold. The picture was correct -- nothing can be
// dropped without the column -- but `qMinForZoom` moves about 8 codes per zoom level, so
// every zoom changed the threshold, and changing it rebuilds every held row group's Arrow
// batch and re-uploads its GPU buffers. Measured on the 125M-point Overture artifact at a
// 500,000-row budget: ~190 ms of blocking main-thread work per zoom settle, for an
// identical frame. Nothing on screen says it is happening, which is why it needs a test.
// ---------------------------------------------------------------------------

test("thinningLicensed: only a header that declares vertex_err licenses a threshold", () => {
  assert.equal(thinningLicensed({ vertex_err: { encoding: "log2x8", units: "grid" } }), true);
  // The key's mere presence is what licenses it; a reader that does not recognise the
  // encoding refuses later, in `simplifyBatch`, not here.
  assert.equal(thinningLicensed({ vertex_err: {} }), true);

  assert.equal(thinningLicensed({}), false, "no key: no column to threshold");
  assert.equal(thinningLicensed({ vertex_err: undefined }), false);
  assert.equal(thinningLicensed(null), false, "manifest-less read");
  assert.equal(thinningLicensed(undefined), false);
});

test("thinningLicensed gates qMinForZoom, so an unlicensed artifact never re-thins", () => {
  // The camera-derived threshold is non-zero across the zooms a viewer actually uses, and
  // it MOVES -- which is what made the wasted rebuild fire on every gesture.
  const z13 = qMinForZoom(13, 1);
  const z14 = qMinForZoom(14, 1);
  assert.ok(z13 > 0 && z14 > 0);
  assert.notEqual(z13, z14, "threshold moves with zoom; that is the cost driver");

  // The layer's rule: unlicensed -> 0, regardless of what the camera says.
  const effective = (header: { vertex_err?: unknown } | null, zoom: number) =>
    thinningLicensed(header) ? qMinForZoom(zoom, 1) : 0;

  assert.equal(effective({}, 13), 0);
  assert.equal(effective({}, 14), 0, "and it does not move, so nothing rebuilds");
  assert.equal(effective({ vertex_err: {} }, 13), z13);
});
