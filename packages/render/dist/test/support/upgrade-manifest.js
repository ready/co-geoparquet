import { geometrySpan, requireField } from "../../src/manifest.js";
import { bboxFromParquet, geoMetadata } from "../../src/hyparquet.js";
/** GeoParquet `geo` encoding name -> the GeoJSON-style name 0.2's `geometry_types` uses. */
const GEOMETRY_TYPE_BY_ENCODING = {
    point: "Point", multipoint: "MultiPoint",
    linestring: "LineString", multilinestring: "MultiLineString",
    polygon: "Polygon", multipolygon: "MultiPolygon",
};
/** Size in elements of the depth-first subtree rooted at `i`. */
function subtreeSize(schema, i) {
    const children = schema[i]?.num_children ?? 0;
    let size = 1;
    for (let c = 0; c < children; c++)
        size += subtreeSize(schema, i + size);
    return size;
}
function compact(element) {
    const out = {};
    for (const [key, value] of Object.entries(element)) {
        if (value !== undefined)
            out[key] = value;
    }
    return out;
}
/**
 * The `column`-rooted subtree of a Parquet schema, depth-first, as 0.2's
 * `header.parquet_schema` carries it: a ROOT element declaring the one column, then the
 * column's own subtree verbatim -- the shape cogp's writer emits (verified against
 * `conformance/expected/*.json`), with the keys hyparquet's own decode produced and nothing
 * else (`undefined` values dropped, so the JSON round-trips to a writer's shape).
 */
export function schemaSubtree(schema, column) {
    // Index 0 is the root; a top-level column is one of its immediate children.
    let at = 1;
    const rootChildren = schema[0]?.num_children ?? 0;
    for (let c = 0; c < rootChildren; c++) {
        const size = subtreeSize(schema, at);
        if (schema[at]?.name === column) {
            return [
                { name: "schema", repetition_type: "REQUIRED", num_children: 1 },
                ...schema.slice(at, at + size).map(compact),
            ];
        }
        at += size;
    }
    throw new Error(`upgrade-manifest: no top-level schema element named "${column}"`);
}
/** The same subtree WITHOUT a root element -- the other reading of 0.2's "the geometry
 *  column's Parquet schema subtree", which the reader also has to accept (see
 *  `hyparquet.ts#interpretSchema`). */
export function schemaSubtreeRootless(schema, column) {
    return schemaSubtree(schema, column).slice(1);
}
function numberField(values) {
    return { representation: "number", values: Float64Array.from(values) };
}
/**
 * The 0.2 twin of `manifest`, for the Parquet whose footer is `metadata`.
 *
 * Row groups are matched by FILE ORDER: the manifest's row groups sorted by `row_start`
 * against `metadata.row_groups`, with each pair's geometry offset asserted to agree. If
 * that assertion ever fires, the two describe different files and every offset below would
 * be nonsense.
 */
export function upgradeTo02(manifest, metadata, column = "geometry") {
    const geo = geoMetadata(metadata);
    const encoding = geo?.columns?.[geo.primary_column ?? column]?.encoding?.toLowerCase();
    const geometryType = encoding === undefined ? undefined : GEOMETRY_TYPE_BY_ENCODING[encoding];
    // Every (layer, row group) in file order, so a footer row group can be matched to it.
    const ordered = [];
    manifest.layers.forEach((layer, level) => {
        const rowStart = requireField(layer, "row_start", "number");
        for (let group = 0; group < layer.rowGroupCount; group++) {
            ordered.push({ level, group, rowStart: rowStart[group], span: geometrySpan(layer, group) });
        }
    });
    ordered.sort((a, b) => a.rowStart - b.rowStart);
    if (ordered.length !== metadata.row_groups.length) {
        throw new Error(`upgrade-manifest: manifest has ${ordered.length} row groups, footer has ${metadata.row_groups.length}`);
    }
    /** `num_values` of each footer row group's first geometry leaf chunk, keyed by manifest
     *  (level, group) -- the one fact 0.2 adds per row group. */
    const numValues = new Map();
    let codec;
    ordered.forEach((entry, i) => {
        const chunks = (metadata.row_groups[i]?.columns ?? [])
            .filter((c) => c.meta_data?.path_in_schema[0] === column);
        const first = chunks[0]?.meta_data;
        if (!first)
            throw new Error(`upgrade-manifest: footer row group ${i} has no "${column}" chunk`);
        const start = Number(first.dictionary_page_offset ?? first.data_page_offset);
        if (start !== entry.span[0]) {
            throw new Error(`upgrade-manifest: row group ${i} geometry starts at ${entry.span[0]} in the manifest ` +
                `but ${start} in the footer -- these are not the same file`);
        }
        numValues.set(`${entry.level}:${entry.group}`, Number(first.num_values));
        codec ??= first.codec.toLowerCase();
    });
    const layers = manifest.layers.map((layer, level) => {
        const rowStart = requireField(layer, "row_start", "number");
        const rowCount = requireField(layer, "row_count", "number");
        const offsets = [];
        const lengths = [];
        const values = [];
        for (let group = 0; group < layer.rowGroupCount; group++) {
            const [start, end] = geometrySpan(layer, group);
            offsets.push(start);
            lengths.push(end - start);
            values.push(numValues.get(`${level}:${group}`));
        }
        const fields = new Map([
            ["row_start", numberField(Array.from(rowStart))],
            ["row_count", numberField(Array.from(rowCount))],
            ["byte_offset_geom", numberField(offsets)],
            ["byte_length_geom", numberField(lengths)],
            ["num_values", numberField(values)],
        ]);
        const maxExtent = layer.fields.get("max_extent");
        if (maxExtent)
            fields.set("max_extent", maxExtent);
        return { rowGroupCount: layer.rowGroupCount, hilbertStart: layer.hilbertStart, fields };
    });
    const header = {
        ...manifest.header,
        version: "0.2",
        fields: [
            "row_start", "row_count", "byte_offset_geom", "byte_length_geom", "num_values",
            ...(manifest.layers[0]?.fields.has("max_extent") ? ["max_extent"] : []),
        ],
        codec: codec ?? "zstd",
        parquet_schema: schemaSubtree(metadata.schema, column),
        ...(geometryType === undefined ? {} : { geometry_types: [geometryType] }),
        ...(() => {
            const bbox = bboxFromParquet(metadata);
            return bbox === null ? {} : { bbox: [...bbox] };
        })(),
    };
    // `byte_offset_x` and friends are gone from `fields`, so a 0.2 manifest cannot be read
    // through the 0.1 code path by accident.
    return { magic: manifest.magic, header, layers };
}
/**
 * The 0.1 twin of a manifest: the two-leaf geometry fields, and none of 0.2's header keys.
 *
 * The reverse of {@link upgradeTo02}, and needed for the same reason -- so a test can
 * exercise BOTH paths on one set of bytes -- but also so those tests keep working whichever
 * layout the shipped `viewer/data` artifacts happen to be in at the time. The leaf offsets
 * come from the footer, which is where a 0.1 writer got them.
 */
