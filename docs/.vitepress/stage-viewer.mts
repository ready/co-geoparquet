// Staging the demo viewer into the docs site.
//
// `docs/viewer.md` embeds `viewer/index.html` in an iframe, and that iframe has to be
// served by the SAME origin as the docs — a cross-origin iframe would work locally and
// then break the moment the docs are deployed. But the viewer is deliberately build-free:
// `viewer/app.js` reaches its layer by RELATIVE path,
//
//     import { COGeoParquetLayer } from "../packages/layers/dist/src/index.js";
//
// so the only staging that leaves that import untouched is to reproduce the repo's own
// shape inside the built site: `/viewer/` and `/packages/layers/dist/` as siblings. Doing
// it that way means the file the docs serve is byte-identical to the file `node
// viewer/devserver.mjs` serves, so there is exactly one viewer to debug.
//
// Two halves, because dev and build need different machinery:
//   * `viewerDevServer()` — a Vite plugin that serves those two trees in `vitepress dev`,
//     WITH `Range` support (Vite's static middleware has it for its own assets, but these
//     files are outside the project root, so we answer them ourselves).
//   * `stageViewer(outDir)` — called from VitePress's `buildEnd`, copies them into the
//     built site.
//
// Copying at `buildEnd` rather than dropping the files in `docs/public/` is deliberate:
// `public/` would mean a second, git-tracked copy of the viewer inside `docs/`, which is
// precisely the duplication the relative-import trick exists to avoid.

import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "vite";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Repo root — this file lives at `<root>/docs/.vitepress/`. */
export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

/** Whether to stage `viewer/data/tx.*` (47 MB) alongside the viewer.
 *
 *  Off by default, and the reason is measured, not aesthetic: GitHub Pages gzips
 *  `application/octet-stream`, which was observed on this very artifact — 47,558,256 B
 *  served as a 46,661,322 B `Content-Length` (docs/MEASUREMENTS.md, "Older
 *  measurements"). A gzipped Parquet makes every byte offset in the manifest point at the
 *  wrong bytes, so the bundled Texas preset cannot work on Pages however many megabytes
 *  we upload. It DOES work behind a host that leaves the bytes alone, so the staging is
 *  opt-in (`DOCS_VIEWER_DATA=1`) rather than removed. The S3 presets need none of
 *  this — they are read cross-origin straight from the bucket. */
import { ARTIFACTS } from "./artifacts.js";
import { artifactBase } from "./artifact-base.mts";

const STAGE_VIEWER_DATA = process.env.DOCS_VIEWER_DATA === "1";

/** The viewer's own files. `devserver.mjs` is a Node server, not a page asset,
 *  so it is not staged. */
const VIEWER_FILES = [
  "index.html",
  "viewer.css",
  "app.js",
  "deck-shim.js",
  "tooltip.js",
  "hilbert-overlay.js",
  "manifest-inspector.js",
];

/** What of `packages/layers/dist/src` the browser actually needs: the compiled modules and
 *  their source maps (492 KB). The `.d.ts` files are for TypeScript consumers and would add
 *  284 KB the browser never reads. */
const RENDER_DIST_KEEP = (name: string) => name.endsWith(".js") || name.endsWith(".js.map");

/** The TypeScript the source maps name. `layers.js.map` lists `../../src/layers.ts` with no
 *  inlined content, so without these (408 KB) devtools on the deployed viewer shows the
 *  compiled JS and nothing else — and being able to read the real source is most of why the
 *  viewer is embedded here at all. */
const RENDER_SRC_KEEP = (name: string) => name.endsWith(".ts");

const MIME: Record<string, string> = {
  ".ts": "text/plain; charset=utf-8", // source-map sources, read by devtools, never executed
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  // The two that matter: both must be served uncompressed and range-readable, or the
  // manifest's byte offsets stop describing the Parquet.
  ".gpqm": "application/octet-stream",
  ".parquet": "application/octet-stream",
};

/** The prefixes we serve, and where each maps to on disk. Anything else is left to Vite. */
const MOUNTS: ReadonlyArray<readonly [string, string]> = [
  ["/viewer/", path.join(REPO_ROOT, "viewer")],
  ["/packages/layers/dist/", path.join(REPO_ROOT, "packages", "layers", "dist")],
  ["/packages/layers/test/fixtures/", path.join(REPO_ROOT, "packages", "layers", "test", "fixtures")],
  // The TypeScript the compiled source maps name, served raw (Vite would otherwise
  // transform it) so devtools can show the real source next to the running module.
  ["/packages/layers/src/", path.join(REPO_ROOT, "packages", "layers", "src")],
];

