<script setup lang="ts">
// The demo viewer, embedded.
//
// `viewer/index.html` is served from this same origin (staged into the built site by
// `.vitepress/stage-viewer.mts`), so the page works deployed and not only locally, and the
// viewer's own relative import of `../packages/layers/dist/src/layers.js` resolves with no
// edit to the viewer.

import { computed, ref } from "vue";
import { useData, withBase } from "vitepress";

const { theme } = useData();

/** `VIEWER_DEV_URL` (e.g. `http://127.0.0.1:5199`) points the iframe at the viewer's own
 *  dev server instead of the staged copy — handy while editing the viewer, and the only
 *  way to get the bundled Texas artifact under a server with Range support if the docs dev
 *  server is not the one serving it. Empty means "this origin". */
const viewerOrigin = computed(() => String(theme.value.viewerBase ?? "").replace(/\/+$/, ""));

const viewerHtml = computed(() =>
  viewerOrigin.value ? `${viewerOrigin.value}/viewer/index.html` : withBase("/viewer/index.html"),
);

/** Whether the bundled Texas artifact (47 MB, opt-in — see stage-viewer.mts) is reachable.
 *  Settled in `config.mts`, not probed here: on a deployed site the answer is a known "no",
 *  and a probe would put a 404 in every visitor's console to learn it. */
const texasAvailable = computed(() => theme.value.viewerDataAvailable !== false);

/** Base URL of the bucket holding the published demo artifacts, from `COGP_ARTIFACT_BASE`
 *  at build time (see `config.mts`). Empty in a fork, or in any build that does not set it:
 *  a bucket hostname identifies its owner, so this repository does not carry one, and a
 *  viewer without it simply offers the bundled artifact. */
const artifactBase = computed(() => String(theme.value.artifactBase ?? "").replace(/\/+$/, ""));

/** The remote artifacts every number in MEASUREMENTS.md is taken against, the LA buildings
 *  and LA road segments rebuilt with `--vertex-err` (the two presets where the simplify
 *  control does anything), plus the bundled local one. Row counts are from
 *  docs/MEASUREMENTS.md §1. The remote entries appear only when `artifactBase` is set. */
const REMOTE = [
  { id: "ca-buildings", label: "CA buildings", detail: "16.1M MultiPolygon", file: "ca-buildings.gpqm" },
  { id: "ca-segments", label: "CA road segments", detail: "5.2M LineString", file: "ca-segments.gpqm" },
  { id: "ca-fabric", label: "CA fabric", detail: "10.1M points", file: "ca-fabric.gpqm" },
  { id: "la-buildings", label: "LA buildings", detail: "3.0M MultiPolygon", file: "la-buildings.gpqm" },
  { id: "la-buildings-verr", label: "LA buildings + vertex_err", detail: "3.0M MultiPolygon, simplify", file: "la-buildings-verr.gpqm" },
  { id: "la-segments", label: "LA road segments", detail: "682k LineString", file: "la-segments.gpqm" },
  { id: "la-segments-verr", label: "LA road segments + vertex_err", detail: "682k LineString, simplify", file: "la-segments-verr.gpqm" },
  { id: "overture-us", label: "Overture US places", detail: "125.4M points", file: "overture-us.gpqm" },
];

/** No `url`: the viewer with no `?url=` loads its own bundled `data/tx.gpqm`. Its `?url=`
 *  handler only accepts absolute http(s) URLs, so this is how a same-origin relative
 *  artifact is selected — by not overriding the default. */
const LOCAL = { id: "tx", label: "Texas (bundled)", detail: "5M Overture points, local", url: null };

const presets = computed(() => [
  ...(artifactBase.value
    ? REMOTE.map((p) => ({ ...p, url: `${artifactBase.value}/${p.file}` }))
    : []),
  LOCAL,
]);

const selected = ref(presets.value[0]!.id);

/** True when this build has nothing the viewer could draw: no remote base configured, and
 *  the bundled artifact not staged. Pointing the iframe at the bundled artifact anyway just
 *  produces a 404 and an empty map, so the frame says what is missing instead. */
const nothingToShow = computed(
  () => !artifactBase.value && !texasAvailable.value,
);

