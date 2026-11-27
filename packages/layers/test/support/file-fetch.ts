/**
 * Two ways for a test to serve fixture files over "HTTP", shared so each suite does not keep
 * its own copy:
 *
 *   - {@link fileServer}: an in-process `FetchLike` over one local file, answering the way S3
 *     does. No socket, so it is fast and every request is observable -- the manifest path's
 *     tests use it (hyparquet reads through an injected `fetchImpl`).
 *   - {@link httpFileServer}: a real `node:http` listener over a directory. Needed wherever
 *     parquet-wasm reads: it owns its fetches inside the wasm module, so nothing short of a
 *     real listener can serve it.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createReadStream, existsSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";

import type { FetchLike } from "../../src/buffer.js";

/** One request a {@link fileServer} saw. */
export interface SeenRequest {
  readonly url: string;
  readonly method: string;
  readonly range: string | null;
}

/**
 * A `fetch` that serves a local file the way S3 does: `bytes=a-b` -> 206 with
 * `Content-Range`, HEAD -> 200 with `Content-Length`, a plain GET -> 200 with the whole
 * body, plus an `ETag` and `If-Match` enforcement (412) so the pinning path is the real one
 * rather than a stub.
 */
export function fileServer(filePath: string, options: {
  /** What the object's ETag is right now -- a function so a test can change it mid-session. */
  etag?: () => string | null;
  /** Called with the resolved range before each read, e.g. to abort a plan mid-flight. */
  onRead?: (start: number, end: number) => void;
} = {}) {
  const fd = openSync(filePath, "r");
  const size = statSync(filePath).size;
  const currentEtag = options.etag ?? (() => '"tx-v1"');
  const ranges: [number, number][] = [];
  const ifMatches: (string | undefined)[] = [];
  const requests: SeenRequest[] = [];
  const impl: FetchLike = (url, init = {}) => {
    const headers = init.headers ?? {};
    const etag = currentEtag();
    requests.push({ url, method: init.method ?? "GET", range: headers["Range"] ?? null });
    const respond = (status: number, hdrs: Record<string, string>, body?: Buffer) => Promise.resolve({
      status, ok: status >= 200 && status < 300,
      headers: {
        get: (name: string) => {
          const found = Object.entries(hdrs).find(([k]) => k.toLowerCase() === name.toLowerCase());
          return found?.[1] ?? null;
        },
      },
      arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(
        body
          ? new Uint8Array(body).slice().buffer
          : new ArrayBuffer(0)),
    });

    const etagHeaders = etag === null ? {} : { ETag: etag };
    if (init.method === "HEAD") {
      return respond(200, { "Content-Length": String(size), ...etagHeaders });
    }
    const ifMatch = headers["If-Match"];
    ifMatches.push(ifMatch);
    if (ifMatch !== undefined && etag !== null && ifMatch !== etag) {
      return respond(412, etagHeaders);
    }
    const range = headers["Range"];
    if (range === undefined) {
      const buf = Buffer.allocUnsafe(size);
      readSync(fd, buf, 0, size, 0);
      return respond(200, { "Content-Length": String(size), ...etagHeaders }, buf);
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m) return respond(416, etagHeaders);
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), size - 1);
    ranges.push([start, end + 1]);
    const buf = Buffer.allocUnsafe(end - start + 1);
    readSync(fd, buf, 0, buf.length, start);
    options.onRead?.(start, end + 1);
    return respond(206, {
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": String(buf.length),
      ...etagHeaders,
    }, buf);
  };
  return { impl, ranges, ifMatches, requests, size };
}

/**
 * One `FetchLike` over several {@link fileServer}s, routed by the URL's last path segment
 * (`https://host/tx.gpqm` -> `routes["tx.gpqm"]`). Anything unrouted answers 404, which is
 * what a companion-manifest probe must see for a file that has none.
 */
export function routedFetch(routes: Readonly<Record<string, FetchLike>>): FetchLike {
  return (url, init) => {
    const name = url.split(/[?#]/)[0]!.split("/").pop() ?? "";
    const route = routes[name];
    if (route !== undefined) return route(url, init);
    return Promise.resolve({
      status: 404, ok: false,
      headers: { get: () => null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    });
  };
}

/**
 * A real range server over `dir`, recording every request it saw.
 *
 * Range semantics are not optional: object_store asks `HEAD` for the size, then reads the
 * footer in two ranges, then one range per row group -- so a server that ignored `Range`
 * would turn every row-group read into a whole-file download and byte assertions would pass
 * for the wrong reason.
 */
export async function httpFileServer(dir: string): Promise<{
  origin: string;
  seen: { method: string; path: string; range: string | null }[];
  bytes: number;
  close: () => Promise<void>;
}> {
  const seen: { method: string; path: string; range: string | null }[] = [];
  let bytes = 0;
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? "/").replace(/^\//, "").split("?")[0]!);
    const file = path.join(dir, name);
    seen.push({ method: req.method ?? "GET", path: name, range: req.headers.range ?? null });
    if (!file.startsWith(dir) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const size = statSync(file).size;
    res.setHeader("Accept-Ranges", "bytes");
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (match) {
      const start = Number(match[1]);
      const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
      bytes += end - start + 1;
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": end - start + 1,
        ETag: '"plain-test"',
      });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    // A HEAD gets these headers and no body (node suppresses it), which is what
    // object_store's size probe wants; a bodied GET is the fallback nothing here uses.
    if (req.method !== "HEAD") bytes += size;
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": size,
      ETag: '"plain-test"',
    });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    get bytes() { return bytes; },
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}
