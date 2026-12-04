/**
 * GeoParquet `geo` metadata, as far as this reader consults it: which column is the
 * geometry, how it is encoded, and what bbox it covers. Both read paths ask the same three
 * questions of the same JSON block -- hyparquet hands it over as a footer key/value pair,
 * loaders.gl's `ParquetSource` as a key/value record -- so the answers live here once.
 */

import type { Bbox } from "./query.js";

export interface GeoMetadata {
  readonly primary_column?: string | undefined;
  readonly columns?:
    | Record<string, { readonly encoding?: string | undefined; readonly bbox?: unknown } | undefined>
    | undefined;
  readonly [key: string]: unknown;
}

/** The parsed `geo` value, or `null` when it is absent or not JSON -- both are "this file
 *  does not say", not an error: a caller falls back to a configured depth or keeps its
 *  camera where it is. */
export function parseGeo(raw: string | null | undefined): GeoMetadata | null {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as GeoMetadata) : null;
  } catch {
    return null;
  }
}

/** The geometry column's name: `primary_column`, which GeoParquet defaults to `"geometry"`. */
export function geoColumn(geo: GeoMetadata): string {
  return geo.primary_column ?? "geometry";
}

/** The primary geometry column's declared encoding, verbatim, or `undefined`. */
export function geoEncoding(geo: GeoMetadata): string | undefined {
  return geo.columns?.[geoColumn(geo)]?.encoding;
}

/** `[west, south, east, north]` for `column` (the primary one by default), or `null` when
 *  the metadata carries no usable bbox for it. */
export function geoBbox(geo: GeoMetadata | null, column?: string): Bbox | null {
  if (geo === null) return null;
  return bboxFrom(geo.columns?.[column ?? geoColumn(geo)]?.bbox);
}

/** A `[west, south, east, north]` array of four finite numbers, or `null` for anything else
 *  -- the one validator every bbox this reader accepts goes through, whether it came from a
 *  `geo` block or a manifest header. */
export function bboxFrom(value: unknown): Bbox | null {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((v) => Number.isFinite(v))) return null;
  const [west, south, east, north] = value as number[];
  // Non-null: length was just checked to be exactly 4.
  return [west!, south!, east!, north!];
}
