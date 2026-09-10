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

const S3 = "https://463002504035-maptiler-engine.s3.amazonaws.com/cogp";

/** The six public artifacts every number in MEASUREMENTS.md is taken against, the LA
 *  buildings and LA road segments rebuilt with `--vertex-err` (the two presets where the
 *  simplify control does anything), plus the bundled local one. Row counts are from
 *  docs/MEASUREMENTS.md §1. */
const presets = [
  { id: "ca-buildings", label: "CA buildings", detail: "16.1M MultiPolygon", url: `${S3}/ca-buildings.gpqm` },
  { id: "ca-segments", label: "CA road segments", detail: "5.2M LineString", url: `${S3}/ca-segments.gpqm` },
  { id: "ca-fabric", label: "CA fabric", detail: "10.1M points", url: `${S3}/ca-fabric.gpqm` },
  { id: "la-buildings", label: "LA buildings", detail: "3.0M MultiPolygon", url: `${S3}/la-buildings.gpqm` },
  { id: "la-buildings-verr", label: "LA buildings + vertex_err", detail: "3.0M MultiPolygon, simplify", url: `${S3}/la-buildings-verr.gpqm` },
  { id: "la-segments", label: "LA road segments", detail: "682k LineString", url: `${S3}/la-segments.gpqm` },
  { id: "la-segments-verr", label: "LA road segments + vertex_err", detail: "682k LineString, simplify", url: `${S3}/la-segments-verr.gpqm` },
  { id: "overture-us", label: "Overture US places", detail: "125.4M points", url: `${S3}/overture-us.gpqm` },
  // No `url`: the viewer with no `?url=` loads its own bundled `data/tx.gpqm`. Its
  // `?url=` handler only accepts absolute http(s) URLs, so this is how a same-origin
  // relative artifact is selected — by not overriding the default.
  { id: "tx", label: "Texas (bundled)", detail: "5M Overture points, local", url: null },
];

const selected = ref(presets[0]!.id);

const src = computed(() => {
  const preset = presets.find((p) => p.id === selected.value) ?? presets[0]!;
  const query = new URLSearchParams();
  if (preset.url) query.set("url", preset.url);
  // The viewer's own default, set explicitly so a shared link is unambiguous.
  query.set("basemap", "vector");
  return `${viewerHtml.value}?${query}`;
});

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
      <a class="viewer-newtab" :href="src" target="_blank" rel="noreferrer">open in a new tab ↗</a>
    </div>
    <iframe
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

.viewer-bar-label {
  font-size: 11px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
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
