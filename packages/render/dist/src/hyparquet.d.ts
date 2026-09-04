import type { FileMetaData } from "hyparquet";
import type { AsyncBuffer, EtagEnforcement, FetchLike, FetchStats, IfMatchMode, Span } from "./buffer.js";
import type { COGeoParquetColumn, COGeoParquetFetchStats, GeometrySource } from "./layer-support.js";
import type { Manifest } from "./manifest.js";
import type { FeatureBatch, GeometryDepth } from "./geoarrow.js";
import type { Bbox } from "./query.js";
import type { RowGroupFetcher } from "./view-plan.js";
/** The columns this package's pipeline can carry on the FOOTER path: `geometry`, which
 *  every artifact has, and `lod_level`, which is OPTIONAL -- cogp writes it only when built
 *  with `lod_column=True` / `--lod-column` (docs/FORMAT.md "Output encoding"). Attribute
 *  columns a caller asked for come after these.
 *
 *  Narrowed per file by {@link readableDefaultColumns}: naming a column the file does not
 *  declare makes `parquetRead` throw, and nothing here needs `lod_level` anyway -- see
 *  below. Shared with the coalescing planner, which computes byte spans for exactly the
 *  columns `parquetRead` will select; if the two lists drifted, every read would fall
 *  outside its planned span and pass through uncoalesced (correct, just one request per
 *  column chunk instead of one per row group), so they are one list.
 *
 *  The footer-free path reads `geometry` ALONE, whether or not the file has the column:
 *  `lod_level` is not addressable from the manifest (0.2's geometry range deliberately
 *  excludes it) and does not need to be, because a row group never straddles LOD levels --
 *  the level a row group belongs to is the layer it was found in, which `RowGroupFetcher`
 *  is handed on every call. That is also why an absent `lod_level` costs a reader nothing:
 *  the level it would have carried is the one thing the manifest already says. */
export declare const DEFAULT_COLUMNS: readonly string[];
/** {@link DEFAULT_COLUMNS}, minus any this file does not declare -- in practice
 *  `lod_level` on an artifact built without it, which is every artifact built by default
 *  since the column became opt-in. */
export declare function readableDefaultColumns(metadata: FileMetaData): readonly string[];
/** How to read one `parquetRead` row array -- i.e. which of the requested `columns` is
 *  which. See {@link rowsToFeatureBatch}. */
export interface RowsToBatchOptions {
    /** The `columns` array that was passed to `parquetRead`, in that order; defaults to
     *  {@link DEFAULT_COLUMNS}. `"geometry"` is the geometry column, `"lod_level"` (if
     *  present -- it is an opt-in column) the LOD column, and every other entry becomes a
     *  `FeatureBatch` attribute. */
    readonly columns?: readonly string[];
    /** The LOD level of the row group being decoded, used when `columns` does not include
     *  `"lod_level"` -- the footer-free path, where the column is not addressable from the
     *  manifest, and any read of an artifact written without the column at all. Either way
     *  every row of the row group is at this level by construction, so filling it from here
     *  is not a fallback but the same answer the column would have given. */
    readonly level?: number;
    /** Which of `columns` carries the geometry; defaults to `"geometry"`, which is what cogp
     *  writes and what GeoParquet's `primary_column` defaults to. Configurable for the plain
     *  path, where the file was not written by cogp and its `geo` metadata may name any column
     *  it likes -- every OTHER requested column still becomes an attribute, so the name has to
     *  be known rather than assumed. */
    readonly geometryColumn?: string;
    /**
     * Which of `columns` carries the optional `vertex_err` column, if the read asked for one.
     * Defaults to none, i.e. the batch gets no `vertexErr`.
     *
     * Not folded into the attribute handling below, deliberately: an attribute is one value
     * per FEATURE and rides straight through to a deck.gl accessor, while this is one value
     * per VERTEX and is flattened into an array aligned with `x`/`y`, which is a different
     * shape and a different consumer ({@link simplifyBatch}).
     */
    readonly vertexErrColumn?: string | null;
}
/**
 * Turn one `parquetRead` result into the {@link FeatureBatch} shape `geoarrow.ts` builds
 * Arrow from.
 *
 * hyparquet decodes a GeoArrow `struct<x,y>` column to a plain JS object `{x, y}`, and a
 * `list<...>` column to a plain JS array of children (verified by reading hyparquet's
 * `assemble.js`: `invertStruct` builds a named object per struct row, `isListLike`
 * handling produces an array per list row) -- so a LineString's `geometry` value is an
 * array of `{x,y}` objects, a Polygon's is an array of arrays of `{x,y}`, and a
 * MultiPolygon's one level deeper again. This walks that nested JS value generically to
 * the known `depth` and produces the flat `x`/`y`/`offsets` arrays `FeatureBatch` wants,
 * mirroring its OUTERMOST-FIRST offsets convention.
 *
 * Depth-generic on purpose, same reasoning as `geoarrow.ts#selectLevel`'s own docstring:
 * hand-special-casing depths 1-2 only, then hitting a real depth-3 dataset (LA building
 * footprints are exactly that), is the bug class this avoids.
 *
 * `rows` is hyparquet's default `rowFormat: "array"` output, ordered by the `columns` array
 * that was requested. Which column sits where is therefore a property of the READ, not of
 * this module, and there are now three shapes of it: `[geometry, lod_level]` (the footer
 * path, {@link DEFAULT_COLUMNS}), `[geometry]` (footer-free), and either of those plus the
 * caller's attribute columns. Hence {@link RowsToBatchOptions} rather than a fixed
 * destructure -- every column past the two known ones is carried through as an attribute.
 */
