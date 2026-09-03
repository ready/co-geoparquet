import { Bool, Field, Float64, Int64, List, Null, RecordBatch, Schema, Struct, Uint8, Utf8, makeData, vectorFromArray, } from "apache-arrow";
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
/** The attribute columns of `batch`, restricted to the feature indices in `keep` (in that
 *  order), or `undefined` when the batch carries none. */
function gatherAttributes(attributes, keep) {
    if (attributes === undefined || attributes.size === 0)
        return undefined;
    const out = new Map();
    for (const [name, column] of attributes) {
        const picked = new Array(keep.length);
        for (let i = 0; i < keep.length; i++)
            picked[i] = column[keep[i]];
        out.set(name, picked);
    }
    return out;
}
/**
 * Select only the features whose `lod_level` equals `level`, generically across nesting
 * depth 0-3. This is cogp's own semantics -- no GeoArrow-consuming layer knows what
 * `lod_level` means -- so it stays hand-written, unlike geometry parsing/drawing.
 *
 * Depth-generic on purpose: an earlier attempt at this project's geometry handling
 * special-cased nesting depths 1-2 and would have failed on every depth-3 MultiPolygon
 * (real LA building footprints). This walks `offsets` however deep it goes.
 *
 * A batch every row of which is ALREADY at `level` is returned unchanged, which is not a
 * micro-optimization but the common case: a cogp row group never straddles LOD levels, so
 * for a well-formed artifact this filter has always been an identity that copied every
 * coordinate to prove it. On the footer-free read path it is identity by construction --
 * `lod_level` is not read at all there, and each row's level IS the layer the row group was
 * found in -- so returning the same object is also what keeps that path from copying a
 * 10,000-row batch's `x`/`y` for nothing. (It also preserves object identity, which a
 * caller keying GPU uploads off the built batch benefits from.)
 */
export function selectLevel(batch, level) {
    let allAtLevel = true;
    for (let i = 0; i < batch.lodLevel.length; i++) {
        if (batch.lodLevel[i] !== level) {
            allAtLevel = false;
            break;
        }
    }
    if (allAtLevel)
        return batch;
    const keep = [];
    for (let i = 0; i < batch.lodLevel.length; i++) {
        if (batch.lodLevel[i] === level)
            keep.push(i);
    }
    const attributes = gatherAttributes(batch.attributes, keep);
    if (batch.offsets.length === 0) {
        const x = new Float64Array(keep.length);
        const y = new Float64Array(keep.length);
        const lodLevel = new Uint8Array(keep.length);
        keep.forEach((srcIdx, i) => {
            // Non-null: srcIdx is always a valid index into batch.x/y/lodLevel (same length).
            x[i] = batch.x[srcIdx];
            y[i] = batch.y[srcIdx];
            lodLevel[i] = batch.lodLevel[srcIdx];
        });
        return { lodLevel, x, y, offsets: [], ...(attributes === undefined ? {} : { attributes }) };
    }
    // One unit range per kept FEATURE: `gatherRanges` walks the offsets chain from there, so
    // the same indices that select attributes above select geometry here.
    const gathered = gatherRanges(batch.offsets, 0, keep.map((i) => [i, i + 1]), batch.x, batch.y);
    return {
        lodLevel: new Uint8Array(keep.length).fill(level),
        x: gathered.x,
        y: gathered.y,
        offsets: gathered.offsets,
        ...(attributes === undefined ? {} : { attributes }),
    };
}
/** The attribute columns of `parts`, concatenated in order. Throws when the parts disagree
 *  about which columns they carry: they all come from one fetcher configured with one
 *  `columns` list, so a mismatch is a bug, and filling the gap with nulls would hide it
 *  behind a column that silently renders as "no data" for part of the view. */
function concatAttributes(parts) {
    // Non-null: callers only call this with a non-empty `parts`.
    const first = parts[0].attributes;
    if (first === undefined || first.size === 0) {
        const rogue = parts.findIndex((p) => p.attributes !== undefined && p.attributes.size > 0);
        if (rogue > 0) {
            throw new Error(`geoarrow: batch 0 carries no attribute columns but batch ${rogue} carries ` +
                `[${[...parts[rogue].attributes.keys()].join(", ")}] -- these batches did not come ` +
                "from the same read");
        }
        return undefined;
    }
    const out = new Map();
    for (const name of first.keys()) {
        const merged = [];
        for (const part of parts) {
            const column = part.attributes?.get(name);
            if (column === undefined) {
                throw new Error(`geoarrow: attribute column "${name}" is missing from one of the batches being ` +
                    "concatenated -- these batches did not come from the same read");
            }
            if (column.length !== part.lodLevel.length) {
                throw new Error(`geoarrow: attribute column "${name}" has ${column.length} values for a batch of ` +
                    `${part.lodLevel.length} features`);
            }
            for (let i = 0; i < column.length; i++)
                merged.push(column[i]);
        }
        out.set(name, merged);
    }
    return out;
}
/** Merge multiple {@link FeatureBatch} values (e.g. one per fetched row group) into one,
 *  renumbering every offsets level so it indexes into the concatenated arrays, and
 *  concatenating any attribute columns alongside. */
