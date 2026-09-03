import { Field, Float64, List, RecordBatch, Schema, Struct, Uint8, makeData } from "apache-arrow";
/** The GeoArrow extension name written to the `geometry` field's `ARROW:extension:name`
 *  metadata, keyed by nesting depth -- what `@geoarrow/deck.gl-geoarrow`'s layers key
 *  their auto-inference off (see its `utils/utils.ts: findGeometryColumnIndex`). */
export const EXTENSION_NAME_BY_DEPTH = {
    0: "geoarrow.point",
    1: "geoarrow.linestring",
    2: "geoarrow.polygon",
    3: "geoarrow.multipolygon",
};
export const FAMILY_BY_DEPTH = {
    0: "Point",
    1: "LineString",
    2: "Polygon",
    3: "MultiPolygon",
};
/** Number of items {@link FeatureBatch} carries at nesting `level` (0 = outermost,
 *  matching `offsets[level]`; `level === depth` is the virtual vertex level, sized by
 *  `x`/`y` directly rather than an offsets array). */
function sizeAtLevel(batch, level, depth) {
    if (level === depth)
        return batch.x.length;
    // Non-null: callers only pass level < depth === batch.offsets.length.
    return batch.offsets[level].length - 1;
}
/**
 * Recursively gather sub-ranges of a nested offsets chain (see {@link FeatureBatch}),
 * producing a fresh, tightly-packed structure containing only the requested ranges.
 * `depthIdx` is which entry of `offsetsChain` `ranges` currently indexes into;
 * `depthIdx === offsetsChain.length` means `ranges` indexes directly into `x`/`y`.
 */
function gatherRanges(offsetsChain, depthIdx, ranges, x, y) {
    if (depthIdx >= offsetsChain.length) {
        let total = 0;
        for (const [s, e] of ranges)
            total += e - s;
        const outX = new Float64Array(total);
        const outY = new Float64Array(total);
        let o = 0;
        for (const [s, e] of ranges) {
            outX.set(x.subarray(s, e), o);
            outY.set(y.subarray(s, e), o);
            o += e - s;
        }
        return { offsets: [], x: outX, y: outY };
    }
    // Non-null: depthIdx < offsetsChain.length here (the `if` above returned otherwise).
    const childOffsets = offsetsChain[depthIdx];
    // `newOffsets` needs one entry PER INDIVIDUAL CHILD ITEM across all of `ranges`, not
    // one per range: a range can span several child items at once (e.g. a kept feature's
    // ring-index range [0,2) covers 2 rings), and each of those still needs its own
    // boundary in the offsets array we're building for this level -- collapsing them
    // into a single entry per input range silently merged a polygon's separate rings
    // (and, at depth 3, a MultiPolygon's separate parts) into one.
    let totalItems = 0;
    for (const [s, e] of ranges)
        totalItems += e - s;
    const newOffsets = new Int32Array(totalItems + 1);
    const childRanges = [];
    let idx = 0;
    let acc = 0;
    for (const [s, e] of ranges) {
        for (let k = s; k < e; k++) {
            newOffsets[idx] = acc;
            idx += 1;
            // Non-null: k is within [s, e) which callers guarantee is within childOffsets'
            // valid range (k+1 <= childOffsets.length - 1).
            const a = childOffsets[k];
            const b = childOffsets[k + 1];
            childRanges.push([a, b]);
            acc += b - a;
        }
    }
    newOffsets[idx] = acc;
    const inner = gatherRanges(offsetsChain, depthIdx + 1, childRanges, x, y);
    return { offsets: [newOffsets, ...inner.offsets], x: inner.x, y: inner.y };
}
/**
 * Select only the features whose `lod_level` equals `level`, generically across nesting
 * depth 0-3. This is cogp's own semantics -- no GeoArrow-consuming layer knows what
 * `lod_level` means -- so it stays hand-written, unlike geometry parsing/drawing.
 *
 * Depth-generic on purpose: an earlier attempt at this project's geometry handling
 * special-cased nesting depths 1-2 and would have failed on every depth-3 MultiPolygon
 * (real LA building footprints). This walks `offsets` however deep it goes.
 */
export function selectLevel(batch, level) {
    if (batch.offsets.length === 0) {
        const keep = [];
        for (let i = 0; i < batch.lodLevel.length; i++) {
            if (batch.lodLevel[i] === level)
                keep.push(i);
        }
        const x = new Float64Array(keep.length);
        const y = new Float64Array(keep.length);
        const lodLevel = new Uint8Array(keep.length);
        keep.forEach((srcIdx, i) => {
            // Non-null: srcIdx is always a valid index into batch.x/y/lodLevel (same length).
            x[i] = batch.x[srcIdx];
            y[i] = batch.y[srcIdx];
            lodLevel[i] = batch.lodLevel[srcIdx];
        });
        return { lodLevel, x, y, offsets: [] };
    }
    const unitRanges = [];
    const lodLevel = [];
    for (let i = 0; i < batch.lodLevel.length; i++) {
        if (batch.lodLevel[i] === level) {
            unitRanges.push([i, i + 1]);
            lodLevel.push(level);
        }
    }
    const gathered = gatherRanges(batch.offsets, 0, unitRanges, batch.x, batch.y);
    return {
        lodLevel: Uint8Array.from(lodLevel),
        x: gathered.x,
        y: gathered.y,
        offsets: gathered.offsets,
    };
}
/** Merge multiple {@link FeatureBatch} values (e.g. one per fetched row group) into one,
 *  renumbering every offsets level so it indexes into the concatenated arrays. */