export declare function rowsToFeatureBatch(rows: readonly unknown[][], depth: GeometryDepth, { columns, level, geometryColumn, vertexErrColumn, }?: RowsToBatchOptions): FeatureBatch;
/** The footer's key/value metadata, as far as the `geo` readers below are concerned --
 *  satisfied by hyparquet's `FileMetaData`. */
export interface GeoCarryingMetadata {
    readonly key_value_metadata?: readonly {
        readonly key: string;
        readonly value?: string | undefined;
    }[] | undefined;
}
interface GeoMetadata {
    readonly primary_column?: string;
    readonly columns?: Record<string, {
        readonly encoding?: string;
        readonly bbox?: unknown;
    } | undefined>;
}
/** The Parquet file's parsed GeoParquet `geo` metadata, or `null` when it is absent or
 *  unparseable -- both of which are "this file does not say", not an error: the caller
 *  falls back to a configured depth (see {@link HyparquetFetcherOptions.depth}) or, for a
 *  bbox, simply keeps the current camera. */
export declare function geoMetadata(metadata: GeoCarryingMetadata): GeoMetadata | null;
/** GeoArrow nesting depth of the primary geometry column, from the file's own `geo`
 *  metadata; `undefined` when the file does not say (or says something unrecognised, e.g.
 *  `wkb`, which these layers cannot render anyway). */
export declare function depthFromParquet(metadata: GeoCarryingMetadata): GeometryDepth | undefined;
/**
 * Which column carries the geometry of a PLAIN GeoParquet file, and how deeply it nests --
 * or a {@link UnsupportedGeoParquetError} saying why the file cannot be drawn.
 *
 * The plain path (`COGeoParquetLayer`'s `missingManifest: "plain"`) has no manifest to
 * consult, so the file's own `geo` metadata is the only thing that can answer either
 * question, and unlike {@link depthFromParquet} -- whose `undefined` means "the file does
 * not say, fall back to the configured `depth`" -- there is nothing to fall back TO here:
 * a plain file was not built for this reader and nobody configured anything about it. So
 * this throws instead of returning `undefined`, with the two cases separated because they
 * need different fixes:
 *
 *   - no readable `geo` metadata: the file may not be GeoParquet at all;
 *   - a `geo` encoding that is not one of the six GeoArrow ones -- in practice `wkb`, which
 *     is GeoParquet's own default and therefore what most files in the wild carry. These
 *     layers have no WKB support anywhere in their stack (see
 *     `layer-support.ts#assertRenderableEncoding` for the same finding on the manifest
 *     side), so this is a hard no rather than a slow path.
 *
 * The column NAME matters as much as the depth: `primary_column` is `"geometry"` by
 * GeoParquet convention and in every cogp artifact, but a plain file may call it anything,
 * and both the `parquetRead` column list and {@link rowsToFeatureBatch}'s attribute
 * splitting need the real name.
 */
