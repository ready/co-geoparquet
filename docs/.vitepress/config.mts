import { defineConfig, loadEnv } from "vitepress";
import { stageViewer, viewerDevServer } from "./stage-viewer.mts";

// Where the site will be served from. `/` for a custom domain or a user/org Pages site,
// `/co-geoparquet/` for a project Pages site (https://ready.github.io/co-geoparquet/). It has to be known at
// BUILD time — VitePress bakes it into every asset URL — so it is an env var the deploy
// workflow sets, not something detected at runtime.
// Normalised to exactly one leading and one trailing slash, because the deploy workflow
// derives it from actions/configure-pages, whose `base_path` is "/<repo>" or "" (no slashes
// to speak of), and VitePress requires "/x/" form.
const base = ("/" + (process.env.DOCS_BASE ?? "") + "/").replace(/\/{2,}/g, "/");

// Where the embedded viewer lives, as seen by the browser. Normally the staged copy on
// this same origin (see stage-viewer.mts). `VIEWER_DEV_URL=http://127.0.0.1:5199` points
// it at `node viewer/devserver.mjs` instead, which is the way to work on the viewer and
// the docs at once without restarting the docs server on every viewer edit.
const viewerBase = process.env.VIEWER_DEV_URL ?? "";

// Whether the bundled 47 MB Texas artifact is reachable from the embedded viewer, which is
// knowable here and only here:
//   * `vitepress dev` serves `viewer/` straight from the working tree (see
//     stage-viewer.mts's dev middleware), so it is there;
//   * `VIEWER_DEV_URL` points at `viewer/devserver.mjs`, which serves the repo too;
//   * a build stages it only when asked (`DOCS_VIEWER_DATA=1`) — see stage-viewer.mts for
//     why the default is off.
// Deciding it at config time rather than probing at runtime keeps a 404 out of the
// browser console on the deployed site, where the answer is a known "no".
const isDev = process.argv.includes("dev");
const viewerDataAvailable =
  Boolean(viewerBase) || isDev || process.env.DOCS_VIEWER_DATA === "1";

// Base URL of the bucket holding the published demo artifacts, without a trailing slash.
// Deliberately NOT hardcoded: a bucket hostname names whoever owns it, and this repository
// is public, so a fork gets a viewer with no remote presets rather than a dead link into
// someone else's account. Two ways to supply it, neither of which commits the hostname:
//   * `docs/.env.local` (gitignored) for working locally;
//   * the `COGP_ARTIFACT_BASE` repository variable, which `.github/workflows/docs.yml`
//     passes to the deploy build.
// Unset -> only the bundled local artifact is offered.
const artifactBase = (
  process.env.COGP_ARTIFACT_BASE ??
  loadEnv("", __dirname + "/..", "COGP_").COGP_ARTIFACT_BASE ??
  ""
).replace(/\/+$/, "");