export function concatFeatureBatches(parts) {
    // Non-null: callers only call this with a non-empty `parts`.
    if (parts.length === 1)
        return parts[0];
    const totalFeatures = parts.reduce((a, p) => a + p.lodLevel.length, 0);
    const lodLevel = new Uint8Array(totalFeatures);
    let fo = 0;
    for (const p of parts) {
        lodLevel.set(p.lodLevel, fo);
        fo += p.lodLevel.length;
    }
    const totalCoords = parts.reduce((a, p) => a + p.x.length, 0);
    const x = new Float64Array(totalCoords);
    const y = new Float64Array(totalCoords);
    let co = 0;
    for (const p of parts) {
        x.set(p.x, co);
        y.set(p.y, co);
        co += p.x.length;
    }
    // Non-null: parts is non-empty (checked above).
    const depth = parts[0].offsets.length;
    const offsets = [];
    for (let level = 0; level < depth; level++) {
        const totalAtLevel = parts.reduce((a, p) => a + sizeAtLevel(p, level, depth), 0);
        const merged = new Int32Array(totalAtLevel + 1);
        let idx = 0;
        let base = 0;
        for (const p of parts) {
            // Non-null: level < depth === p.offsets.length.
            const arr = p.offsets[level];
            for (let i = 0; i < arr.length - 1; i++)
                merged[idx++] = arr[i] + base;
            base += sizeAtLevel(p, level + 1, depth);
        }
        merged[idx] = base;
        offsets.push(merged);
    }
    return { lodLevel, x, y, offsets };
}
function vertexStructData(x, y) {
    const xField = Field.new({ name: "x", type: new Float64(), nullable: false });
    const yField = Field.new({ name: "y", type: new Float64(), nullable: false });
    return makeData({
        type: new Struct([xField, yField]),
        length: x.length,
        children: [makeData({ type: new Float64(), data: x }), makeData({ type: new Float64(), data: y })],
    });
}
function wrapList(child, offsets, name) {
    const field = Field.new({ name, type: child.type, nullable: false });
    return makeData({ type: new List(field), length: offsets.length - 1, valueOffsets: offsets, child });
}
/** Point (depth 0): a bare `struct<x,y>`, one per feature. Structurally a valid GeoArrow
 *  Point per `@geoarrow/geoarrow-js`'s runtime `isPoint` check (see module docstring for
 *  why the return type is the precise `Struct` type rather than `ga.data.PointData`). */
export function buildPointGeometry(x, y) {
    return vertexStructData(x, y);
}
/** LineString (depth 1): `list<vertices: struct<x,y>>`, one list per feature.
 *  `offsets[0]` is vertex offsets per feature. */
export function buildLineStringGeometry(x, y, offsets) {
    return wrapList(vertexStructData(x, y), offsets[0], "vertices");
}
/** Polygon (depth 2): `list<rings: list<vertices: struct<x,y>>>`.
 *  `offsets[0]` is ring offsets per feature (outer), `offsets[1]` is vertex offsets per
 *  ring (inner) -- outermost-first, matching {@link FeatureBatch}. */
export function buildPolygonGeometry(x, y, offsets) {
    const rings = wrapList(vertexStructData(x, y), offsets[1], "vertices");
    return wrapList(rings, offsets[0], "rings");
}
/** MultiPolygon (depth 3): `list<parts: list<rings: list<vertices: struct<x,y>>>>`.
 *  `offsets[0]` is part offsets per feature (outer), `offsets[1]` ring offsets per part,
 *  `offsets[2]` vertex offsets per ring (inner) -- outermost-first. Depth 3 is the case
 *  that matters most: real LA building footprints are MultiPolygon. */
export function buildMultiPolygonGeometry(x, y, offsets) {
    const rings = wrapList(vertexStructData(x, y), offsets[2], "vertices");
    const parts = wrapList(rings, offsets[1], "rings");
    return wrapList(parts, offsets[0], "parts");
}
function buildGeometryData(depth, batch) {
    switch (depth) {
        case 0:
            return buildPointGeometry(batch.x, batch.y);
        case 1:
            // Non-null: caller-supplied batch.offsets must have length === depth.
            return buildLineStringGeometry(batch.x, batch.y, [batch.offsets[0]]);
        case 2:
            return buildPolygonGeometry(batch.x, batch.y, [batch.offsets[0], batch.offsets[1]]);
        case 3:
            return buildMultiPolygonGeometry(batch.x, batch.y, [batch.offsets[0], batch.offsets[1], batch.offsets[2]]);
    }
}
/**
 * Build a two-column `apache-arrow` `RecordBatch` (`lod_level`, `geometry`) from a
 * {@link FeatureBatch}, ready to hand to a `@geoarrow/deck.gl-geoarrow` layer's `data`
 * prop. The `geometry` field carries `ARROW:extension:name` metadata so a layer that
 * does not receive an explicit `getPosition`/`getPath`/`getPolygon` accessor can find it
 * by auto-inference (see module docstring).
 */
export function buildRecordBatch(depth, batch) {
    const geometryData = buildGeometryData(depth, batch);
    const geometryField = Field.new({
        name: "geometry",
        type: geometryData.type,
        nullable: false,
        metadata: new Map([["ARROW:extension:name", EXTENSION_NAME_BY_DEPTH[depth]]]),
    });
    const lodLevelField = Field.new({ name: "lod_level", type: new Uint8(), nullable: false });
    const lodLevelData = makeData({ type: new Uint8(), data: batch.lodLevel });
    const schema = new Schema([lodLevelField, geometryField]);
    const rowData = makeData({
        type: new Struct([lodLevelField, geometryField]),
        length: batch.lodLevel.length,
        children: [lodLevelData, geometryData],
    });
    return new RecordBatch(schema, rowData);
}
//# sourceMappingURL=geoarrow.js.map