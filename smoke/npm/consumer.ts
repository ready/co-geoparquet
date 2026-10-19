/**
 * A consumer of the PUBLISHED package, compiled with `tsc --noEmit` against the installed
 * tarball. This is the check `smoke.test.mjs` cannot make: it covers `./layers`, whose
 * required peer ships bundler-only specifiers that Node's ESM resolver will not load, and it
 * is the only thing that exercises the shipped `.d.ts` files - a package can import perfectly
 * at runtime and still be unusable in a typed project because `types` points at a file that
 * was never packed, or an exported type moved.
 *
 * `moduleResolution: "bundler"` (set in the generated tsconfig) is what Vite, Next and
 * esbuild-based apps use, so this resolves the `exports` map exactly as a real app does.
 *
 * Nothing here runs. Every line exists to make the compiler read one more part of the
 * published type surface.
 */
import {
  decodeManifest,
  readManifest,
  planView,
  hilbertRanges,
  lonlatToXY,
  requireField,
  geometrySpan,
  VERSION,
} from "@ready.net/co-geoparquet-layers";
import type {
  Manifest,
  ViewPlan,
  PlanViewOptions,
  Bbox,
  HilbertRange,
  RowGroupFetcher,
} from "@ready.net/co-geoparquet-layers";

import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";
import type { COGeoParquetLayerProps } from "@ready.net/co-geoparquet-layers/layers";

import { parquetColumns, geoMetadata, rowsToFeatureBatch } from "@ready.net/co-geoparquet-layers/hyparquet";
import { openPlainParquet } from "@ready.net/co-geoparquet-layers/plain";
import type { PlainSource } from "@ready.net/co-geoparquet-layers/plain";

const version: string = VERSION;

export async function usesTheApi(url: string, bytes: ArrayBuffer, bbox: Bbox) {
  const manifest: Manifest = decodeManifest(bytes);
  const fetched: Manifest = await readManifest(url);
  const rowCount: Float64Array = requireField(manifest.layers[0]!, "row_count", "number");
  const span = geometrySpan(manifest.layers[0]!, 0);

  const [west, south, east, north] = bbox;
  const ranges: readonly HilbertRange[] = hilbertRanges(west, south, east, north, { maxRanges: 16 });

  const options: PlanViewOptions = { maxDilation: 1024, maxDepth: 14 };
  const plan: ViewPlan = planView(manifest, bbox, 8 * 1024 * 1024, options);

  // Deck.gl layer constructors take partial props - this is the call a consumer writes, and
  // `Partial<COGeoParquetLayerProps>` is how an app types a props object it passes around.
  const props: Partial<COGeoParquetLayerProps> = { id: "smoke", manifestUrl: url };
  const layer: COGeoParquetLayer = new COGeoParquetLayer({ id: "smoke", manifestUrl: url });
  layer.setState(props);

  return { version, manifest, fetched, rowCount, span, ranges, plan, layer };
}

export function usesTheReaderApis(metadata: Parameters<typeof parquetColumns>[0], url: string) {
  const columns = parquetColumns(metadata);
  const geo = geoMetadata(metadata);
  const source: PlainSource = openPlainParquet({ parquetUrl: url });
  const batch: typeof rowsToFeatureBatch = rowsToFeatureBatch;
  const fetcher: RowGroupFetcher | undefined = undefined;
  const xy = lonlatToXY(-118.2, 34.05);
  return { columns, geo, source, batch, fetcher, xy };
}