export declare function plainGeometry(metadata: GeoCarryingMetadata, parquetUrl: string): {
    readonly column: string;
    readonly depth: GeometryDepth;
};
/** `[west, south, east, north]` the artifact covers, from its GeoParquet `geo` metadata --
 *  what frames a newly loaded artifact. `null` when the file carries no readable bbox, in
 *  which case a caller should keep the camera where it is rather than guess. */
export declare function bboxFromParquet(metadata: GeoCarryingMetadata): Bbox | null;
/** The top-level columns a Parquet file carries, from its footer -- what a UI offering a
 *  column picker needs, and the only reason the footer is still read for a 0.2 artifact
 *  (lazily, and only if something asks). Group columns (a GeoArrow geometry, a struct, a
 *  list) report `nested: true` and no physical type. */
export declare function parquetColumns(metadata: FileMetaData): COGeoParquetColumn[];
/** GeoArrow nesting depth implied by a manifest header's `geometry_types`, or `undefined`
 *  when it says nothing this reader recognises (an absent key, an empty list, or a type
 *  these layers cannot render such as `GeometryCollection`). A list naming several types
 *  takes the deepest, since the column has to be nested deeply enough for all of them. */
export declare function depthForGeometryTypes(types: readonly string[] | undefined): GeometryDepth | undefined;
/** The `vertex_err` column's name and the one quantisation this reader understands
 *  (docs/FORMAT.md: "A reader that does not recognise the `encoding` string must not
 *  interpret the column"). */
export declare const VERTEX_ERR_COLUMN = "vertex_err";
export declare const VERTEX_ERR_ENCODING = "log2x8";
/**
 * Whether a manifest header declares a `vertex_err` column THIS reader can decode.
 *
 * Two ways to say no, and they are not the same: an artifact built without the column has
 * no key at all (the common case, and a plain no-op), while an artifact written by a later
 * cogp with a different quantisation has a key naming an `encoding` string this build has
 * never heard of -- and thresholding those values against a `log2x8` code would drop real
 * geometry at a scale nobody chose. Both answer `false`; only the second is worth a
 * reader's attention, and neither is worth failing over, since un-thinned geometry is
 * always a correct answer.
 */
export declare function readableVertexErr(header: Manifest["header"]): boolean;
/**
 * Split one row group's geometry byte range into its leaf column chunks, by walking the
 * Parquet page headers inside it.
 *
 * A 0.2 manifest records the geometry column group as ONE range because that is the one
 * fetch a reader makes: cogp writes the GeoArrow `x` and `y` leaves adjacently, so
 * `[byte_offset_geom, +byte_length_geom)` covers both. hyparquet, though, decodes two
 * columns and wants each one's `data_page_offset` and `total_compressed_size`.
 *
 * That boundary does not need to be recorded, because Parquet pages are self-describing: a
 * page header is a thrift-compact struct carrying its own `compressed_page_size`, and the
 * header's own length falls out of parsing it. So summing (header bytes +
 * `compressed_page_size`) until the leaf's `num_values` -- which the manifest DOES record --
 * have been accounted for lands exactly on the next leaf's first byte. One walk per row
 * group, over bytes the read has already fetched (the caller hands in the span itself, and
 * `spanBuffer` shares that one fetch with the leaf reads that follow).
 *
 * The last leaf takes the remainder rather than being walked: its size is the span's own
 * length minus everything before it, so walking it would only be a chance to disagree with
 * the manifest.
 *
 * Throws rather than guessing on any inconsistency. A boundary that is wrong by one byte
 * does not produce slightly-wrong geometry -- it produces a thrift parse failure deep inside
 * the decoder, with a message that says nothing about the manifest.
 *
 * @param span the row group's whole geometry byte range, as fetched
 * @param numValues Parquet `num_values` of EACH leaf chunk (equal across leaves by
 *                  construction -- x and y hold one value per coordinate)
 * @param leafCount how many leaf columns share the range (2 for GeoArrow, 1 for WKB)
 * @returns `leafCount` byte sizes, in file order, summing to `span.byteLength`
 */
