import { test } from "node:test";
import assert from "node:assert/strict";

import { readManifest } from "../src/io.js";

test("readManifest revalidates with the server rather than trusting a cached copy", async () => {
  // The manifest is the one object a publisher replaces in place, and every byte offset the
  // reader uses comes from it. A browser holding an old copy under `Cache-Control:
  // immutable` would otherwise pair year-old offsets with a freshly pinned Parquet.
  const seen: (RequestInit | undefined)[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    seen.push(init);
    return Promise.resolve(new Response(null, { status: 503 }));
  }) as typeof fetch;
  try {
    await assert.rejects(() => readManifest("https://host/a.gpqm"), /manifest 503/);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(seen[0]?.cache, "no-cache");
});
