/**
 * Pure, framework-free helpers behind `layers.ts`'s `COGeoParquetLayer`.
 *
 * Deliberately split out of `layers.ts` itself: `layers.ts` constructs real
 * `@geoarrow/deck.gl-geoarrow` layer instances, and importing that package pulls in its
 * compiled `dist/layers/a5-layer.js`, which is broken under plain Node ESM (see the
 * containment comment in `index.ts` and the module docstring in `layers.ts`). Everything
 * in *this* module imports only `apache-arrow` and this package's own `buffer.ts` /
 * `manifest.ts` / `geoarrow.ts` / `view-plan.ts`, none of which has that problem (and the
 * last three only as types), so it is safe to unit test directly under `node --test` --
 * which is the whole point of splitting it out: `COGeoParquetLayer`
 * itself needs a real `Deck`/WebGL context to exercise meaningfully (see `layers.ts`'s
 * docstring), but the logic it leans on for prop validation, sublayer selection and
 * row-group key arithmetic does not, and shouldn't go untested just because the layer class
 * around it can't run here. The key helpers (`rowGroupKey`/`planKeys`/`retainKeys`) are
 * shared with `viewer/app.js`, which drives its own render loop over the same streaming
 * path and needs exactly the same set arithmetic to decide what stays on screen.
 */
import type { RecordBatch } from "apache-arrow";

import type { FetchStats } from "./buffer.js";
import type { Manifest, ManifestHeader } from "./manifest.js";
import { EXTENSION_NAME_BY_DEPTH, FAMILY_BY_DEPTH } from "./geoarrow.js";
import type { GeometryDepth, GeometryFamily } from "./geoarrow.js";
import type { Bbox, ViewPlan } from "./query.js";
import type { RowGroupFetcher } from "./view-plan.js";

/**
 * What `COGeoParquetLayer` hands to its `onFetcher` prop when it built the default
 * hyparquet-backed fetcher itself (i.e. the caller passed no `fetchRowGroup`) -- the
 * handle an app needs for the two things the layer cannot do for it: frame the artifact
 * (`ready.bbox`) and show what has crossed the wire (`stats()`).
 *
 * Structurally the `HyparquetFetcher` that `@cogp/render/hyparquet` returns, restated here
 * WITHOUT hyparquet's own types so that `layers.d.ts` stays type-checkable for a consumer
 * who never installed hyparquet (it is an optional peer dependency). `metadata` is
 * therefore `unknown` here: a caller who actually wants the typed `FileMetaData` should
 * construct the fetcher themselves via `createHyparquetFetcher` and pass its
 * `fetchRowGroup` in, which is the more explicit arrangement anyway.
 */
export interface COGeoParquetFetcher {
  readonly fetchRowGroup: RowGroupFetcher;
  readonly ready: Promise<{
    /** GeoArrow nesting depth (0 Point .. 3 MultiPolygon), from the manifest's own
     *  `geometry_types` (layout 0.2) or the Parquet's GeoParquet `geo` metadata. */
    readonly depth: number;
    /** `[west, south, east, north]` the artifact covers, or `null` if it does not say. */
    readonly bbox: Bbox | null;
    /** True entity size of the companion Parquet, from a Range response. */
    readonly byteLength: number;
    /** The object version reads are pinned to, or `null` if the host exposes no `ETag`. */
    readonly etag: string | null;
    /** Where the byte offsets came from; `"manifest"` means no footer was read. */
    readonly source: GeometrySource;
    /** Why the footer was read, or `null` when it was not -- for a 0.1 artifact this names
     *  the missing manifest header key, i.e. what a rebuild would fix. */
    readonly footerReason: string | null;
    readonly metadata: unknown;
  }>;
  /** The file's top-level columns, for a column picker. Reads the Parquet footer once,
   *  lazily -- an app that never asks never pays for it. */
  schema(): Promise<readonly COGeoParquetColumn[]>;
  stats(): COGeoParquetFetchStats;
  dispose(): void;
}

/** Where a fetcher's byte offsets came from: `"manifest"` when a manifest layout 0.2
 *  manifest supplied them and the Parquet footer was never read, `"footer"` when it was.
 *  Surfaced rather than internal because the difference is 10.40 MB on a real artifact
 *  (ca-buildings' Parquet footer), and a HUD claiming a footer-free read should be able to
 *  prove it. */
export type GeometrySource = "manifest" | "footer";

/** One top-level column of the companion Parquet, as {@link COGeoParquetFetcher.schema}
 *  reports it -- what a column picker lists. */