export declare function splitGeometrySpan(span: ArrayBuffer, numValues: number, leafCount: number): number[];
/**
 * Everything hyparquet needs to read a 0.2 artifact's geometry without its Parquet footer.
 *
 * `metadata` is a `FileMetaData` hyparquet cannot distinguish from a parsed footer, EXCEPT
 * that it describes the geometry column only (that is the whole point) and that each row
 * group's leaf offsets are placeholders until {@link resolveLeaves} has walked that row
 * group's page headers. Nothing reads them before then: `resolveLeaves` is awaited before
 * every `parquetRead`.
 */
export interface ManifestGeometryPlan {
    /** Synthesized footer. Mutated in place by {@link resolveLeaves}, per row group. */
    readonly metadata: FileMetaData;
    /** One byte span per row group, ready for `spanBuffer` -- `planSpans`' answer, without
     *  the footer read that normally produces it. */
    readonly spans: readonly Span[];
    /** Name of the geometry column, i.e. what to pass as `parquetRead`'s `columns`. */
    readonly geometryColumn: string;
    /**
     * Name of the `vertex_err` column when this plan reads it too, or `null` -- which covers
     * every artifact built without the column, every reader that did not ask for one, and any
     * artifact whose quantisation this build does not recognise. Non-null means {@link spans}
     * are the WIDENED ranges and {@link leafCount} includes its leaf.
     */
    readonly vertexErrColumn: string | null;
    /** Leaf chunks each row group's span holds: 2 for GeoArrow (x, y), 1 for WKB, plus one
     *  more when {@link vertexErrColumn} is non-null -- in FILE order, `vertex_err` first. */
    readonly leafCount: number;
    /** GeoArrow nesting depth, cross-checked between `geometry_types` and the schema. */
    readonly depth: GeometryDepth | undefined;
    /** `[west, south, east, north]` from the header, or `null` if it carries none. */
    readonly bbox: Bbox | null;
    /**
     * Walk the page headers of the row group starting at file row `rowStart` and patch its
     * leaf chunks' offsets and sizes into {@link metadata}.
     *
     * Memoized per row group and safe to call concurrently (a statewide plan resolves ~100 of
     * them at once): the second caller awaits the first's walk rather than repeating it.
     */
    resolveLeaves(rowStart: number, file: AsyncBuffer): Promise<void>;
}
/** Either the Parquet metadata synthesized from a manifest, or the reason a reader has to
 *  fall back to the footer. A fallback is normal -- every 0.1 artifact takes it -- so it is
 *  a value with an explanation, not an error. */
