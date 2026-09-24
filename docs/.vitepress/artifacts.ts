/**
 * The demo artifacts, in one place.
 *
 * Two things need this list and used to each carry their own copy: `ViewerFrame.vue`, which
 * renders the preset bar above the embedded viewer, and `stage-viewer.mts`, which writes the
 * staged viewer's own dataset list so that opening `/viewer/index.html` directly offers
 * something too. A list that exists twice drifts, and the drift shows up as a preset that
 * works in one place and 404s in the other.
 *
 * The BASE URL is deliberately not here. A bucket hostname names whoever owns it, and this
 * repository is public, so the host arrives at build time through `COGP_ARTIFACT_BASE` and
 * only the filenames are committed. Resolving it needs Node APIs, so it lives in
 * `artifact-base.mts`; this module stays importable from the browser bundle.
 */
export interface ArtifactPreset {
  /** Stable id, also the dataset id inside the viewer. */
  readonly id: string;
  /** What the picker shows. */
  readonly label: string;
  /** The second line in the preset bar: shape and size, so a reader can pick by cost. */
  readonly detail: string;
  /** Filename under the artifact base. */
  readonly file: string;
}

/** The six artifacts every number in `docs/MEASUREMENTS.md` is taken against, plus the two
 *  rebuilt with `--vertex-err` (the only ones where the simplify control does anything). */
export const ARTIFACTS: readonly ArtifactPreset[] = [
  { id: "ca-buildings", label: "CA buildings", detail: "16.1M MultiPolygon", file: "ca-buildings.gpqm" },
  { id: "ca-segments", label: "CA road segments", detail: "5.2M LineString", file: "ca-segments.gpqm" },
  { id: "ca-fabric", label: "CA fabric", detail: "10.1M points", file: "ca-fabric.gpqm" },
  { id: "la-buildings", label: "LA buildings", detail: "3.0M MultiPolygon", file: "la-buildings.gpqm" },
  { id: "la-buildings-verr", label: "LA buildings + vertex_err", detail: "3.0M MultiPolygon, simplify", file: "la-buildings-verr.gpqm" },
  { id: "la-segments", label: "LA road segments", detail: "682k LineString", file: "la-segments.gpqm" },
  { id: "la-segments-verr", label: "LA road segments + vertex_err", detail: "682k LineString, simplify", file: "la-segments-verr.gpqm" },
  { id: "overture-us", label: "Overture US places", detail: "125.4M points", file: "overture-us.gpqm" },
];
