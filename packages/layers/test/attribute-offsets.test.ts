/**
 * A manifest that addresses attribute columns must let a read carry them footer-free, and
 * the values must be identical to what the footer path produces.
 *
 * Value-identity against the footer path is the whole assertion: an offset wrong by a byte
 * decodes garbage, and nothing downstream can tell a wrong offset from a right one.
 *
 * The fixture is `viewer/data/attrs.{parquet,gpqm}`, built by
 * `packages/layers/test/support/gen_attrs.py`; without it these skip, the same convention
 * `vertex-err.test.ts` uses.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { decodeManifest } from "../src/manifest.js";
import type { Manifest } from "../src/manifest.js";
import { createHyparquetFetcher } from "../src/hyparquet.js";
import type { FetchLike } from "../src/buffer.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DATA = path.join(REPO_ROOT, "viewer/data");
const skip = existsSync(path.join(DATA, "attrs.gpqm")) && existsSync(path.join(DATA, "attrs.parquet"))
  ? undefined
  : "needs viewer/data/attrs.{parquet,gpqm} -- build them with " +
    "`.venv/bin/python packages/layers/test/support/gen_attrs.py`";

function fileServer(filePath: string) {
  const fd = openSync(filePath, "r");
  const size = statSync(filePath).size;
  const impl: FetchLike = (_url, init = {}) => {
    const headers = init.headers ?? {};
    const respond = (status: number, hdrs: Record<string, string>, body?: Buffer) =>
      Promise.resolve({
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
    const buf = Buffer.alloc(end - start + 1);
    readSync(fd, buf, 0, buf.length, start);
    return respond(206, {
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": String(buf.length),
    }, buf);
  };
  return { impl };
}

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

test("an addressed column reads footer-free", { skip }, async () => {
  const manifest = manifestOf("attrs");
  const server = fileServer(path.join(DATA, "attrs.parquet"));
  const fetcher = createHyparquetFetcher({
    parquetUrl: "https://host/attrs.parquet", manifest, columns: ["class"],
    fetchImpl: server.impl,
  });
  try {
    const ready = await fetcher.ready;
    assert.equal(ready.source, "manifest", "an addressed column must not force the footer");
    assert.equal(fetcher.stats().footerBytes, 0, "and must cost no footer bytes");
  } finally {
    fetcher.dispose();
  }
});

test("a footer-free attribute read decodes what the footer read decodes", { skip }, async () => {
  const manifest = manifestOf("attrs");
  const { start, end } = firstRowGroup(manifest);
  const a = createHyparquetFetcher({
    parquetUrl: "https://host/attrs.parquet", manifest, columns: ["class", "height"],
    fetchImpl: fileServer(path.join(DATA, "attrs.parquet")).impl,
  });
  const b = createHyparquetFetcher({
    parquetUrl: "https://host/attrs.parquet", columns: ["class", "height"],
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
                       `${name} must decode identically with and without the footer`);
    }
    // The geometry is unaffected by carrying attributes alongside it.
    assert.deepEqual([...viaManifest.x], [...viaFooter.x]);
  } finally {
    a.dispose();
    b.dispose();
  }
});

test("a column the manifest does not address still forces the footer", { skip }, async () => {
  const manifest = manifestOf("attrs");
  const server = fileServer(path.join(DATA, "attrs.parquet"));
  const fetcher = createHyparquetFetcher({
    parquetUrl: "https://host/attrs.parquet", manifest, columns: ["nope"],
    fetchImpl: server.impl,
  });
  try {
    const ready = await fetcher.ready.catch((e: unknown) => e as Error);
    if (ready instanceof Error) return; // an unknown column may fail at read time instead
    assert.equal(ready.source, "footer");
    assert.match(ready.footerReason ?? "", /nope/,
                 "the reason must name the column that cost the footer-free open");
  } finally {
    fetcher.dispose();
  }
});