export type ManifestGeometryResult = {
    readonly kind: "manifest";
    readonly plan: ManifestGeometryPlan;
} | {
    readonly kind: "footer";
    readonly reason: string;
};
/**
 * Synthesize the Parquet metadata hyparquet needs to read a manifest layout 0.2 artifact's
 * geometry, or say why this manifest cannot support that.
 *
 * ## What hyparquet actually reads, and where each piece comes from
 *
 * Established by reading hyparquet 1.29's own source rather than its type declarations,
 * because the type is far wider than the contract:
 *
 *   - `schema` -- walked into a tree by `schema.js#getSchemaPath`, which starts at element 0
 *     and follows `num_children`. So the geometry subtree gets a ROOT element prepended,
 *     whose `num_children` is the number of top-level columns the subtree declares.
 *     `read.js#prepareParquetRead` also validates the requested `columns` against that
 *     root's children by name, and `rowgroup.js#assembleAsync` uses the tree to assemble
 *     `struct`/`list` columns -- which is why the subtree is copied from the written file's
 *     footer rather than reconstructed: repetition types drive the assembly.
 *   - `row_groups[i].num_rows` -- `plan.js#parquetPlanGroups` sums these to derive each row
 *     group's first FILE row, which is how `rowStart`/`rowEnd` select one. So the manifest's
 *     row groups must tile the file contiguously in row order, and this checks it.
 *   - `row_groups[i].columns[k].meta_data` -- `path_in_schema` (to find the leaf's schema
 *     path), `dictionary_page_offset || data_page_offset` and `total_compressed_size` (the
 *     byte range to slice), `num_values`, `type` and `codec` (the page decoder's inputs).
 *     Offsets come from 0.2's geometry range plus {@link splitGeometrySpan}'s page walk;
 *     `type` from the schema subtree's leaves; `codec` from the header.
 *   - `num_rows`, `version`, `metadata_length` -- present for shape only. `version` and
 *     `metadata_length` are never read on any decode path (grepped); `num_rows` is not
 *     either, but a `FileMetaData` without it would be a lie.
 *
 * Everything else a real footer carries -- statistics, encodings, key/value metadata,
 * offset and column indexes, every non-geometry column -- is absent, and nothing on the
 * read path asks for it.
 *
 * ## Why a fallback rather than a failure
 *
 * A 0.1 manifest is missing all four of 0.2's header keys, and the S3-hosted artifacts stay
 * 0.1 until they are rebuilt. Every check below therefore returns a REASON, which the
 * fetcher reports as `ready.footerReason` / `stats().source` -- the artifact still renders,
 * through exactly the code path it used before. The one exception is a header that
 * CONTRADICTS itself (`geometry_types` disagreeing with the schema subtree's own nesting),
 * which throws: reading it either way round is silently wrong geometry, and there is no
 * honest way to choose.
 */
export declare function planManifestGeometry(manifest: Manifest, { runBytes, vertexErr: wantVertexErr, }?: {
    readonly runBytes?: number;
    readonly vertexErr?: boolean;
}): ManifestGeometryResult;
/**
 * Decoded row-group cache budget, in bytes.
 *
 * The cache was once an unbounded `Map`, which is fine while a view keeps re-selecting the
 * same row groups -- 36 entries in a logged session -- and fatal once panning makes every
 * plan select DIFFERENT ones. Each entry retains a fully decoded batch: float64 x/y plus
 * offsets, far larger than the compressed bytes that produced it. A continental pan crashed
 * the tab with rendering disabled and the basemap off, which is what isolated it to here.
 *
 * Bounded by BYTES rather than entry count because row-group sizes vary by two orders of
 * magnitude: 24 entries of 10k rows and 24 of 1M rows are not the same commitment. 192 MiB
 * (201 MB) holds the largest single view measured with room to spare -- a statewide
 * California buildings plan at the viewer's unlimited budget is 512 row groups, 103.90 MB
 * fetched and 140.42 MB decoded, against 1.70 MB / 2.16 MB for the same view at the default
 * 5,000-row budget -- and is comfortably less than a tab's budget.
 */
export declare const CACHE_BYTE_BUDGET: number;
/** The byte-bounded per-row-group decode cache. See {@link CACHE_BYTE_BUDGET}. */
export interface DecodeCache {
    get(key: string): FeatureBatch | undefined;
    put(key: string, batch: FeatureBatch): void;
    clear(): void;
    /** Entries held. */
    readonly size: number;
    /** Sum of {@link batchBytes} over the entries held. */
    readonly bytes: number;
    /** Entries evicted so far this session -- a number that climbs steadily means the budget
     *  is too small for the way this app pans, and every eviction is a re-decode later. */
    readonly evicted: number;
}
/**
 * One entry per ROW GROUP, because that is what the streaming path asks for: a row group's
 * `level:start:end` is a property of the file, not of the viewport, so a pan re-uses every
 * entry for a row group it still selects. (While this was keyed by `loadViewPlan`'s
 * coalesced RUNS, a pan that moved one run boundary invalidated every row group in that run
 * and re-decoded all of them -- nested-object assembly over ~1.6M vertices for a statewide
 * view.)
 *
 * Insertion order is eviction order (`Map` preserves it), which for a pan is close enough
 * to LRU without tracking access times. The last entry is never evicted: a row group bigger
 * than the whole budget must still be returnable.
 */
