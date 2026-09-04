/**
 * TEST SUPPORT (not a test file: `npm test` runs `dist/test/*.test.js`, so this compiles
 * to `dist/test/support/` and is only ever imported).
 *
 * Turn a manifest layout 0.1 artifact's manifest into the 0.2 manifest a current writer
 * would produce for the SAME Parquet bytes, by reading the facts 0.2 adds out of the file's
 * own footer: `num_values` per geometry leaf chunk, the geometry column's Parquet schema
 * subtree, the compression codec, and the GeoParquet `geo` bbox / geometry type.
 *
 * This exists so the reader side of 0.2 can be tested against REAL artifacts before the
 * writer side lands, and -- more importantly -- so the two paths can be compared on the
 * same bytes: a 0.1 manifest read through the footer and its 0.2 twin read footer-free must
 * produce identical `FeatureBatch`es, which is the only assertion that actually proves the
 * synthesized metadata is right. Every value it copies is one the writer copies too (see
 * the 0.2 design's "New header keys": `parquet_schema` is copied from the written file's
 * footer, NOT reconstructed, precisely so nullability matches).
 */
import type { FileMetaData, SchemaElement } from "hyparquet";
import type { Manifest, ParquetSchemaElement } from "../../src/manifest.js";
/**
 * The `column`-rooted subtree of a Parquet schema, depth-first, as 0.2's
 * `header.parquet_schema` carries it: a ROOT element declaring the one column, then the
 * column's own subtree verbatim -- the shape cogp's writer emits (verified against
 * `conformance/expected/*.json`), with the keys hyparquet's own decode produced and nothing
 * else (`undefined` values dropped, so the JSON round-trips to a writer's shape).
 */
export declare function schemaSubtree(schema: readonly SchemaElement[], column: string): ParquetSchemaElement[];
/** The same subtree WITHOUT a root element -- the other reading of 0.2's "the geometry
 *  column's Parquet schema subtree", which the reader also has to accept (see
 *  `hyparquet.ts#interpretSchema`). */
export declare function schemaSubtreeRootless(schema: readonly SchemaElement[], column: string): ParquetSchemaElement[];
/**
 * The 0.2 twin of `manifest`, for the Parquet whose footer is `metadata`.
 *
 * Row groups are matched by FILE ORDER: the manifest's row groups sorted by `row_start`
 * against `metadata.row_groups`, with each pair's geometry offset asserted to agree. If
 * that assertion ever fires, the two describe different files and every offset below would
 * be nonsense.
 */
export declare function upgradeTo02(manifest: Manifest, metadata: FileMetaData, column?: string): Manifest;
/**
 * The 0.1 twin of a manifest: the two-leaf geometry fields, and none of 0.2's header keys.
 *
 * The reverse of {@link upgradeTo02}, and needed for the same reason -- so a test can
 * exercise BOTH paths on one set of bytes -- but also so those tests keep working whichever
 * layout the shipped `viewer/data` artifacts happen to be in at the time. The leaf offsets
 * come from the footer, which is where a 0.1 writer got them.
 */
export declare function downgradeTo01(manifest: Manifest, metadata: FileMetaData, column?: string): Manifest;
//# sourceMappingURL=upgrade-manifest.d.ts.map