export interface COGeoParquetColumn {
  readonly name: string;
  /** Physical Parquet type (`"DOUBLE"`, `"BYTE_ARRAY"`, ...), absent for a group column. */
  readonly type?: string;
  /** True for a group column -- a GeoArrow geometry, a struct, a list. These cannot be
   *  carried as attributes (`geoarrow.ts#buildRecordBatch` rejects nested values), so a
   *  picker should not offer them. */
  readonly nested: boolean;
}

/** Wire counters plus what the fetcher's two caches are doing -- a HUD's whole data
 *  source. Named here rather than in `hyparquet.ts` so `layers.ts` can type `onFetcher`
 *  without importing that module (see {@link COGeoParquetFetcher}); `hyparquet.ts`
 *  re-exports it as its own `HyparquetStats`. */
export interface COGeoParquetFetchStats extends FetchStats {
  /** Row groups currently held decoded. */
  readonly cachedRowGroups: number;
  /** Bytes those decoded row groups retain. */
  readonly cacheBytes: number;
  readonly cacheEvicted: number;
  /** Byte spans reads were planned into -- from the manifest's geometry ranges on the
   *  footer-free path, from the Parquet footer otherwise. With the default `runBytes = 0`
   *  this is the file's row-group count, and `requests` should stay near one per row group
   *  READ. Drifting back towards three per row group means reads are missing their spans. */
  readonly coalescedSpans: number;
  /** Where those offsets came from. See {@link GeometrySource}. */
  readonly source: GeometrySource;
  /** Bytes the Parquet footer read asked for -- 0 on the footer-free path. The one number
   *  that shows manifest layout 0.2 doing its job. */
  readonly footerBytes: number;
}

/** Stats reported to `COGeoParquetLayer`'s `onLodLoad` prop after a view's row groups
 *  have all loaded. Kept here (rather than in `layers.ts`) so a consumer can type an
 *  `onLodLoad` callback via `@cogp/render`'s main barrel without importing `layers.ts` --
 *  and therefore without pulling in `@geoarrow/deck.gl-geoarrow` -- since this is a
 *  type-only need, erased at compile time. */
export interface COGeoParquetLoadStats {
  /** Highest LOD level index loaded for this view (matches `ViewPlan.level`). */
  readonly level: number;
  /** Total features across every loaded level, after `lod_level` filtering. */
  readonly features: number;
  /** Total row groups fetched across every loaded level. */
  readonly rowGroups: number;
}

/** Where `COGeoParquetLayer` should get its manifest from: either a URL it fetches
 *  itself (via `io.ts`'s `readManifest`), or one the caller already has in hand --
 *  useful for tests, SSR, or sharing a single fetch across multiple layers. */
export type ManifestSource = { readonly kind: "url"; readonly url: string } | { readonly kind: "inline"; readonly manifest: Manifest };

/**
 * Validate and normalize `COGeoParquetLayer`'s `manifestUrl` / `manifest` props: exactly
 * one of the two must be supplied. Split out as its own pure function so this validation
 * -- easy to get subtly wrong, e.g. silently preferring one prop when both are set -- is
 * unit-testable without constructing the layer itself.
 */
export function resolveManifestSource(props: {
  readonly manifestUrl?: string | null | undefined;
  readonly manifest?: Manifest | null | undefined;
}): ManifestSource {
  const hasUrl = props.manifestUrl !== undefined && props.manifestUrl !== null;
  const hasManifest = props.manifest !== undefined && props.manifest !== null;
  if (hasUrl === hasManifest) {
    throw new Error(
      "COGeoParquetLayer: exactly one of `manifestUrl` or `manifest` must be supplied" +
        (hasUrl ? " (both were)" : " (neither was)"),
    );
  }
  if (hasUrl) {
    // Non-null: hasUrl is true only when props.manifestUrl is neither undefined nor null.
    return { kind: "url", url: props.manifestUrl! };
  }
  // Non-null: hasManifest is true only when props.manifest is neither undefined nor null
  // (the `if` above returned already when hasUrl, so this branch means hasManifest).
  return { kind: "inline", manifest: props.manifest! };
}