export declare function createDecodeCache({ cacheBytes }?: {
    readonly cacheBytes?: number;
}): DecodeCache;
/** What {@link HyparquetFetcher.ready} resolves to once the object has been probed (and, on
 *  the footer path, its footer read) -- everything a caller needs to frame and describe the
 *  artifact. */
export interface HyparquetReady {
    /** The Parquet metadata reads are planned from: `parquetMetadataAsync`'s parse of the real
     *  footer on the footer path, or the geometry-only `FileMetaData` synthesized from the
     *  manifest on the footer-free one (see {@link planManifestGeometry}). `source` says
     *  which, and it matters: the synthesized value describes the geometry column and nothing
     *  else. A caller that wants the file's full schema should call
     *  {@link HyparquetFetcher.schema}, which reads the footer if it has not been read. */
    readonly metadata: FileMetaData;
    /** GeoArrow nesting depth of the `geometry` column (0 Point .. 3 MultiPolygon). */
    readonly depth: GeometryDepth;
    /** `[west, south, east, north]` -- from the manifest header's `bbox` on the footer-free
     *  path, from the file's GeoParquet `geo` metadata on the footer path, or `null` if
     *  neither says. A caller framing the artifact should keep its camera in that case. */
    readonly bbox: Bbox | null;
    /** True entity size, from a Range response rather than HEAD (see `probeObject`). */
    readonly byteLength: number;
    /** The object version every range read is pinned to, or `null` if the host exposes no
     *  `ETag` and reads therefore proceed unpinned. */
    readonly etag: string | null;
    /** Rows in each of the file's row groups, in file order -- read off whichever
     *  `FileMetaData` this path produced, so it is the manifest's row-group tiling on the
     *  footer-free path and the footer's own on the other two. What the plain path needs to
     *  describe a manifest-less file (`layer-support.ts`'s `plainManifest`). */
    readonly rowGroupRows: readonly number[];
    /** Where the byte offsets came from. `"manifest"` means no footer was read at all. */
    readonly source: GeometrySource;
    /** Why the footer was read, or `null` when it was not. Worth surfacing rather than
     *  hiding: for a 0.1 artifact it names the missing header key, i.e. exactly what a
     *  rebuild would fix. */
    readonly footerReason: string | null;
}
/** {@link FetchStats} plus what this module's own two caches are doing (see
 *  {@link createDecodeCache} and `buffer.ts`'s `planSpans`). Declared in
 *  `layer-support.ts` -- which has no hyparquet dependency -- so `layers.ts` can type its
 *  `onFetcher` prop against it without making hyparquet a hard requirement of the layer. */
