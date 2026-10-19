/**
 * Health check for the PUBLISHED `@ready.net/co-geoparquet-layers`, run from a throwaway
 * project that has installed it from the registry.
 *
 * The in-repo suite (`packages/layers/test/`) proves the SOURCE is correct. It cannot
 * prove the published tarball is usable: `files`, `exports`, the compiled `dist/src`, the
 * version stamp and the peer-dependency floors only exist in what npm packs, and every one
 * of them has to be right before a consumer's first `import` succeeds. That is what this
 * file checks, and it deliberately reaches the package ONLY by bare specifier - the same
 * resolution a consumer gets.
 *
 * Run it through `smoke/run-npm.sh`, which creates the project, installs the package and
 * its peers, and sets the three env vars below. Running it inside this repo proves nothing,
 * so `test_resolves_from_node_modules` fails rather than passes if resolution lands in the
 * working tree.
 *
 * Env:
 *   FIXTURE_ROOT     path to `conformance/` (the ground truth both implementations share)
 *   EXPECT_VERSION   version the release should have published; optional (`latest` runs skip it)
 *   REPO_ROOT        this checkout, so a resolution that escapes into it can be caught
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import path from "node:path";

const PKG = "@ready.net/co-geoparquet-layers";

const FIXTURE_ROOT = process.env.FIXTURE_ROOT;
const EXPECT_VERSION = process.env.EXPECT_VERSION;
const REPO_ROOT = process.env.REPO_ROOT;

// ESM resolution, not `require.resolve`: the package publishes an `exports` map with only an
// `import` condition, so CJS resolution finds no main at all - which is correct for an
// ESM-only package, and would make a `require`-based check fail for the wrong reason.
const entry = fileURLToPath(import.meta.resolve(PKG));
const pkgRoot = entry.slice(0, entry.indexOf(`${PKG}/`) + PKG.length + 1);
const manifestJson = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"));

// --- what was installed, and from where ---------------------------------------------

test("the package under test is the installed tarball, not this working tree", () => {
  assert.match(entry, /node_modules/, `resolved to ${entry}`);
  if (REPO_ROOT) {
    assert.ok(
      !path.resolve(entry).startsWith(path.resolve(REPO_ROOT) + path.sep),
      `resolved into the repo (${entry}) - this run would be testing source, not the release`,
    );
  }
});

test("the published version is the one the release cut", { skip: !EXPECT_VERSION }, () => {
  assert.equal(manifestJson.version, EXPECT_VERSION);
});

test("the VERSION export matches package.json", async () => {
  // release-please stamps both (`extra-files: src/index.ts`). They drift when a release is
  // cut by hand, and a consumer reporting a bug then names a version that never shipped.
  const { VERSION } = await import(PKG);
  assert.equal(VERSION, manifestJson.version);
});

test("the tarball ships compiled JS and its declarations for every export subpath", () => {
  for (const sub of Object.keys(manifestJson.exports)) {
    const e = manifestJson.exports[sub];
    for (const kind of ["import", "types"]) {
      const rel = e[kind];
      assert.ok(rel, `exports["${sub}"].${kind} is missing`);
      assert.ok(existsSync(path.join(pkgRoot, rel)), `exports["${sub}"].${kind} -> ${rel} is not in the tarball`);
    }
  }
});

// --- the subpaths a consumer imports -------------------------------------------------

const RUNTIME_EXPORTS = {
  ".": ["decodeManifest", "requireField", "readManifest", "planView", "hilbertRanges",
        "lonlatToXY", "geometrySpan", "resolveParquetUrl"],
  "./hyparquet": ["rowsToFeatureBatch", "parquetColumns", "geoMetadata", "createDecodeCache",
                  "planManifestGeometry", "splitGeometrySpan"],
  "./plain": ["openPlainParquet", "plainGeometry"],
};

for (const [sub, names] of Object.entries(RUNTIME_EXPORTS)) {
  const spec = sub === "." ? PKG : `${PKG}/${sub.slice(2)}`;
  test(`import("${spec}") works and exports its public API`, async () => {
    const mod = await import(spec);
    for (const name of names) {
      assert.equal(typeof mod[name], "function", `${spec} is missing export ${name}`);
    }
  });
}

test("./layers is present but is not runtime-imported here", () => {
  // `@geoarrow/deck.gl-geoarrow` (a REQUIRED peer of this subpath) ships extensionless
  // relative specifiers like `./utils/picking`, which Node's ESM resolver rejects - measured:
  // importing it under plain node fails with ERR_MODULE_NOT_FOUND inside that package, with
  // or without our package in the picture. Consumers reach it through a bundler, so the
  // bundler-shaped check is `smoke/npm/consumer.ts` + `tsc --moduleResolution bundler`,
  // which run-npm.sh runs next. Here we only pin that the file shipped.
  assert.ok(existsSync(path.join(pkgRoot, manifestJson.exports["./layers"].import)));
});

// --- it decodes the conformance fixtures, from the tarball ---------------------------

const fieldValues = (field) =>
  field.representation === "bigint" ? Array.from(field.values, Number) : Array.from(field.values);

/** hilbert_start can exceed 2^53, so pull the digits out of the raw JSON text and compare as
 *  BigInt: `JSON.parse` would round the expectation the same way a broken decoder rounds the
 *  fixture, and the test would pass on two matching wrong numbers. */
function expectedHilbertStart(rawText) {
  const out = [];
  for (const m of rawText.matchAll(/"hilbert_start"\s*:\s*\[([\s\S]*?)\]/g)) {
    out.push(m[1].split(",").map((s) => s.trim()).filter(Boolean).map((s) => BigInt(s)));
  }
  return out;
}

const fixtureDir = FIXTURE_ROOT ? path.join(FIXTURE_ROOT, "fixtures") : null;
const names = fixtureDir
  ? readdirSync(fixtureDir).filter((f) => f.endsWith(".gpqm")).map((f) => f.slice(0, -5)).sort()
  : [];

test("the conformance fixtures were found", { skip: !fixtureDir }, () => {
  assert.ok(names.length > 0, `no .gpqm fixtures under ${fixtureDir}`);
});

for (const name of names) {
  test(`the published decoder reproduces conformance/expected/${name}.json`, async () => {
    const { decodeManifest, requireField } = await import(PKG);
    const bytes = gunzipSync(readFileSync(path.join(fixtureDir, `${name}.gpqm`)));
    const manifest = decodeManifest(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));

    const rawText = readFileSync(path.join(FIXTURE_ROOT, "expected", `${name}.json`), "utf8");
    const expected = JSON.parse(rawText);
    const wantHilbert = expectedHilbertStart(rawText);

    assert.equal(manifest.magic, "GPQM3");
    assert.deepStrictEqual(manifest.header, expected.header);
    assert.equal(manifest.layers.length, expected.layers.length);

    for (let i = 0; i < manifest.layers.length; i++) {
      const layer = manifest.layers[i];
      assert.deepStrictEqual(Array.from(layer.hilbertStart), wantHilbert[i], `layer ${i} hilbert_start`);
      for (const wire of manifest.header.fields) {
        const field = layer.fields.get(wire);
        assert.ok(field, `layer ${i} did not decode field "${wire}"`);
        assert.deepStrictEqual(fieldValues(field), expected.layers[i][wire], `layer ${i} field "${wire}"`);
      }
      // requireField is how consumers read a field; a decoded-but-unreachable field is a bug
      assert.deepStrictEqual(
        Array.from(requireField(layer, "row_count", "number")), expected.layers[i]["row_count"]);
    }
  });
}