export default defineConfig({
  base,
  srcDir: ".",
  title: "co-geoparquet",
  description:
    "Cloud-optimized GeoParquet: a Hilbert-ordered Parquet file plus a small binary " +
    "manifest, read straight from object storage over HTTP Range requests.",
  lang: "en-US",

  // A dead link is a broken promise in a spec, so let the build fail on one. Every page
  // here is either hand-written or one of the repo's own markdown files, so there is no
  // third-party markdown to make this unenforceable.
  ignoreDeadLinks: false,

  lastUpdated: true,
  cleanUrls: false, // GitHub Pages does not rewrite extensionless URLs.

  // The repo's markdown sources live directly in `docs/` and are served as pages
  // (`/FORMAT.html` etc.); these are the working files, not copies, so the spec a reader
  // sees on the site is the one the tests are written against.
  srcExclude: ["**/node_modules/**", "superpowers/**"],

  head: [
    // The docs are deployed to GitHub Pages, which runs Jekyll over the branch unless told
    // not to. `.nojekyll` at the repo root covers the no-build case; the workflow writes
    // one into the built site too (Jekyll drops files starting with `_`, and Vite emits
    // hashed assets under `assets/`, so this is cheap insurance).
    ["link", { rel: "icon", href: `${base}favicon.svg`, type: "image/svg+xml" }],
  ],

  themeConfig: {
    // Nav mirrors docs.protomaps.com's: the guide, the thing you can click, the source.
    nav: [
      { text: "Guide", link: "/guide/what-is-co-geoparquet", activeMatch: "^/(guide|FORMAT|MEASUREMENTS|WALKTHROUGH|BLG_TREE|reference)" },
      { text: "Viewer", link: "/viewer" },
      { text: "GitHub", link: "https://github.com/ready/co-geoparquet" },
    ],

    // One sidebar for the whole site: it is small enough to hold in view, and a reader
    // arriving on FORMAT.html from a search result should see where it sits.
    //
    // Pages that ARE the repo's own markdown files are linked at their real paths
    // (`/WALKTHROUGH`, `/BLG_TREE`, `/FORMAT`, `/MEASUREMENTS`) rather than
    // copied into `guide/` — the sidebar label is where the friendlier name lives.
    sidebar: [
      {
        text: "Introduction",
        items: [
          { text: "What is co-geoparquet?", link: "/guide/what-is-co-geoparquet" },
          { text: "Getting started", link: "/guide/getting-started" },
          { text: "Installing", link: "/guide/installing" },
          { text: "How a read works", link: "/WALKTHROUGH" },
        ],
      },
      {
        text: "Building artifacts",
        items: [
          { text: "Concepts", link: "/guide/concepts" },
          { text: "Creating artifacts", link: "/guide/creating-artifacts" },
          { text: "How builds use memory", link: "/guide/streaming" },
          { text: "Vertex importance (BLG-tree)", link: "/BLG_TREE" },
          { text: "Cloud storage", link: "/guide/cloud-storage" },
        ],
      },
      {
        text: "Rendering in the browser",
        items: [
          { text: "deck.gl layer", link: "/guide/deckgl-layer" },
          { text: "Attribute columns and styling", link: "/guide/attributes" },
          { text: "Simplify by zoom", link: "/guide/simplify" },
          { text: "Plain GeoParquet", link: "/guide/plain-geoparquet" },
          { text: "Bring your own reader", link: "/guide/byo-reader" },
          { text: "Errors", link: "/guide/errors" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Format specification", link: "/FORMAT" },
          { text: "Measurements", link: "/MEASUREMENTS" },
          { text: "Conformance fixtures", link: "/reference/conformance" },
        ],
      },
      {
        text: "Viewer",
        items: [{ text: "Live viewer", link: "/viewer" }],
      },
    ],

    // Local (build-time) index: the site is small, and it keeps the docs deployable to a
    // bucket with no search service behind them.
    search: { provider: "local" },

    socialLinks: [{ icon: "github", link: "https://github.com/ready/co-geoparquet" }],

    editLink: {
      pattern: "https://github.com/ready/co-geoparquet/edit/master/docs/:path",
      text: "Edit this page on GitHub",
    },

    outline: { level: [2, 3] },

    footer: {
      message: "MIT licensed.",
      copyright: "The Parquet file stays an ordinary GeoParquet file. Only the manifest is new.",
    },

    // Read by `ViewerFrame.vue`. These travel through `themeConfig` rather than a Vite
    // `define` so the component reads them the ordinary way (`useData().theme`) and the
    // values are visible in the page data rather than substituted into a bundle.
    viewerBase,
    viewerDataAvailable,
    artifactBase,
  },

  vite: {
    plugins: [viewerDevServer(base)],
  },

  // `buildEnd` runs after the site is written, which is exactly when the viewer can be
  // dropped in beside it without Vite trying to process 47 MB of Parquet as an asset.
  async buildEnd(siteConfig) {
    await stageViewer(siteConfig.outDir);
  },
});
