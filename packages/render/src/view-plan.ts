/**
 * The seam between the manifest/query half of this package (`query.ts`'s `planView`,
 * already ported and tested) and its rendering half (`geoarrow.ts`'s Arrow adapter):
 * turn a `ViewPlan` into the per-level Arrow `RecordBatch`es a GeoArrow-consuming
 * deck.gl layer draws.
 *
 * Fetching the actual row bytes is deliberately NOT this package's job: this package has
 * no Parquet-reading dependency (see the module docstring in `geoarrow.ts`). The caller
 * supplies {@link RowGroupFetcher}, typically backed by a Parquet reader such as
 * hyparquet, and reports back already-decoded columns as a {@link FeatureBatch}.
 *
 * This module (like `geoarrow.ts`) is internal implementation detail, not exported from
 * `index.ts`'s public barrel -- `layers.ts`'s `COGeoParquetLayer` is the intended public
 * seam, and it deliberately does not surface geometry depth in its own props (see
 * {@link loadViewPlan}'s docstring for how depth is inferred instead of passed around).
 */
import type { Manifest, ManifestLayer } from "./manifest.js";
import { requireField } from "./manifest.js";
import type { ViewPlan } from "./query.js";
import type { FeatureBatch, GeometryDepth } from "./geoarrow.js";
import { buildRecordBatch, concatFeatureBatches, selectLevel } from "./geoarrow.js";
import type { RecordBatch } from "apache-arrow";

/** A contiguous run of file rows to fetch in one request: `[start, end)` in file row
 *  order, plus which row-group indices (within the layer) it covers. Mirrors
 *  `viewer/co-geoparquet-layer.js`'s row-group run-coalescing (`runsOf`/the inline loop
 *  in `getTileData`/`_load`): adjacent selected row groups are merged into one range so
 *  the caller issues one range read instead of one per row group. */
export interface RowRun {
  readonly start: number;
  readonly end: number;
  readonly rowGroupIndices: readonly number[];
}

/** Coalesce a layer's selected row-group indices into contiguous row runs, given the
 *  layer's `row_start`/`row_count` fields. Pure and depth-independent; exported so the
 *  coalescing behavior (the main source of "N row groups but should be fewer HTTP
 *  requests" bugs) can be tested on its own. */
export function runsForGroups(
  rowStart: Float64Array,
  rowCount: Float64Array,
  groups: readonly number[],
): RowRun[] {
  const runs: RowRun[] = [];
  for (const i of groups) {
    // Non-null: callers pass row-group indices that are valid for this layer, i.e.
    // within [0, rowStart.length) === [0, rowCount.length).
    const start = rowStart[i]!;
    const count = rowCount[i]!;
    const end = start + count;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.end === start) {
      runs[runs.length - 1] = { start: last.start, end, rowGroupIndices: [...last.rowGroupIndices, i] };
    } else {
      runs.push({ start, end, rowGroupIndices: [i] });
    }
  }
  return runs;
}

/** Fetch and decode one contiguous row run at a given LOD level. The caller (backed by
 *  whichever Parquet reader it chooses) is responsible for turning Parquet bytes into
 *  this shape -- see {@link FeatureBatch}'s docstring for exactly what that shape is.
 *
 *  `signal` is whatever was passed to {@link loadViewPlan}, forwarded unchanged. A fetcher
 *  that reads over the network should pass it to `fetch` so a superseded plan's reads are
 *  actually cancelled rather than merely ignored. */
export type RowGroupFetcher = (
  run: { level: number; start: number; end: number; signal?: AbortSignal },
) => Promise<FeatureBatch>;

/** Thrown by {@link loadViewPlan} when its `signal` aborts. Distinguishable from a real
 *  failure so a caller can drop it silently: a superseded plan is expected, not an error. */
export class PlanAbortedError extends Error {
  override readonly name = "PlanAbortedError";
  constructor(message = "view plan aborted") {
    super(message);
  }
}

/** True for both {@link PlanAbortedError} and the `AbortError` a cancelled `fetch` rejects
 *  with, so a caller can test one thing instead of two. */
export function isPlanAborted(e: unknown): boolean {
  if (e instanceof PlanAbortedError) return true;
  return typeof e === "object" && e !== null && "name" in e &&
    (e as { name?: unknown }).name === "AbortError";
}

/** One LOD level's contribution to a drawable view: the level index and the Arrow
 *  RecordBatch a GeoArrow-consuming deck.gl layer draws for it. */
