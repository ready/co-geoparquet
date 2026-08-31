/**
 * Fetch + gunzip wrapper around {@link decodeManifest}.
 *
 * Deliberately thin: all the format logic lives in manifest.ts, which is pure and
 * synchronous and can be unit tested directly against fixture bytes. This file's only job
 * is turning a URL into decompressed bytes, via the same `fetch` + `DecompressionStream`
 * pipeline `viewer/gpq.js`'s `readManifest` uses.
 */
import { decodeManifest } from "./manifest.js";
/** Fetch a URL and decode it as a GPQM3 (or legacy GPQM1) manifest. The response body is
 *  gzip-decompressed via the standard `DecompressionStream` API (Node 18+, all evergreen
 *  browsers) before decoding. */
export async function readManifest(url) {
    const res = await fetch(url);
    if (!res.ok)
        throw new Error(`manifest ${res.status}`);
    if (!res.body)
        throw new Error("manifest response has no body");
    const raw = await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    return decodeManifest(raw);
}
//# sourceMappingURL=io.js.map