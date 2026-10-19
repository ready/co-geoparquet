/**
 * The static viewer server plus a log sink, for reproducing browser-side bugs.
 *
 * The zoom crash cannot be reproduced from an automated browser: neither synthetic
 * `WheelEvent`s nor Playwright's `page.mouse.wheel()` move deck.gl's camera in headless
 * Chrome, so every "stress test" against it measured nothing. A human zooming in a real
 * browser is the only way to trigger it, which means the diagnostics have to travel back
 * out of the page.
 *
 * `POST /log` appends one JSON line per beacon to a file. Beacons are sent with
 * `navigator.sendBeacon`, which the browser flushes even as the page is being torn down --
 * so the last line before a crash is the state that caused it, which a console-only
 * approach loses when the tab dies.
 *
 *   node viewer/devserver.mjs [port] [logfile]
 *   open http://127.0.0.1:<port>/viewer/index.html?log=1
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.argv[2]) || 5199;
const LOG = process.argv[3] || path.join(ROOT, "viewer-debug.log");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".parquet": "application/octet-stream",
  ".gpqm": "application/octet-stream",
  ".map": "application/json",
  ".css": "text/css; charset=utf-8",
};

const log = fs.createWriteStream(LOG, { flags: "a" });
let beacons = 0;
let lastPrinted = 0;

/** One line per beacon, and a compact console summary so the operator sees it live. */
function record(entry) {
  beacons++;
  log.write(JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n");
  const d = entry.diag || {};
  // Print every beacon that looks interesting, and otherwise at most one per second, so a
  // 20-second zoom does not scroll the signal off the screen.
  const interesting = entry.kind !== "tick" || (d.inflightNow ?? 0) > 24 ||
                      (d.failed ?? 0) > 0 || entry.error;
  const now = Date.now();
  if (!interesting && now - lastPrinted < 1000) return;
  lastPrinted = now;
  const heap = d.heapMB !== undefined ? `${d.heapMB}/${d.heapLimitMB}MB` : "?";
  console.log(
    `[${String(beacons).padStart(4)}] ${String(entry.kind).padEnd(8)} ` +
    `plans=${String(d.plans ?? "-").padStart(4)} inflight=${String(d.inflightNow ?? "-").padStart(4)} ` +
    `peak=${String(d.peakInflight ?? "-").padStart(4)} req=${String(d.requests ?? "-").padStart(6)} ` +
    `abort=${String(d.aborted ?? "-").padStart(6)} fail=${String(d.failed ?? "-").padStart(4)} ` +
    `heap=${heap.padStart(12)} ${entry.error ? "ERROR: " + entry.error : ""}`);
}

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/log") {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on("end", () => {
      try { record(JSON.parse(body)); } catch { record({ kind: "unparseable", raw: body.slice(0, 400) }); }
      res.writeHead(204).end();
    });
    return;
  }
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/viewer/index.html";
    const filePath = path.normalize(path.join(ROOT, rel));
    if (!filePath.startsWith(ROOT)) return void res.writeHead(403).end("forbidden");
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) {
      // `viewer/datasets.local.js` is an OPTIONAL, gitignored local dataset list that
      // `app.js` reaches through a dynamic import. Answering with an empty module rather
      // than a 404 keeps the console clean on a clone that has not made one; app.js handles
      // either outcome identically.
      if (rel === "/viewer/datasets.local.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        return void res.end("export default [];\n");
      }
      return void res.writeHead(404).end(`not found: ${rel}`);
    }

    const type = MIME[path.extname(filePath)] ?? "application/octet-stream";
    // An ETag, and `If-Match` enforcement, so the local artifacts are read the way an S3
    // one is -- including the version PIN. @ready.net/co-geoparquet-layers's `buffer.ts` pins every range read
    // to the ETag its byte-length probe saw, and a host that sends none leaves the session
    // UNPINNED: an artifact rebuilt under the same path mid-session would then be read as a
    // mix of old cached ranges and new ones, silently. Without this the local viewer could
    // never exercise the pinned path at all. (The demo bucket now allows `If-Match`
    // cross-origin too -- its CORS answers a preflight with `Access-Control-Allow-Headers:
    // range, if-match, if-none-match` -- but it allowed `range` alone for most of this
    // project's life, and a host that does refuses the preflight and sends the reader down
    // the response-ETag fallback; see `RangeBufferOptions.ifMatch`.)
    // mtime+size is the standard weak-but-adequate derivation: rebuilding a file changes it.
    const etag = `"${stat.mtimeMs.toString(36)}-${stat.size.toString(36)}"`;
    if (req.headers["if-match"] !== undefined && req.headers["if-match"] !== etag) {
      return void res.writeHead(412, { etag, "cache-control": "no-store" }).end();
    }
    // Range support is not optional here: the whole format depends on it, and the local
    // Texas artifact is read exactly the way an S3 one would be.
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m) {
        const size = stat.size;
        let start = m[1] === "" ? size - Number(m[2]) : Number(m[1]);
        let end = m[1] === "" || m[2] === "" ? size - 1 : Number(m[2]);
        start = Math.max(0, Math.min(start, size - 1));
        end = Math.max(start, Math.min(end, size - 1));
        res.writeHead(206, {
          "content-type": type,
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${size}`,
          "content-length": end - start + 1,
          etag,
          "cache-control": "no-store",   // never serve a stale app.js while debugging
        });
        return void fs.createReadStream(filePath, { start, end }).pipe(res);
      }
    }
    res.writeHead(200, {
      "content-type": type, "accept-ranges": "bytes",
      "content-length": stat.size, etag, "cache-control": "no-store",
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.writeHead(500).end(String(err instanceof Error ? err.stack : err));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`\ncogp debug server\n  viewer : http://127.0.0.1:${PORT}/viewer/index.html?log=1`);
  console.log(`  log    : ${LOG}`);
  console.log(`  root   : ${ROOT}`);
  console.log(`\nOpen the viewer with ?log=1, zoom hard, and watch the lines below.`);
  console.log(`The column that matters is 'inflight' -- if it climbs and stays high,`);
  console.log(`superseded plans are still fetching.\n`);
});
