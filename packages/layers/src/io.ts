/**
 * Fetch + gunzip wrapper around {@link decodeManifest}.
 *
 * Deliberately thin: all the format logic lives in manifest.ts, which is pure and
 * synchronous and can be unit tested directly against fixture bytes. This file's only job
 * is turning a URL into decompressed bytes, via a standard `fetch` + `DecompressionStream`
 * pipeline.
 */

import { decodeManifest, type Manifest } from "./manifest.js";

/** Fetch a URL and decode it as a GPQM3 manifest. The response body is
 *  gzip-decompressed via the standard `DecompressionStream` API (Node 18+, all evergreen
 *  browsers) before decoding.
 *
 *  Revalidated with the server on every load (`cache: "no-cache"`, a `304` when unchanged):
 *  the manifest is what a publisher replaces when it rebuilds an artifact, and every byte
 *  offset the reader uses comes from it, so a stale browser copy -- kept for a year under
 *  `Cache-Control: immutable` -- would point those offsets into the wrong file. */
export async function readManifest(url: string): Promise<Manifest> {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`manifest ${res.status}`);
  if (!res.body) throw new Error("manifest response has no body");
  const raw = await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  return decodeManifest(raw);
}
