#!/usr/bin/env node
/**
 * Zero-dependency static file server with HTTP Range support, for the @cogp/render demo
 * viewer. Serves the whole `~/cogp` repo root so the page can load:
 *
 *   - this viewer (viewer/index.html, viewer/app.js, viewer/data/*)
 *   - @cogp/render's compiled output directly by relative path
 *     (packages/render/dist/index.js, packages/render/dist/src/*.js) -- consuming it via
 *     a relative path, no npm publish or bundler needed, per this task's brief.
 *
 * Range support matters here specifically: hyparquet (and this format's whole design)
 * work by issuing byte-range GET requests against the companion Parquet file, so the demo
 * only means anything with a server that honors `Range` and returns 206 Partial Content.
 * Node's `fs.createReadStream({ start, end })` + a 206 response is all that requires.
 *
 * Usage: `node serve.mjs [port]` (default 5173), from anywhere -- ROOT below is resolved
 * from this file's own location, not the caller's cwd.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.argv[2]) || 5173;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".parquet": "application/octet-stream",
  ".gpqm": "application/octet-stream",
  ".map": "application/json",
};

function contentType(p) {
  return MIME[path.extname(p)] ?? "application/octet-stream";
}

const server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/viewer/index.html";
    const filePath = path.normalize(path.join(ROOT, rel));
    // Basic path-traversal guard: resolved path must stay under ROOT.
    if (!filePath.startsWith(ROOT)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) {
      res.writeHead(404).end(`not found: ${rel}`);
      return;
    }

    const headers = {
      "content-type": contentType(filePath),
      "accept-ranges": "bytes",
      "access-control-allow-origin": "*",
      "cache-control": "no-cache",
    };

    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m) {
        res.writeHead(416, { "content-range": `bytes */${stat.size}` }).end();
        return;
      }
      const start = m[1] === "" ? Math.max(0, stat.size - Number(m[2])) : Number(m[1]);
      const end = m[2] === "" ? stat.size - 1 : Math.min(Number(m[2]), stat.size - 1);
      if (start > end || start >= stat.size) {
        res.writeHead(416, { "content-range": `bytes */${stat.size}` }).end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        "content-range": `bytes ${start}-${end}/${stat.size}`,
        "content-length": end - start + 1,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.writeHead(200, { ...headers, "content-length": stat.size });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.writeHead(500).end(String(err instanceof Error ? err.stack : err));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`cogp viewer: http://127.0.0.1:${PORT}/viewer/index.html  (root: ${ROOT})`);
});
