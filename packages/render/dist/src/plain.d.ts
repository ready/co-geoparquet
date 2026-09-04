import type { FetchLike } from "./buffer.js";
import type { COGeoParquetSource } from "./layer-support.js";
import type { GeometryDepth, GeometryFamily } from "./geoarrow.js";
import type { Bbox } from "./query.js";
import type { DrawableRowGroup } from "./view-plan.js";
/** The shape of a GeoParquet `geo` metadata block, as far as this module reads it. */
export interface GeoMetadataBlock {
    readonly primary_column?: string | undefined;
    readonly columns?: Record<string, {
        readonly encoding?: string;
        readonly bbox?: unknown;
    } | undefined> | undefined;
}
/** What the file's `geo` metadata says about its geometry column. */
export interface PlainGeometry {
    /** The column's own name -- `"geometry"` by GeoParquet convention, but a plain file may
     *  call it anything, and the name is what locates it in the table. */
    readonly column: string;
    readonly depth: GeometryDepth;
    /** The `geo` encoding string, verbatim and lower-cased. */
    readonly encoding: string;
    readonly extensionName: string;
    readonly family: GeometryFamily;
}
/**
 * Which column carries a plain GeoParquet's geometry and how it is encoded -- or an
 * {@link UnsupportedGeoParquetError} saying why the file cannot be drawn.
 *
 * The file's own `geo` metadata is the only thing that can answer: there is no manifest to
 * consult and nobody configured anything about this file, so unlike the manifest path there
 * is nothing to fall back TO. Hence a throw rather than an `undefined`, with the two cases
 * separated because they need different fixes:
 *
 *   - no readable `geo` metadata at all: the file may not be GeoParquet in any sense;
 *   - a `geo` encoding that is not one of the six GeoArrow ones -- in practice `wkb`, which
 *     is GeoParquet's own DEFAULT and therefore what most files in the wild carry.
 *     `@geoarrow/deck.gl-geoarrow` has no WKB support anywhere in its stack (see
 *     `layer-support.ts`'s `assertRenderableEncoding` for the same finding on the manifest
 *     side), so this is a hard no rather than a slow path.
 *
 * Called before a single row group is fetched, which is the point: finding out that a 2 GB
 * file cannot be drawn after downloading it would be the worst possible order.
 */
export declare function plainGeometry(geo: GeoMetadataBlock | null, parquetUrl: string): PlainGeometry;
/** `[west, south, east, north]` the file covers, from its `geo` metadata -- what frames it
 *  on load. `null` when it carries no readable bbox, in which case the caller should keep
 *  the camera where it is rather than guess. */
export declare function plainBbox(geo: GeoMetadataBlock | null, column: string): Bbox | null;
/** What {@link PlainSource.ready} resolves to -- the {@link COGeoParquetSource} contract
 *  plus the two things only this path knows: which column the file calls its geometry, and
 *  which GeoArrow encoding it is in. */
export interface PlainReady {
    readonly depth: GeometryDepth;
    readonly bbox: Bbox | null;
    readonly byteLength: number;
    /** Always `null`: reads on this path are UNPINNED (see the module docstring). */
    readonly etag: null;
    readonly rowGroupRows: readonly number[];
    readonly source: "plain";
    readonly footerReason: string;
    /** parquet-wasm's `ParquetMetaData` is a wasm handle rather than a plain object, and is
     *  freed with this source, so it is deliberately not surfaced. `null` keeps the
     *  {@link COGeoParquetSource} shape without handing out a pointer. */
    readonly metadata: null;
    readonly geometryColumn: string;
    readonly encoding: string;
}
/** A manifest-less GeoParquet, open and ready to stream. Satisfies
 *  {@link COGeoParquetSource} -- so `COGeoParquetLayer` reports it through `onFetcher` and
 *  a HUD reads `ready`/`schema()`/`stats()` off it exactly as on the manifest path -- plus
 *  {@link stream}, which replaces `view-plan.ts`'s `streamViewPlan` on this path. */
export interface PlainSource extends COGeoParquetSource {
    readonly ready: Promise<PlainReady>;
    /**
     * Every row group of the file, as one drawable Arrow batch each, in ARRIVAL order.
     *
     * The same contract `streamViewPlan` has, so the layer's consumer loop is unchanged:
     * `level` is always 0, `group` is the row-group index, and the reads are dispatched up
     * front (gated by `concurrency`) rather than per pull, so a consumer that spends a frame
     * drawing between items never gates the network.
     *
     * `signal` cancels: no further read is issued, results already in flight are dropped and
     * their wasm tables freed, and the generator ENDS rather than throwing -- a superseded
     * view is expected, and the layer discards a stale generation's results anyway.
     */
    stream(signal?: AbortSignal): AsyncGenerator<DrawableRowGroup, void, void>;
}
export interface PlainSourceOptions {
    /** The Parquet file. Must serve HTTP Range requests; cross-origin it must also allow the
     *  `Range` header and expose `Content-Range` via CORS -- for parquet-wasm's own reads as
     *  well as this module's size probe. */
    readonly parquetUrl: string;
    /** Row-group reads in flight at once; defaults to `buffer.ts`'s
     *  {@link DEFAULT_CONCURRENCY}. Each is one range request. */
    readonly concurrency?: number;
    /** Used for the size probe only -- parquet-wasm's own fetches are inside the wasm module
     *  and cannot be redirected. Injectable for auth headers or a proxy; the probe is the one
     *  request this module makes itself. */
    readonly fetchImpl?: FetchLike;
}
/**
 * Open a manifest-less GeoParquet file for reading.
 *
 * Returns immediately; `ready` resolves once the file has been sized, its Parquet metadata
 * read (by parquet-wasm, over ranges) and its `geo` metadata checked -- and REJECTS, before
 * any row group is fetched, if the geometry is something these layers cannot draw.
 *
 * `COGeoParquetLayer`'s `missingManifest: "plain"` is the intended caller; the whole-file
 * warning lives there, with the size this `ready` reports.
 */
export declare function openPlainParquet(options: PlainSourceOptions): PlainSource;
//# sourceMappingURL=plain.d.ts.map