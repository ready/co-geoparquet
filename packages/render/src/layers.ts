/**
 * Picks the `@geoarrow/deck.gl-geoarrow` layer class that draws a given geometry depth.
 *
 * This is intentionally thin: `GeoArrowScatterplotLayer`/`GeoArrowPathLayer`/
 * `GeoArrowPolygonLayer` already ARE deck.gl `CompositeLayer`s that know how to read a
 * GeoArrow-typed Arrow column and draw it (see `geoarrow.ts`'s module docstring for what
 * was verified about their handling of our `struct<x,y>` separated-coordinate encoding).
 * This module's only job is picking the right one for a `RecordBatch` built by
 * `view-plan.ts`/`geoarrow.ts` and constructing it -- not a custom `TileLayer`/
 * `CompositeLayer` subclass of our own, which would just be indirection on top of layers
 * that already do the drawing.
 *
 * NOT unit-testable headlessly, for two independent reasons:
 *
 * 1. Constructing a deck.gl `Layer` outside a `LayerManager` (i.e. outside an actual
 *    `Deck`/`DeckGL` instance with a WebGL context) is not something `node --test` can
 *    exercise meaningfully -- deck.gl layers assert on `context`/`state` during their
 *    lifecycle, not just at construction, and doing that right requires a real GL context.
 * 2. `@geoarrow/deck.gl-geoarrow@0.4.1`'s published ESM build has a real bug: its
 *    `dist/layers/a5-layer.js` (transitively pulled in by importing anything from the
 *    package's barrel `dist/index.js`, since that barrel re-exports every layer including
 *    `GeoArrowA5Layer`) does `import { getPickingInfo } from "../utils/picking"` with no
 *    `.js` extension. That is invalid under plain Node ESM module resolution -- Node
 *    refuses to resolve it (`ERR_MODULE_NOT_FOUND`) -- though it presumably works under a
 *    bundler's more lenient resolver (webpack/esbuild/vite), which is likely why it
 *    shipped unnoticed. Confirmed directly: `node --input-type=module -e "import {
 *    GeoArrowScatterplotLayer } from '@geoarrow/deck.gl-geoarrow'"` fails with exactly
 *    this error, with no code of ours involved at all. This is why this module is NOT
 *    re-exported from `index.ts`'s main barrel (see the comment there) and is not
 *    exercised by `node --test`, which runs under plain Node with no bundler.
 *
 * `geoarrow.ts` and `view-plan.ts` carry this package's tested logic; this file is glue,
 * verified by typechecking only (moduleResolution: "bundler" in tsconfig.json tolerates
 * the missing extension the same way a real bundler would, so typechecking this file
 * does succeed even though running it under plain Node does not).
 */
import { GeoArrowPathLayer, GeoArrowPolygonLayer, GeoArrowScatterplotLayer } from "@geoarrow/deck.gl-geoarrow";
import type { CompositeLayer } from "@deck.gl/core";
import type { RecordBatch } from "apache-arrow";
import type { GeometryDepth } from "./geoarrow.js";

/** Construct the `@geoarrow/deck.gl-geoarrow` layer that draws `batch` at the given
 *  geometry `depth`. `batch` must carry a `geometry` field tagged with the matching
 *  `ARROW:extension:name` (as `geoarrow.ts`'s `buildRecordBatch` produces) so the layer's
 *  own auto-inference finds it -- no explicit `getPosition`/`getPath`/`getPolygon` is
 *  passed here, sidestepping the `ga.data.PointData` type/runtime mismatch documented in
 *  `geoarrow.ts`. */
export function layerForDepth(depth: GeometryDepth, id: string, batch: RecordBatch): CompositeLayer {
  switch (depth) {
    case 0:
      return new GeoArrowScatterplotLayer({ id, data: batch });
    case 1:
      return new GeoArrowPathLayer({ id, data: batch });
    case 2:
    case 3:
      return new GeoArrowPolygonLayer({ id, data: batch, filled: true, stroked: true });
  }
}