export function concatFeatureBatches(parts) {
    // Non-null: callers only call this with a non-empty `parts`.
    if (parts.length === 1)
        return parts[0];
    const attributes = concatAttributes(parts);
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
    return { lodLevel, x, y, offsets, ...(attributes === undefined ? {} : { attributes }) };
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
 * Turn one decoded attribute column into Arrow `Data`, with the type INFERRED from the
 * values -- because nothing upstream knows it: `hyparquet.ts` hands over whatever
 * hyparquet's decoder produced for the column, and neither this package nor its caller is
 * told the Parquet physical type.
 *
 * The mapping is deliberately explicit rather than left to `vectorFromArray`'s own
 * inference for one case that matters: an array of strings infers
 * `Dictionary<Int32, Utf8>`, which is a fine Arrow column and a bad one to hand a deck.gl
 * accessor, since `get(i)` then depends on the dictionary surviving every later concat.
 * `Utf8` is what a caller expects from a string column. Numbers become `Float64` (Parquet
 * INT32/INT64/FLOAT/DOUBLE all render the same way through an accessor, and a JS number is
 * already the lossy part), `bigint`s `Int64`, booleans `Bool`, `Date`s Arrow's inferred
 * timestamp, and an all-null column `Null` -- which is the honest type for "this column
 * exists and says nothing", rather than pretending it is numeric.
 *
 * Nested values (a struct, a list, another geometry column) throw. They would need their
 * own Arrow type built from a shape this function cannot see, and a deck.gl accessor has
 * nothing to do with one -- so a caller who asked for such a column gets told, rather than
 * an opaque failure from inside Arrow.
 */
function attributeData(name, column) {
    // A typed array already carries its type; Arrow's own inference is exactly right for it.
    if (ArrayBuffer.isView(column)) {
        // Non-null: `vectorFromArray` of a single array always produces exactly one chunk.
        return vectorFromArray(column).data[0];
    }
    const values = Array.from({ length: column.length }, (_, i) => column[i]);
    const sample = values.find((v) => v !== null && v !== undefined);
    const kind = sample === undefined ? "null" : typeof sample;
    const build = (type) => 
    // Non-null: as above -- one input array, one output chunk.
    (type === undefined ? vectorFromArray(values) : vectorFromArray(values, type))
        .data[0];
    switch (kind) {
        case "null": return build(new Null());
        case "string": return build(new Utf8());
        case "number": return build(new Float64());
        case "bigint": return build(new Int64());
        case "boolean": return build(new Bool());
        case "object":
            if (sample instanceof Date)
                return build(undefined);
            throw new Error(`geoarrow: attribute column "${name}" holds nested values ` +
                `(${Array.isArray(sample) ? "an array" : "an object"}), which this pipeline does not ` +
                "carry -- a deck.gl accessor has no use for one. Request a scalar column instead.");
        default:
            throw new Error(`geoarrow: attribute column "${name}" holds ${kind} values, which Arrow cannot hold`);
    }
}
/**
 * Build an `apache-arrow` `RecordBatch` (`lod_level`, `geometry`, then any attribute
 * columns the batch carries) from a {@link FeatureBatch}, ready to hand to a
 * `@geoarrow/deck.gl-geoarrow` layer's `data` prop. The `geometry` field carries
 * `ARROW:extension:name` metadata so a layer that does not receive an explicit
 * `getPosition`/`getPath`/`getPolygon` accessor can find it by auto-inference (see module
 * docstring).
 *
 * Attribute fields are `nullable: true` regardless of what the Parquet said: a column
 * carried through this pipeline has been row-filtered and concatenated, and the honest
 * claim about the result is that a value may be missing. They come AFTER geometry so the
 * first two field indices are unchanged for any caller that reads them positionally.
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
    const fields = [lodLevelField, geometryField];
    const children = [lodLevelData, geometryData];
    for (const [name, column] of batch.attributes ?? []) {
        if (column.length !== batch.lodLevel.length) {
            throw new Error(`geoarrow: attribute column "${name}" has ${column.length} values for a batch of ` +
                `${batch.lodLevel.length} features`);
        }
        const data = attributeData(name, column);
        fields.push(Field.new({ name, type: data.type, nullable: true }));
        children.push(data);
    }
    const schema = new Schema(fields);
    const rowData = makeData({
        type: new Struct(fields),
        length: batch.lodLevel.length,
        children,
    });
    return new RecordBatch(schema, rowData);
}
//# sourceMappingURL=geoarrow.js.map