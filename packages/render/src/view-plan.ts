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
 *  this shape -- see {@link FeatureBatch}'s docstring for exactly what that shape is. */
export type RowGroupFetcher = (run: { level: number; start: number; end: number }) => Promise<FeatureBatch>;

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
 * Turn a `ViewPlan` (from `planView`) into the per-level Arrow RecordBatches a
 * GeoArrow-consuming deck.gl layer draws. For each picked level: coalesce its selected
 * row groups into runs, fetch each run via `fetchRowGroup`, filter to rows actually at
 * that `lod_level` (cogp's own semantics -- see `geoarrow.ts`'s `selectLevel`), merge the
 * runs, and build one RecordBatch.
 *
 * `depth` is the manifest's geometry nesting depth (0 Point .. 3 MultiPolygon; see
 * docs/FORMAT.md "Output encoding") -- fixed per dataset, so it is a parameter rather
 * than something inferred per row group.
 */
export async function loadViewPlan(
  manifest: Manifest,
  plan: ViewPlan,
  depth: GeometryDepth,
  fetchRowGroup: RowGroupFetcher,
): Promise<readonly LevelBatch[]> {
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
      const rows = await fetchRowGroup({ level, start: run.start, end: run.end });
      parts.push(selectLevel(rows, level));
    }
    if (parts.length === 0) continue;
    const merged = concatFeatureBatches(parts);
    out.push({ level, batch: buildRecordBatch(depth, merged) });
  }
  return out;
}
