import type { CompositeLayer } from "@deck.gl/core";
import type { RecordBatch } from "apache-arrow";
import type { GeometryDepth } from "./geoarrow.js";
/** Construct the `@geoarrow/deck.gl-geoarrow` layer that draws `batch` at the given
 *  geometry `depth`. `batch` must carry a `geometry` field tagged with the matching
 *  `ARROW:extension:name` (as `geoarrow.ts`'s `buildRecordBatch` produces) so the layer's
 *  own auto-inference finds it -- no explicit `getPosition`/`getPath`/`getPolygon` is
 *  passed here, sidestepping the `ga.data.PointData` type/runtime mismatch documented in
 *  `geoarrow.ts`. */
export declare function layerForDepth(depth: GeometryDepth, id: string, batch: RecordBatch): CompositeLayer;
//# sourceMappingURL=layers.d.ts.map