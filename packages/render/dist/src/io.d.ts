/**
 * Fetch + gunzip wrapper around {@link decodeManifest}.
 *
 * Deliberately thin: all the format logic lives in manifest.ts, which is pure and
 * synchronous and can be unit tested directly against fixture bytes. This file's only job
 * is turning a URL into decompressed bytes, via the same `fetch` + `DecompressionStream`
 * pipeline `viewer/gpq.js`'s `readManifest` uses.
 */
import { type Manifest } from "./manifest.js";
/** Fetch a URL and decode it as a GPQM3 (or legacy GPQM1) manifest. The response body is
 *  gzip-decompressed via the standard `DecompressionStream` API (Node 18+, all evergreen
 *  browsers) before decoding. */
export declare function readManifest(url: string): Promise<Manifest>;
//# sourceMappingURL=io.d.ts.map