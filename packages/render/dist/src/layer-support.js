import { EXTENSION_NAME_BY_DEPTH, FAMILY_BY_DEPTH } from "./geoarrow.js";
/**
 * Validate and normalize `COGeoParquetLayer`'s `manifestUrl` / `manifest` props: exactly
 * one of the two must be supplied. Split out as its own pure function so this validation
 * -- easy to get subtly wrong, e.g. silently preferring one prop when both are set -- is
 * unit-testable without constructing the layer itself.
 */
export function resolveManifestSource(props) {
    const hasUrl = props.manifestUrl !== undefined && props.manifestUrl !== null;
    const hasManifest = props.manifest !== undefined && props.manifest !== null;
    if (hasUrl === hasManifest) {
        throw new Error("COGeoParquetLayer: exactly one of `manifestUrl` or `manifest` must be supplied" +
            (hasUrl ? " (both were)" : " (neither was)"));
    }
    if (hasUrl) {
        // Non-null: hasUrl is true only when props.manifestUrl is neither undefined nor null.
        return { kind: "url", url: props.manifestUrl };
    }
    // Non-null: hasManifest is true only when props.manifest is neither undefined nor null
    // (the `if` above returned already when hasUrl, so this branch means hasManifest).
    return { kind: "inline", manifest: props.manifest };
}
/**
 * Guard against artifacts `@geoarrow/deck.gl-geoarrow` cannot render at all.
 *
 * That package recognises exactly six `geoarrow.*` extension names (point, linestring,
 * polygon, multipoint, multilinestring, multipolygon) -- verified directly against its
 * compiled source and `@geoarrow/geoarrow-js`'s: there is no WKB handling anywhere in
 * either package. A manifest whose header declares `encoding: "wkb"` (docs/FORMAT.md
 * "Output encoding") therefore describes a companion Parquet file
 * (`geometry: binary`, plain WKB) these layers cannot read at all -- without this guard,
 * `COGeoParquetLayer` would fetch real bytes, decode them, and silently render nothing,
 * with no indication why.
 *
 * A second, DISTINCT failure mode: a missing `encoding` key is not a third valid value --
 * per FORMAT.md's "Backward compatibility" note, it means the companion Parquet predates
 * the `encoding` key entirely and uses the older quantized `x: int32, y: int32` column
 * layout, not the `geometry: struct<x, y>` GeoArrow layout `encoding: "geoarrow"`
 * describes. That is equally unrenderable by these layers, but for a different reason
 * (wrong column layout entirely, not "right layout, unsupported encoding"), so it gets
 * its own message rather than being folded into the `"wkb"` case -- a caller fixing the
 * problem needs to know which one they hit. (A concurrent writer-side fix is making this
 * absent case rarer for freshly-built streaming point artifacts, but manifests written
 * before that fix, or by other producers, still exist and must still be caught here.)
 *
 * Called from `layers.ts`'s `_openManifest`, for both `manifestUrl`- and
 * `manifest`-supplied sources (see `resolveManifestSource`) -- a caller who already has a
 * decoded `Manifest` in hand bypasses `io.ts`'s `readManifest` entirely, so the guard
 * cannot live there alone; it has to run wherever `COGeoParquetLayer` actually obtains its
 * manifest. Kept here (not inline in the untestable `layers.ts`) so both rejection paths,
 * and the accepting `"geoarrow"` case, are exercised directly under `node --test`.
 */
