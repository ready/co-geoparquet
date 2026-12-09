/**
 * Fetch + gunzip wrapper around {@link decodeManifest}.
 *
 * Deliberately thin: all the format logic lives in manifest.ts, which is pure and
 * synchronous and can be unit tested directly against fixture bytes. This file's only job
 * is turning a URL into decompressed bytes, via a standard `fetch` + `DecompressionStream`
 * pipeline.
 */

import { decodeManifest, type Manifest } from './manifest.js'

import type { FetchLike } from './net.js'

/** Fetch a URL and decode it as a GPQM3 manifest. The response body is
 *  gzip-decompressed via the standard `DecompressionStream` API (Node 18+, all evergreen
 *  browsers) before decoding.
 *
 *  Revalidated with the server on every load (`cache: "no-cache"`, a `304` when unchanged):
 *  the manifest is what a publisher replaces when it rebuilds an artifact, and every byte
 *  offset the reader uses comes from it, so a stale browser copy -- kept for a year under
 *  `Cache-Control: immutable` -- would point those offsets into the wrong file.
 *
 *  `fetch` defaults to the global one; `COGeoParquetSource` passes its own `fetch`
 *  so the manifest read goes through the same hook as every other request. Only the
 *  {@link FetchLike} subset is used, so the body is read whole (`arrayBuffer()`) and then
 *  decompressed -- a manifest is small, and a custom fetch need not expose a stream. */
export async function readManifest(
  url: string,
  options: {
    readonly fetch?: FetchLike | undefined
    readonly signal?: AbortSignal | undefined
  } = {}
): Promise<Manifest> {
  const { fetch: fetchImpl, signal } = options
  const res =
    fetchImpl === undefined
      ? await fetch(
          url,
          signal === undefined
            ? { cache: 'no-cache' }
            : { cache: 'no-cache', signal }
        )
      : await fetchImpl(url, { cache: 'no-cache', signal })
  if (!res.ok) throw new Error(`manifest ${res.status}`)
  const gzipped = await res.arrayBuffer()
  const raw = await new Response(
    new Response(gzipped).body!.pipeThrough(new DecompressionStream('gzip'))
  ).arrayBuffer()
  return decodeManifest(raw)
}