/**
 * Where the companion Parquet file is, for a `COGeoParquetLayer` that was given no
 * `fetchRowGroup` of its own and therefore has to build the default one (see
 * `layers.ts`'s `_openFetcher`).
 *
 * Only the MANIFEST url is normally supplied: the companion is read from the manifest's
 * own `parquet` header field and resolved relative to the manifest's URL -- which is
 * exactly what that field is for (docs/FORMAT.md), and means a correctly-built artifact
 * pair needs one input rather than two. The same rule `viewer/app.js#loadRemote` applied
 * by hand before this moved into the layer.
 *
 * Split out as a pure function, and tested, because all three failure modes are ones a
 * consumer will actually hit and each needs a DIFFERENT fix:
 *
 *   - an inline `manifest` with neither `manifestUrl` nor `parquetUrl`: there is no base
 *     URL to resolve against, and no amount of manifest inspection can invent one;
 *   - a manifest with no `parquet` field: the artifact was written by a producer that
 *     omits it, so the caller must name the file themselves;
 *   - a `parquetUrl` given explicitly: nothing to resolve, and the manifest's own field
 *     (if any) is deliberately ignored, so a caller can point at a copy of the Parquet on
 *     a different host without rewriting the manifest.
 */
export function resolveParquetUrl(
  manifest: Manifest,
  props: {
    readonly parquetUrl?: string | null | undefined;
    readonly manifestUrl?: string | null | undefined;
  },
): string {
  if (props.parquetUrl !== undefined && props.parquetUrl !== null) return props.parquetUrl;
  if (props.manifestUrl === undefined || props.manifestUrl === null) {
    throw new Error(
      "COGeoParquetLayer: no `fetchRowGroup` was supplied, so the layer must read the " +
        "companion Parquet itself -- but the manifest was supplied inline, with neither " +
        "`manifestUrl` (to resolve the manifest's own `parquet` field against) nor " +
        "`parquetUrl` (to name the file directly). Pass one of them, or pass `fetchRowGroup`.",
    );
  }
  const companion = manifest.header.parquet;
  if (typeof companion !== "string" || companion === "") {
    throw new Error(
      "COGeoParquetLayer: this manifest has no `parquet` field, so its companion file " +
        "cannot be resolved (it was written by a producer that omits it). Pass `parquetUrl` " +
        "explicitly, or pass your own `fetchRowGroup`.",
    );
  }
  // `document.baseURI` as the base for a RELATIVE manifest URL -- the shipped demo
  // datasets are served as `./data/tx.gpqm`, which is not a valid absolute URL on its own.
  // In a non-DOM context (SSR, `node --test`) there is no `baseURI`, so a relative manifest
  // URL resolves against a placeholder and the caller gets an absolute URL they can still
  // reason about, rather than a `TypeError` from `new URL`.
  const base = typeof document !== "undefined" && document.baseURI
    ? document.baseURI
    : "file:///";
  return new URL(companion, new URL(props.manifestUrl, base)).href;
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
export function assertRenderableEncoding(header: ManifestHeader): void {
  const encoding = header.encoding;
  if (encoding === "geoarrow") return;
  if (encoding === undefined) {
    throw new Error(
      "COGeoParquetLayer: this manifest's header has no `encoding` key, which means (per " +
        "docs/FORMAT.md's 'Backward compatibility' note) the companion Parquet file predates " +
        "that key and uses the legacy quantized `x: int32, y: int32` column layout -- not the " +
        "`geometry: struct<x, y>` GeoArrow layout these layers read. Rebuild the artifact with " +
        "a current `cogp build` (which always writes `encoding` for feature-grain output), e.g. " +
        "`cogp build <input> <output> --encoding geoarrow`.",
    );
  }
  if (encoding === "wkb") {
    throw new Error(
      'COGeoParquetLayer: this manifest declares encoding "wkb", but @geoarrow/deck.gl-geoarrow ' +
        "recognises only its six geoarrow.* extension types (point, linestring, polygon, " +
        "multipoint, multilinestring, multipolygon) -- it has no WKB support at all, so a " +
        "WKB-encoded artifact cannot be rendered by these layers. Rebuild with GeoArrow encoding " +
        "instead: `cogp build <input> <output> --encoding geoarrow`.",
    );
  }
  throw new Error(
    `COGeoParquetLayer: this manifest declares unrecognized encoding ${JSON.stringify(encoding)} -- ` +
      'expected "geoarrow" (the only encoding these layers can render), or no `encoding` key at ' +
      "all (legacy quantized layout, also unrenderable -- see the no-`encoding` case).",
  );
}

/** Turn a deck.gl `Viewport.getBounds()` tuple (`[minX, minY, maxX, maxY]` in the
 *  viewport's own coordinate space, which for a `WebMercatorViewport` is lon/lat) into
 *  the `Bbox` shape `query.ts`'s `planView` expects (`[west, south, east, north]`).
 *  Trivial today, but named and tested so the seam between "what the viewport reports"
 *  and "what plan-building expects" is an explicit, checked assumption rather than an
 *  inline tuple reinterpretation at the call site -- exactly the kind of off-by-one-arg
 *  mistake that turns into a wrong fetch. */
export function viewportBoundsToBbox(bounds: readonly [number, number, number, number]): Bbox {
  const [west, south, east, north] = bounds;
  return [west, south, east, north];
}

/**
 * Identity of one ROW GROUP on screen, as `L{level}:{group}` -- the key a progressive
 * renderer holds its per-row-group Arrow batches and deck.gl sublayers under.
 *
 * `(level, group)` and not a row range: a row group's `[start, end)` row bounds are what
 * `RowGroupFetcher` receives, but its INDEX within the level is the shorter, stabler name
 * for the same thing, and both are properties of the file rather than of the viewport --
 * which is the property that matters here. A pan that keeps a row group selected produces
 * the same key, so the entry (and therefore the `data` object handed to deck.gl) survives
 * the view change and its GPU upload is not repeated.
 */
export function rowGroupKey(level: number, group: number): string {
  return `L${level}:${group}`;
}

/** Every row group a `ViewPlan` selects, as {@link rowGroupKey} keys -- i.e. exactly what
 *  should be on screen once the plan has fully loaded. Levels with no picked groups
 *  contribute nothing (`planView` can pick a level and select none of its row groups). */
export function planKeys(plan: ViewPlan): Set<string> {
  const keys = new Set<string>();
  for (const { level, groups } of plan.picked) {
    for (const group of groups) keys.add(rowGroupKey(level, group));
  }
  return keys;
}

/**
 * Drop every entry whose key the new plan no longer selects, keeping the rest AS THEY ARE;
 * returns the keys dropped.
 *
 * The two halves both matter, and for different reasons. Dropping is what makes stale
 * geometry disappear from the map the moment a new plan is known, before any of its own
 * reads have come back -- otherwise a pan leaves the previous view's row groups drawn
 * underneath the new one. Keeping is what makes a pan cheap: the surviving entries are the
 * SAME objects, so the deck.gl sublayers built from them get the identical `data` prop and
 * deck.gl skips re-uploading geometry that is already on the GPU. Replacing a shared
 * entry with an equal-but-new batch would be invisible on screen and cost a full re-upload
 * of everything the two views have in common -- which is most of the screen, on a pan.
 *
 * Mutates in place (the caller's map is long-lived state, not a value being derived) and
 * deliberately does NOT add the keys it was asked to keep: a key the new plan wants but
 * nothing has fetched yet has no entry to hold, and inventing one would mean rendering an
 * empty sublayer for it.
 */
export function retainKeys<T>(held: Map<string, T>, keep: ReadonlySet<string>): string[] {
  const dropped: string[] = [];
  for (const key of held.keys()) {
    if (!keep.has(key)) dropped.push(key);
  }
  for (const key of dropped) held.delete(key);
  return dropped;
}

const DEPTHS: readonly GeometryDepth[] = [0, 1, 2, 3];

/** `ARROW:extension:name` -> `GeometryFamily`, the reverse of `geoarrow.ts`'s
 *  `EXTENSION_NAME_BY_DEPTH`/`FAMILY_BY_DEPTH` composed together. */
const FAMILY_BY_EXTENSION_NAME: ReadonlyMap<string, GeometryFamily> = new Map(
  DEPTHS.map((depth) => [EXTENSION_NAME_BY_DEPTH[depth], FAMILY_BY_DEPTH[depth]] as const),
);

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
export function familyForRecordBatch(batch: RecordBatch): GeometryFamily {
  const field = batch.schema.fields.find((f) => f.name === "geometry");
  if (field === undefined) {
    throw new Error(
      "COGeoParquetLayer: RecordBatch has no 'geometry' field -- was it built by geoarrow.ts's buildRecordBatch?",
    );
  }
  const extensionName = field.metadata.get("ARROW:extension:name");
  if (extensionName === undefined) {
    throw new Error(
      "COGeoParquetLayer: RecordBatch's 'geometry' field has no ARROW:extension:name metadata -- " +
        "was it built by geoarrow.ts's buildRecordBatch?",
    );
  }
  const family = FAMILY_BY_EXTENSION_NAME.get(extensionName);
  if (family === undefined) {
    throw new Error(`COGeoParquetLayer: unrecognized geometry extension name "${extensionName}"`);
  }
  return family;
}