export function assertRenderableEncoding(header) {
    const encoding = header.encoding;
    if (encoding === "geoarrow")
        return;
    if (encoding === undefined) {
        throw new Error("COGeoParquetLayer: this manifest's header has no `encoding` key, which means (per " +
            "docs/FORMAT.md's 'Backward compatibility' note) the companion Parquet file predates " +
            "that key and uses the legacy quantized `x: int32, y: int32` column layout -- not the " +
            "`geometry: struct<x, y>` GeoArrow layout these layers read. Rebuild the artifact with " +
            "a current `cogp build` (which always writes `encoding` for feature-grain output), e.g. " +
            "`cogp build <input> <output> --encoding geoarrow`.");
    }
    if (encoding === "wkb") {
        throw new Error('COGeoParquetLayer: this manifest declares encoding "wkb", but @geoarrow/deck.gl-geoarrow ' +
            "recognises only its six geoarrow.* extension types (point, linestring, polygon, " +
            "multipoint, multilinestring, multipolygon) -- it has no WKB support at all, so a " +
            "WKB-encoded artifact cannot be rendered by these layers. Rebuild with GeoArrow encoding " +
            "instead: `cogp build <input> <output> --encoding geoarrow`.");
    }
    throw new Error(`COGeoParquetLayer: this manifest declares unrecognized encoding ${JSON.stringify(encoding)} -- ` +
        'expected "geoarrow" (the only encoding these layers can render), or no `encoding` key at ' +
        "all (legacy quantized layout, also unrenderable -- see the no-`encoding` case).");
}
/** Turn a deck.gl `Viewport.getBounds()` tuple (`[minX, minY, maxX, maxY]` in the
 *  viewport's own coordinate space, which for a `WebMercatorViewport` is lon/lat) into
 *  the `Bbox` shape `query.ts`'s `planView` expects (`[west, south, east, north]`).
 *  Trivial today, but named and tested so the seam between "what the viewport reports"
 *  and "what plan-building expects" is an explicit, checked assumption rather than an
 *  inline tuple reinterpretation at the call site -- exactly the kind of off-by-one-arg
 *  mistake that turns into a wrong fetch. */
export function viewportBoundsToBbox(bounds) {
    const [west, south, east, north] = bounds;
    return [west, south, east, north];
}
const DEPTHS = [0, 1, 2, 3];
/** `ARROW:extension:name` -> `GeometryFamily`, the reverse of `geoarrow.ts`'s
 *  `EXTENSION_NAME_BY_DEPTH`/`FAMILY_BY_DEPTH` composed together. */
const FAMILY_BY_EXTENSION_NAME = new Map(DEPTHS.map((depth) => [EXTENSION_NAME_BY_DEPTH[depth], FAMILY_BY_DEPTH[depth]]));
/**
 * Determine which `GeometryFamily` a `RecordBatch` built by `geoarrow.ts`'s
 * `buildRecordBatch` carries, by reading its `geometry` field's `ARROW:extension:name`
 * metadata -- the same tag `@geoarrow/deck.gl-geoarrow`'s own layers use for
 * auto-inference (see `geoarrow.ts`'s module docstring). This is how
 * `COGeoParquetLayer` picks a sublayer WITHOUT ever being told a geometry depth: the
 * depth was already baked into the batch's schema by `view-plan.ts`'s `loadViewPlan`
 * (which itself infers it from what `fetchRowGroup` returns), and this function reads
 * it back out as the one thing an actual GeoArrow-consuming deck.gl layer cares about --
 * which sublayer class to construct.
 */
export function familyForRecordBatch(batch) {
    const field = batch.schema.fields.find((f) => f.name === "geometry");
    if (field === undefined) {
        throw new Error("COGeoParquetLayer: RecordBatch has no 'geometry' field -- was it built by geoarrow.ts's buildRecordBatch?");
    }
    const extensionName = field.metadata.get("ARROW:extension:name");
    if (extensionName === undefined) {
        throw new Error("COGeoParquetLayer: RecordBatch's 'geometry' field has no ARROW:extension:name metadata -- " +
            "was it built by geoarrow.ts's buildRecordBatch?");
    }
    const family = FAMILY_BY_EXTENSION_NAME.get(extensionName);
    if (family === undefined) {
        throw new Error(`COGeoParquetLayer: unrecognized geometry extension name "${extensionName}"`);
    }
    return family;
}
//# sourceMappingURL=layer-support.js.map