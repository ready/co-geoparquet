/**
 * Where the demo artifacts are served from, resolved at build time.
 *
 * Node-only, and deliberately NOT in `artifacts.ts`: that module is imported by
 * `ViewerFrame.vue`, so it ends up in the browser bundle, and `node:url` + `loadEnv` in a
 * browser bundle is a build error. Only `config.mts` and `stage-viewer.mts` need this.
 *
 * Two sources, neither of which commits the hostname — a bucket name identifies its owner:
 * the process environment, which is how CI supplies it, and `docs/.env.local`, which is
 * gitignored and is how a checkout does. Shared rather than duplicated because reading
 * `process.env` alone gave the two consumers different answers, and the staged viewer came
 * out with no datasets on exactly the builds where the docs page had presets.
 */
import { fileURLToPath } from "node:url";

import { loadEnv } from "vitepress";

export function artifactBase(): string {
  const fromEnv = process.env.COGP_ARTIFACT_BASE;
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  const dotEnv = loadEnv("", fileURLToPath(new URL("..", import.meta.url)), "COGP_");
  return (dotEnv.COGP_ARTIFACT_BASE ?? "").replace(/\/+$/, "");
}