// ---- dev ------------------------------------------------------------------------------

/**
 * Serve `viewer/` and `packages/layers/dist/` from the repo, with `Range`.
 *
 * `vitepress dev`'s own static middleware only reaches inside the Vite root (`docs/`), and
 * these files are outside it on purpose, so the iframe would 404 without this. Range
 * support is the part that is easy to skip and impossible to skip: the whole read path is
 * range requests, so a 200-with-the-whole-body answer makes the viewer silently read the
 * wrong bytes rather than fail.
 */
export function viewerDevServer(base: string): Plugin {
  return {
    name: "co-geoparquet:viewer-dev-server",
    // `configureServer` without a returned post-hook installs this middleware ahead of
    // Vite's own, which is what we want: Vite would answer `/viewer/...` with its SPA
    // fallback HTML (verified: 422 bytes of `text/html` for `tx.parquet`) rather than 404,
    // and a viewer handed HTML where it expected Parquet fails in a very confusing way.
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        // In dev VitePress serves under `base`, so requests arrive base-prefixed.
        let pathname = decodeURIComponent(url.pathname);
        if (base !== "/" && pathname.startsWith(base)) pathname = pathname.slice(base.length - 1);

        const mount = MOUNTS.find(([prefix]) => pathname.startsWith(prefix));
        if (!mount) return next();

        const [prefix, dir] = mount;
        const rel = pathname.slice(prefix.length);
        const file = path.join(dir, rel);
        // Path traversal: the resolved file must still be inside the mount.
        if (!file.startsWith(dir + path.sep)) return next();

        void sendFile(file, req, res).catch(next);
      });
    },
  };
}

/** A single file, honouring `Range: bytes=a-b`. */
async function sendFile(file: string, req: IncomingMessage, res: ServerResponse) {
  let size: number;
  let etag: string;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("not a file");
    size = stat.size;
    // The `ETag` the reader pins its reads to. mtime+size is enough for a dev server.
    etag = `"${stat.mtimeMs.toString(36)}-${size.toString(36)}"`;
  } catch {
    res.statusCode = 404;
    res.end(`co-geoparquet docs dev server: no such staged file: ${file}`);
    return;
  }

  res.setHeader("Content-Type", MIME[path.extname(file)] ?? "application/octet-stream");
  // Advertised unconditionally: the reader's byte probe looks for it, and a host that
  // serves ranges without saying so is indistinguishable from one that cannot.
  res.setHeader("Accept-Ranges", "bytes");
  // A staged copy of a working tree changes under the page; never let it be cached.
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("ETag", etag);

  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (!range) {
    res.setHeader("Content-Length", String(size));
    res.statusCode = 200;
    createReadStream(file).pipe(res);
    return;
  }

  // `bytes=-N` is the last N bytes (how a Parquet footer is read); `bytes=N-` is from N on.
  const [, rawStart, rawEnd] = range;
  let start = rawStart === "" ? size - Number(rawEnd) : Number(rawStart);
  let end = rawStart === "" || rawEnd === "" ? size - 1 : Number(rawEnd);
  start = Math.max(0, start);
  end = Math.min(size - 1, end);
  if (start > end) {
    res.statusCode = 416;
    res.setHeader("Content-Range", `bytes */${size}`);
    res.end();
    return;
  }

  res.statusCode = 206;
  res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  res.setHeader("Content-Length", String(end - start + 1));
  createReadStream(file, { start, end }).pipe(res);
}

// ---- build ----------------------------------------------------------------------------

/** Copy the viewer and the compiled layer into the built site, preserving the repo's own
 *  relative layout so `../packages/layers/dist/src/index.js` resolves unchanged. */
/**
 * Write `viewer/datasets.local.js` into the staged site.
 *
 * `/viewer.html` embeds the viewer and supplies the artifact through `?url=`, so it is fine
 * without this. `/viewer/index.html` opened DIRECTLY is not: its only built-in dataset is the
 * bundled Texas file, which a normal build does not stage (see `STAGE_VIEWER_DATA`), so it
 * would ask for `data/tx.gpqm` and take a 404 on a page that otherwise works.
 *
 * `bundledAvailable` is the half the viewer cannot work out for itself -- whether the file
 * behind its built-in dataset was actually staged -- and is what lets `app.js` pick a
 * default that exists. A hand-written local list (a developer's own `datasets.local.js`)
 * exports no such flag, so it keeps the bundled default, which is the right answer there.
 */