function srcFor(withPicker: boolean) {
  const preset = presets.value.find((p) => p.id === selected.value) ?? presets.value[0]!;
  const query = new URLSearchParams();
  if (preset.url) query.set("url", preset.url);
  // The viewer's own default, set explicitly so a shared link is unambiguous.
  query.set("basemap", "vector");
  // The bar above IS the dataset picker on this page, so the embedded frame tells the viewer
  // to hide its own rather than show two. A new tab has no bar, so it keeps the dropdown.
  if (!withPicker) query.set("picker", "0");
  return `${viewerHtml.value}?${query}`;
}

/** The embedded frame: no dataset dropdown, because this page supplies the bar. */
const src = computed(() => srcFor(false));
/** The same artifact, opened on its own, where the viewer's dropdown is the only picker. */
const newTabSrc = computed(() => srcFor(true));

function choose(id: string) {
  if (id === "tx" && !texasAvailable.value) return;
  selected.value = id;
}
</script>

<template>
  <div class="viewer-shell">
    <div class="viewer-bar">
      <span class="viewer-bar-label">artifact</span>
      <button
        v-for="preset in presets"
        :key="preset.id"
        class="viewer-preset"
        :class="{ sel: preset.id === selected, dim: preset.id === 'tx' && !texasAvailable }"
        :title="
          preset.id === 'tx' && !texasAvailable
            ? 'viewer/data/tx.parquet was not staged into this site — run the docs dev server, or build with DOCS_VIEWER_DATA=1'
            : preset.url ?? 'bundled with the viewer'
        "
        @click="choose(preset.id)"
      >
        {{ preset.label }}<em>{{ preset.detail }}</em>
      </button>
      <a class="viewer-newtab" :href="newTabSrc" target="_blank" rel="noreferrer">open in a new tab ↗</a>
    </div>
    <p v-if="nothingToShow" class="viewer-empty">
      This build has no artifact to show. The bundled Texas file is not staged
      (<code>DOCS_VIEWER_DATA=1</code> stages it, at 47&nbsp;MB, and only on a host that
      serves it uncompressed), and no remote bucket is configured — set
      <code>COGP_ARTIFACT_BASE</code> to one serving the artifacts listed below. Running
      <code>npm run docs:dev</code> from <code>docs/</code> serves the bundled file and the
      viewer works straight away.
    </p>
    <iframe
      v-else
      class="viewer-frame"
      :src="src"
      title="co-geoparquet demo viewer"
      allow="fullscreen"
      referrerpolicy="no-referrer"
    />
  </div>
</template>

<style scoped>
/* Full-bleed: the doc layout centres its content in a column, and a map wants the window.
   `margin-left: calc(50% - 50vw)` escapes any parent padding without knowing what it is,
   and the negative top margin cancels `.VPDoc`'s own top padding (32px, 48px from 768px)
   so the frame starts flush under the nav and ends flush at the bottom of the viewport.
   If those paddings ever change the result is a small gap, not a broken page. */
.viewer-shell {
  --viewer-pull: 32px;
  width: 100vw;
  margin-left: calc(50% - 50vw);
  margin-top: calc(-1 * var(--viewer-pull));
  height: calc(100vh - var(--vp-nav-height));
  min-height: 420px;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--vp-c-divider);
  border-bottom: 1px solid var(--vp-c-divider);
}

.viewer-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  background: var(--vp-c-bg-soft);
  border-bottom: 1px solid var(--vp-c-divider);
}

.viewer-empty {
  margin: 0;
  padding: 24px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  font-size: 14px;
  line-height: 1.6;
}

.viewer-bar-label {
  font-size: 12px;
  color: var(--vp-c-text-3);
  margin-right: 2px;
}

.viewer-preset {
  font-size: 12px;
  line-height: 1.3;
  padding: 4px 9px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.viewer-preset:hover { border-color: var(--vp-c-brand-1); }
.viewer-preset.sel { border-color: var(--vp-c-brand-1); color: var(--vp-c-brand-1); }
.viewer-preset.dim { opacity: 0.45; cursor: not-allowed; }
.viewer-preset em {
  font-style: normal;
  color: var(--vp-c-text-3);
  margin-left: 6px;
  font-size: 11px;
}

.viewer-newtab {
  margin-left: auto;
  font-size: 12px;
  color: var(--vp-c-brand-1);
}

.viewer-frame {
  flex: 1 1 auto;
  width: 100%;
  border: 0;
  display: block;
}

@media (min-width: 768px) {
  .viewer-shell { --viewer-pull: 48px; }
}
</style>
