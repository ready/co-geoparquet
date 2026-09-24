/**
 * Local-only dataset list for the standalone viewer. GITIGNORED.
 *
 * A bucket hostname names whoever owns it, so it does not belong in a public repository.
 * This file holds yours; `app.js` imports it if it is there and falls back to the bundled
 * artifact alone when it is not, so a fresh clone still works.
 *
 * Each entry is `{ id, label, manifest }` -- `manifest` being an absolute `.gpqm` URL, or a
 * path relative to `viewer/`. Copy `datasets.local.example.js` to start one.
 */
const BASE = "https://data.example.com/cogp";

export default [
  { id: "ca-buildings", label: "CA buildings — 16.1M polygons", manifest: `${BASE}/ca-buildings.gpqm` },
  { id: "ca-segments", label: "CA segments — 5.2M lines", manifest: `${BASE}/ca-segments.gpqm` },
  { id: "ca-fabric", label: "CA fabric — 10.1M points", manifest: `${BASE}/ca-fabric.gpqm` },
  { id: "la-buildings", label: "LA buildings — 3.0M polygons", manifest: `${BASE}/la-buildings.gpqm` },
  { id: "la-buildings-verr", label: "LA buildings +vertex_err", manifest: `${BASE}/la-buildings-verr.gpqm` },
  { id: "la-segments", label: "LA segments — 682k lines", manifest: `${BASE}/la-segments.gpqm` },
  { id: "la-segments-verr", label: "LA segments +vertex_err", manifest: `${BASE}/la-segments-verr.gpqm` },
  { id: "overture-us", label: "Overture US — 125.4M points", manifest: `${BASE}/overture-us.gpqm` },
];