export type HyparquetStats = COGeoParquetFetchStats;
export interface HyparquetFetcherOptions {
    /** The companion Parquet file. Must serve HTTP Range requests; cross-origin it must also
     *  allow the `Range` header and expose `Content-Range` (and, for the version pin,
     *  `ETag`) via CORS. */
    readonly parquetUrl: string;
    /**
     * The artifact's decoded manifest, which is what makes footer-free reads possible.
     *
     * With a manifest layout 0.2 manifest and no attribute `columns`, every byte offset comes
     * from the manifest and the Parquet footer is never fetched (see the module docstring and
     * {@link planManifestGeometry}). With a 0.1 manifest, or with none supplied at all, the
     * footer path runs exactly as it always has -- `ready.footerReason` says which and why.
     */
    readonly manifest?: Manifest;
    /** Where {@link manifest} was fetched from, for {@link HyparquetStats.manifestUrl}. Purely
     *  informational -- nothing is read from it -- and worth carrying because with a
     *  `parquetUrl` the manifest is FOUND rather than named (`layer-support.ts`'s
     *  `companionManifestUrl`), so a HUD otherwise cannot say which one it got. */
    readonly manifestUrl?: string;
    /**
     * Read this file as ORDINARY GeoParquet: no manifest, no LOD ladder, no viewport
     * planning -- every row group, whole file.
     *
     * The escape hatch for a `.parquet` a user has in hand that nobody built an artifact for
     * (`COGeoParquetLayer`'s `missingManifest: "plain"`, which is the only intended caller).
     * The footer is REQUIRED here and read up front: with no manifest it is the only source
     * of row-group offsets, row counts and the `geo` metadata that says how the geometry is
     * encoded -- so this is the one path where `stats().footerBytes` is unavoidably non-zero
     * and `stats().source` is `"plain"`.
     *
     * Mutually exclusive with {@link manifest}: a manifest means there is a plan, which is
     * the opposite of what this asks for. Passing both throws rather than picking one.
     *
     * A 2 GB file WILL be downloaded in its entirety. This exists so a plain GeoParquet shows
     * up at all rather than failing, not as a substitute for building an artifact.
     */
    readonly plain?: boolean;
    /** Range reads in flight at once. See `buffer.ts`'s module docstring for why the default
     *  is 8 and why 16-32 is right behind an HTTP/2 CDN. */
    readonly concurrency?: number;
    /** Decode-cache budget in bytes; defaults to {@link CACHE_BYTE_BUDGET} (192 MiB). */
    readonly cacheBytes?: number;
    /**
     * ATTRIBUTE columns to carry through to every {@link FeatureBatch}, e.g.
     * `["class", "height"]` -- geometry is implicit and always read, so this is a list of
     * EXTRAS, not the full column list (which is what it used to mean).
     *
     * Empty (the default) is the footer-free path. Non-empty needs the file's own schema to
     * locate the attribute chunks, so it reads the footer once, and the coalesced span per row
     * group widens to cover those chunks as well as the geometry -- see
     * {@link HyparquetFetcher.schema} for discovering what a file offers, and
     * `geoarrow.ts#buildRecordBatch` for how the columns reach a deck.gl accessor.
     *
     * Read once, when the fetcher is constructed: build a new fetcher to change it.
     */
    readonly columns?: readonly string[];
    /**
     * Also read the optional `vertex_err` column, so every {@link FeatureBatch} carries the
     * per-vertex Douglas-Peucker importance `geoarrow.ts`'s `simplifyBatch` thins geometry by.
     *
     * A NO-OP on any artifact that does not have the column, which is most of them: nothing
     * fails, no footer is read, and the batches simply have no `vertexErr`. That is why
     * `COGeoParquetLayer` can pass this unconditionally (its `simplify` prop is on by
     * default) -- see {@link readableVertexErr} for the four conditions "has it" means.
     *
     * On the footer-free path the cost is a WIDER range per row group, not another request:
     * the column's chunk ends exactly where the geometry span begins, so one range fetches
     * both (~1.2 B/vertex compressed on real building footprints). On the footer path the
     * column is read by name alongside the geometry.
     *
     * Defaults to `false`, so a caller that never mentions it reads exactly the bytes it read
     * before this option existed.
     */
    readonly vertexErr?: boolean;
    /** Bytes of consecutive row-group spans that may be bridged into one request; defaults
     *  to 0. See `buffer.ts`'s `DEFAULT_RUN_BYTES` for the measurements. */
    readonly runBytes?: number;
    /** Fallback GeoArrow nesting depth for an artifact whose Parquet carries no readable
     *  GeoParquet `geo` metadata. The file is authoritative when it says anything at all;
     *  this only covers the case where it does not, and without either the fetcher cannot
     *  walk hyparquet's nested rows and fails loudly rather than guessing. */
    readonly depth?: GeometryDepth;
    /** See `buffer.ts`'s `RangeBufferOptions.ifMatch`. */
    readonly ifMatch?: IfMatchMode;
    /** Defaults to the global `fetch`; injectable for tests, auth headers, or a proxy. */
    readonly fetchImpl?: FetchLike;
}
/**
 * A ready-to-use {@link RowGroupFetcher} plus the handles a UI needs around it: what the
 * artifact turned out to be (`ready`), what has crossed the wire (`stats`), and a way to
 * stop (`dispose`).
 */