async function stageDatasetList(viewerOut: string): Promise<boolean> {
  const base = artifactBase();
  if (!base) return false;
  const entries = ARTIFACTS.map((a) => ({
    id: a.id,
    label: `${a.label} \u2014 ${a.detail}`,
    manifest: `${base}/${a.file}`,
  }));
  const body = [
    "// GENERATED by docs/.vitepress/stage-viewer.mts -- do not edit.",
    "// The artifact list for the staged standalone viewer, from COGP_ARTIFACT_BASE.",
    `export const bundledAvailable = ${STAGE_VIEWER_DATA};`,
    `export default ${JSON.stringify(entries, null, 2)};`,
    "",
  ].join("\n");
  await fs.writeFile(path.join(viewerOut, "datasets.local.js"), body, "utf8");
  return true;
}

export async function stageViewer(outDir: string) {
  const viewerOut = path.join(outDir, "viewer");
  await fs.mkdir(viewerOut, { recursive: true });
  for (const name of VIEWER_FILES) {
    await fs.copyFile(path.join(REPO_ROOT, "viewer", name), path.join(viewerOut, name));
  }

  const distOut = path.join(outDir, "packages", "layers", "dist", "src");
  await fs.mkdir(distOut, { recursive: true });
  const distSrc = path.join(REPO_ROOT, "packages", "layers", "dist", "src");
  // `dist/` is gitignored, so a fresh checkout has none until the layer is built. Both "no
  // directory" and "a directory with nothing in it" mean the same thing to a reader and get
  // the same instruction, rather than an ENOENT from inside the copy loop.
  const needsBuild = (why: string): Error =>
    new Error(
      `co-geoparquet docs: ${distSrc} ${why} — run \`npm install && npm run build\` in ` +
        `packages/layers before \`npm run docs:build\`, or the embedded viewer ships broken.`,
    );
  let names: string[];
  try {
    names = await fs.readdir(distSrc);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    throw needsBuild("does not exist");
  }
  let copied = 0;
  for (const name of names) {
    if (!RENDER_DIST_KEEP(name)) continue;
    await fs.copyFile(path.join(distSrc, name), path.join(distOut, name));
    copied++;
  }
  if (copied === 0) throw needsBuild("holds no compiled modules");

  // The TypeScript the staged source maps point at, at the path they point at.
  const srcOut = path.join(outDir, "packages", "layers", "src");
  await fs.mkdir(srcOut, { recursive: true });
  const srcDir = path.join(REPO_ROOT, "packages", "layers", "src");
  let sources = 0;
  for (const name of await fs.readdir(srcDir)) {
    if (!RENDER_SRC_KEEP(name)) continue;
    await fs.copyFile(path.join(srcDir, name), path.join(srcOut, name));
    sources++;
  }

  const viewerData = [
    "lines.gpqm", "lines.parquet", "attrs.gpqm", "attrs.parquet",
    "polygons_verr_lod.gpqm", "polygons_verr_lod.parquet", "plain_demo.parquet",
    ...(STAGE_VIEWER_DATA ? ["tx.gpqm", "tx.parquet"] : []),
  ];
  const fixtures = [
    "multipoint.gpqm", "multipoint.parquet", "multilinestring.gpqm",
    "multilinestring.parquet", "multipolygon-geoarrow.parquet",
  ];
  for (const [dir, files] of [
    ["viewer/data", viewerData],
    ["packages/layers/test/fixtures", fixtures],
  ] as const) {
    await fs.mkdir(path.join(outDir, dir), { recursive: true });
    for (const name of files) {
      await fs.copyFile(path.join(REPO_ROOT, dir, name), path.join(outDir, dir, name));
    }
  }

  const datasets = await stageDatasetList(viewerOut);

  console.log(
    `  co-geoparquet: staged viewer (${VIEWER_FILES.length} files) + ${copied} compiled modules + ` +
      `${sources} sources; viewer/data/tx.*: ${STAGE_VIEWER_DATA ? "staged" : "not staged"}; ` +
      (datasets
        ? `dataset list: ${ARTIFACTS.length} remote artifacts`
        : "dataset list: none (COGP_ARTIFACT_BASE unset)"),
  );
}