export function downgradeTo01(manifest, metadata, column = "geometry") {
    const ordered = [];
    manifest.layers.forEach((layer, level) => {
        const rowStart = requireField(layer, "row_start", "number");
        for (let group = 0; group < layer.rowGroupCount; group++) {
            ordered.push({ level, group, rowStart: rowStart[group] });
        }
    });
    ordered.sort((a, b) => a.rowStart - b.rowStart);
    /** (level, group) -> the footer's own [x, y] leaf chunk ranges. */
    const leafRanges = new Map();
    ordered.forEach((entry, i) => {
        const chunks = (metadata.row_groups[i]?.columns ?? [])
            .filter((c) => c.meta_data?.path_in_schema[0] === column)
            .map((c) => c.meta_data);
        leafRanges.set(`${entry.level}:${entry.group}`, chunks.map((m) => {
            const start = Number(m.dictionary_page_offset ?? m.data_page_offset);
            return [start, start + Number(m.total_compressed_size)];
        }));
    });
    const layers = manifest.layers.map((layer, level) => {
        const rowStart = requireField(layer, "row_start", "number");
        const rowCount = requireField(layer, "row_count", "number");
        const xOffset = [];
        const xLength = [];
        const yOffset = [];
        const yLength = [];
        for (let group = 0; group < layer.rowGroupCount; group++) {
            const ranges = leafRanges.get(`${level}:${group}`);
            if (ranges.length !== 2) {
                throw new Error(`downgrade-manifest: row group ${group} of layer ${level} has ${ranges.length} ` +
                    "geometry leaves; the 0.1 two-leaf layout only describes GeoArrow (x, y)");
            }
            xOffset.push(ranges[0][0]);
            xLength.push(ranges[0][1] - ranges[0][0]);
            yOffset.push(ranges[1][0]);
            yLength.push(ranges[1][1] - ranges[1][0]);
        }
        const fields = new Map([
            ["row_start", numberField(Array.from(rowStart))],
            ["byte_offset_x", numberField(xOffset)],
            ["byte_length_x", numberField(xLength)],
            ["byte_offset_y", numberField(yOffset)],
            ["byte_length_y", numberField(yLength)],
            ["row_count", numberField(Array.from(rowCount))],
        ]);
        const maxExtent = layer.fields.get("max_extent");
        if (maxExtent)
            fields.set("max_extent", maxExtent);
        return { rowGroupCount: layer.rowGroupCount, hilbertStart: layer.hilbertStart, fields };
    });
    const header = { ...manifest.header };
    for (const key of ["bbox", "geometry_types", "codec", "parquet_schema"])
        delete header[key];
    header["version"] = "0.1";
    header["fields"] = [
        "row_start", "byte_offset_x", "byte_length_x", "byte_offset_y", "byte_length_y", "row_count",
        ...(manifest.layers[0]?.fields.has("max_extent") ? ["max_extent"] : []),
    ];
    return { magic: manifest.magic, header: header, layers };
}
//# sourceMappingURL=upgrade-manifest.js.map