export interface LevelBatch {
  readonly level: number;
  readonly batch: RecordBatch;
}

function rowFields(layer: ManifestLayer): { rowStart: Float64Array; rowCount: Float64Array } {
  return {
    rowStart: requireField(layer, "row_start", "number"),
    rowCount: requireField(layer, "row_count", "number"),
  };
}

/**
 * The manifest's geometry nesting depth (0 Point .. 3 MultiPolygon; see docs/FORMAT.md
 * "Output encoding") is fixed per dataset, but GPQM3 does not write it anywhere in the
 * manifest itself (confirmed against docs/FORMAT.md: the header's `kind` key only
 * distinguishes feature-grain from vertex-grain, not how deeply the latter nests). The
 * one place it IS observable is the shape of what a fetch actually returns: a
 * {@link FeatureBatch}'s `offsets.length` -- built by whichever Parquet reader the
 * caller supplies -- already tells you (0 offsets arrays means Point, 1 LineString, 2
 * Polygon, 3 MultiPolygon; see `geoarrow.ts`'s module docstring). So this is validated,
 * not merely cast: an out-of-range length is a caller bug worth failing loudly on rather
 * than silently mis-building a geometry column.
 */
function inferDepth(offsetsLength: number): GeometryDepth {
  if (offsetsLength === 0 || offsetsLength === 1 || offsetsLength === 2 || offsetsLength === 3) {
    return offsetsLength;
  }
  throw new Error(
    `loadViewPlan: a fetched FeatureBatch has ${offsetsLength} offsets levels, which is not a ` +
      "valid GeoArrow nesting depth (expected 0 Point .. 3 MultiPolygon)",
  );
}

/**
 * Turn a `ViewPlan` (from `planView`) into the per-level Arrow RecordBatches a
 * GeoArrow-consuming deck.gl layer draws. For each picked level: coalesce its selected
 * row groups into runs, fetch each run via `fetchRowGroup`, filter to rows actually at
 * that `lod_level` (cogp's own semantics -- see `geoarrow.ts`'s `selectLevel`), merge the
 * runs, and build one RecordBatch.
 *
 * `depth` is normally left `undefined` so it is inferred from what `fetchRowGroup`
 * actually returns (see {@link inferDepth}) -- this is what lets a caller (notably
 * `layers.ts`'s `COGeoParquetLayer`) pick a geometry family without knowing the depth
 * up front, keeping "depth" out of any public API. Passing it explicitly is still
 * supported for callers that already know it (and is exercised by this module's own
 * tests, which predate the inference and continue to pass an explicit depth).
 */
export async function loadViewPlan(
  manifest: Manifest,
  plan: ViewPlan,
  depth: GeometryDepth | undefined,
  fetchRowGroup: RowGroupFetcher,
  signal?: AbortSignal,
): Promise<readonly LevelBatch[]> {
  // A plan can be hundreds of row-group reads (a statewide line view is ~160 groups x 3
  // column chunks). Panning or zooming supersedes it immediately, and without cancellation
  // every one of those reads still runs to completion, holding connections and buffers --
  // a few seconds of zooming can exhaust the tab. Checking between runs stops the loop, and
  // forwarding `signal` to the fetcher lets already-issued reads be cancelled too.
  const abortIfCancelled = (): void => {
    if (signal?.aborted) throw new PlanAbortedError();
  };

  abortIfCancelled();
  const out: LevelBatch[] = [];
  for (const { level, groups } of plan.picked) {
    if (groups.length === 0) continue;
    // Non-null: level comes from plan.picked, built in query.ts from
    // manifest.layers[level] directly, so it is always a valid index.
    const layer = manifest.layers[level]!;
    const { rowStart, rowCount } = rowFields(layer);
    const runs = runsForGroups(rowStart, rowCount, groups);

    const parts: FeatureBatch[] = [];
    for (const run of runs) {
      abortIfCancelled();
      const rows = await fetchRowGroup(
        signal ? { level, start: run.start, end: run.end, signal }
               : { level, start: run.start, end: run.end });
      parts.push(selectLevel(rows, level));
    }
    abortIfCancelled();
    if (parts.length === 0) continue;
    const merged = concatFeatureBatches(parts);
    const mergedDepth = depth ?? inferDepth(merged.offsets.length);
    out.push({ level, batch: buildRecordBatch(mergedDepth, merged) });
  }
  return out;
}
