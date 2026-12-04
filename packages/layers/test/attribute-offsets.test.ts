/**
 * A manifest that addresses attribute columns lets a read carry them with the manifest's
 * trimmed footer -- the file's own footer is never read -- and the values must be identical
 * to what the file-footer path produces.
 *
 * Value-identity against the file's footer is the whole assertion: a trimmed footer that
 * described a chunk wrongly decodes garbage, and nothing downstream can tell.
 *
 * The fixture is `viewer/data/attrs.{parquet,gpqm}`, built by
 * `packages/layers/test/support/gen_attrs.py`; without it these skip, the same convention
 * `vertex-err.test.ts` uses.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { decodeManifest } from "../src/manifest.js";
import type { Manifest } from "../src/manifest.js";
import { createLoadersFetcher } from "../src/loaders-reader.js";
import { fileServer, withoutFooter } from "./support/file-fetch.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");
const skip = existsSync(path.join(DATA, "attrs.gpqm")) && existsSync(path.join(DATA, "attrs.parquet"))
  ? undefined
  : "needs viewer/data/attrs.{parquet,gpqm} -- build them with " +
    "`.venv/bin/python packages/layers/test/support/gen_attrs.py`";

function manifestOf(name: string): Manifest {
  const bytes = gunzipSync(readFileSync(path.join(DATA, `${name}.gpqm`)));
  return decodeManifest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

const firstRowGroup = (manifest: Manifest) => {
  const layer = manifest.layers[0]!;
  const start = Number(layer.fields.get("row_start")!.values[0]);
  const rows = Number(layer.fields.get("row_count")!.values[0]);
  return { start, end: start + rows };
};

test("the manifest addresses the columns it was built with", { skip }, () => {
  const header = manifestOf("attrs").header;
  assert.deepEqual(header.attributes?.map((a) => a.name), ["class", "height"]);
  assert.ok(header.fields.includes("byte_offset_attr0"));
  assert.ok(header.fields.includes("byte_length_attr1"));
  // Each entry carries the column's own shape, which is what makes the read footer-free.
  assert.equal(header.attributes?.[0]?.parquet_schema?.[1]?.name, "class");
});

test("an addressed column reads with the manifest's footer", { skip }, async () => {
  const manifest = manifestOf("attrs");
  assert.ok(manifest.header.footer !== undefined, "the fixture carries a trimmed footer");
  const server = fileServer(path.join(DATA, "attrs.parquet"));
  const fetcher = createLoadersFetcher({
    parquetUrl: "https://host/attrs.parquet", manifest, columns: ["class"],
    fetchImpl: server.impl,
  });
  try {
    const ready = await fetcher.ready;
    assert.equal(ready.source, "manifest", "an addressed column must not force the footer");
    assert.equal(ready.footerReason, null);
    // At most the one-byte identity probe: the footer and tail are never read.
    assert.ok(server.requests.every((r) => r.range === "bytes=0-0"), JSON.stringify(server.requests));
    assert.equal(fetcher.stats().footerBytes, 0, "and must cost no footer bytes");
  } finally {
    fetcher.dispose();
  }
});

test("an attribute read through the manifest's footer decodes what the file's footer decodes", { skip }, async () => {
  const manifest = manifestOf("attrs");
  const { start, end } = firstRowGroup(manifest);
  const a = createLoadersFetcher({
    parquetUrl: "https://host/attrs.parquet", manifest, columns: ["class", "height"],
    fetchImpl: fileServer(path.join(DATA, "attrs.parquet")).impl,
  });
  const b = createLoadersFetcher({
    parquetUrl: "https://host/attrs.parquet", manifest: withoutFooter(manifest), columns: ["class", "height"],
    fetchImpl: fileServer(path.join(DATA, "attrs.parquet")).impl,
  });
  try {
    assert.equal((await a.ready).source, "manifest");
    assert.equal((await b.ready).source, "footer");
    const viaManifest = await a.fetchRowGroup({ level: 0, start, end });
    const viaFooter = await b.fetchRowGroup({ level: 0, start, end });
    for (const name of ["class", "height"]) {
      const x = viaManifest.attributes?.get(name);
      const y = viaFooter.attributes?.get(name);
      assert.ok(x !== undefined && y !== undefined, `${name} must arrive on both paths`);
      assert.deepEqual(Array.from(x as ArrayLike<unknown>), Array.from(y as ArrayLike<unknown>),
                       `${name} must decode identically with either footer`);
    }
    // The geometry is unaffected by carrying attributes alongside it.
    assert.deepEqual([...viaManifest.x], [...viaFooter.x]);
    assert.deepEqual([...viaManifest.y], [...viaFooter.y]);
    assert.deepEqual(viaManifest.offsets.map((o) => [...o]), viaFooter.offsets.map((o) => [...o]));
  } finally {
    a.dispose();
    b.dispose();
  }
});

test("a column the manifest does not address falls back to the file's footer", { skip }, async () => {
  const manifest = manifestOf("attrs");
  const server = fileServer(path.join(DATA, "attrs.parquet"));
  const fetcher = createLoadersFetcher({
    parquetUrl: "https://host/attrs.parquet", manifest, columns: ["nope"],
    fetchImpl: server.impl,
  });
  try {
    const ready = await fetcher.ready;
    assert.equal(ready.source, "footer");
    assert.match(ready.footerReason ?? "", /nope/,
                 "the reason must name the column that cost the manifest-footer open");
    assert.ok(fetcher.stats().footerBytes > 1, "the file's footer was read");
  } finally {
    fetcher.dispose();
  }
});