export interface HyparquetFetcher {
    /** Pass straight to `COGeoParquetLayer`'s `fetchRowGroup` prop, or to `streamViewPlan`. */
    readonly fetchRowGroup: RowGroupFetcher;
    /** Resolves once the object has been probed (and its footer read, where the footer is
     *  needed); rejects if it cannot be. Safe to await many times, and awaited internally by
     *  `fetchRowGroup`, so a caller never has to sequence the two. */
    readonly ready: Promise<HyparquetReady>;
    /**
     * The file's own top-level columns, for a UI that offers a column picker.
     *
     * This is the one thing a manifest cannot answer, so it READS THE FOOTER -- once, lazily,
     * and only if something calls it. A viewer that never opens its attribute panel therefore
     * never pays for it, which is the whole point of calling it out as a separate method
     * rather than folding the schema into `ready`.
     */
    schema(): Promise<readonly COGeoParquetColumn[]>;
    /** A SNAPSHOT of the counters -- copied, so a caller can diff two of them. */
    stats(): HyparquetStats;
    /** Cancel every in-flight read and drop the decode cache. Call this when the dataset is
     *  replaced or the view is torn down: a plan can be hundreds of range requests, and
     *  nothing will consume them. The fetcher is not reusable afterwards. */
    dispose(): void;
}
/**
 * Build the default {@link RowGroupFetcher} for a cogp companion Parquet file.
 *
 * The whole stack, in the order it is layered (see `buffer.ts`'s module docstring for why
 * this order and not another):
 *
 *   1. {@link probeObject} -- the true byte length (from a Range response, because HEAD
 *      reports the COMPRESSED size on a compressing server) and the `ETag` every later
 *      read is pinned to. On the footer-free path this is the ONLY read `ready` performs.
 *   2. Where the byte offsets come from, which is the one thing that differs between the
 *      two paths:
 *        - a manifest layout 0.2 `manifest` and no attribute `columns`:
 *          {@link planManifestGeometry} synthesizes the metadata and plans the spans, and
 *          nothing is fetched;
 *        - otherwise `parquetMetadataAsync` on the UNWRAPPED cache-and-abort buffer.
 *          Necessarily unwrapped: the footer is what the coalescing wrapper plans FROM. (It
 *          would pass through anyway -- the footer lies outside every column-chunk span --
 *          but the ordering is the point.)
 *   3. `spanBuffer`/`coalescedBuffer` over `evictingCache(rangeBuffer(...))`.
 *   4. Per row group: the leaf-boundary page walk where there is one
 *      ({@link ManifestGeometryPlan.resolveLeaves}, over bytes step 5 fetches anyway), then
 *      `parquetRead` with that row group's own `rowStart`/`rowEnd`.
 *   5. {@link rowsToFeatureBatch}, then the byte-bounded {@link createDecodeCache}.
 *
 * ## Cancellation
 *
 * `RowGroupFetcher` receives the current plan's `signal` per call, and `streamViewPlan`
 * dispatches every row group of a plan with the SAME signal -- so latching the most
 * recently seen one and letting `rangeBuffer` read it per request cancels exactly the
 * superseded plan's reads, which is what the viewer's `() => state.abort.signal` did by
 * hand. A read that has not been issued yet is simply never issued; one already in flight
 * is aborted; and a batch that finished decoding after its plan was superseded is NOT
 * cached, because a cache hit means "decoded for the current plan".
 *
 * The same latch is handed to the two MEMO layers (`buffer.ts`'s `ForeignAbortOptions`), and
 * that is not redundant: they share one in-flight read between plans, so the plan that
 * supersedes another routinely waits on a promise tied to the dead plan's signal. Without
 * the latch there, the replacement plan dies of an abort that was never its own -- observed
 * against S3 on every load, and invisible locally. `stats().retriedAfterForeignAbort` counts
 * those re-issues.
 */
export declare function createHyparquetFetcher(options: HyparquetFetcherOptions): HyparquetFetcher;
export type { EtagEnforcement, FetchStats, IfMatchMode };
//# sourceMappingURL=hyparquet.d.ts.map