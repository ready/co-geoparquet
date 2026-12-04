/**
 * The byte-bounded, per-row-group decode cache both manifest-path readers share
 * (`hyparquet.ts` and `loaders-reader.ts`). Reader-neutral and dependency-free, so either
 * reader can use it without loading the other's Parquet library; `hyparquet.ts` re-exports
 * it unchanged for its deprecated subpath.
 */
import type { AttributeColumn, FeatureBatch } from "./geoarrow.js";

/**
 * Decoded row-group cache budget, in bytes.
 *
 * An unbounded cache is fine while a view keeps re-selecting the same row groups, and fatal
 * once panning makes every plan select DIFFERENT ones. Each entry retains a fully decoded
 * batch -- float64 x/y plus offsets -- far larger than the compressed bytes that produced
 * it, so a long pan across a large artifact accumulates decoded geometry until the tab runs
 * out of memory, however little of it is still on screen.
 *
 * Bounded by BYTES rather than entry count because row-group sizes vary by two orders of
 * magnitude: 24 entries of 10k rows and 24 of 1M rows are not the same commitment. 192 MiB
 * holds the decoded rows of a single very wide view -- hundreds of row groups, on the order
 * of a hundred megabytes decoded -- with room to spare, and is comfortably less than a
 * browser tab's memory budget.
 */
export const CACHE_BYTE_BUDGET = 192 * 1024 * 1024;

/**
 * Rough retained size of a decoded batch, for bounding the cache by bytes not entries.
 *
 * Exact for the geometry arrays, an ESTIMATE for attribute columns: those arrive from
 * hyparquet as ordinary JS arrays of boxed values, whose real cost (a pointer slot plus a
 * heap object per element, plus UTF-16 characters for a string) is not something JS can
 * measure. 8 bytes per slot plus, for a string column, twice the first non-null value's
 * length per row is close enough for a cache budget -- the number that matters is that an
 * attribute-carrying batch is charged MORE than a geometry-only one, so requesting
 * attributes shrinks the cache's row-group capacity rather than silently overrunning the
 * budget it was given.
 */
function batchBytes(batch: FeatureBatch): number {
  let n = batch.x.byteLength + batch.y.byteLength + batch.lodLevel.byteLength;
  for (const o of batch.offsets) n += o.byteLength;
  for (const column of batch.attributes?.values() ?? []) n += attributeBytes(column);
  return n;
}

function attributeBytes(column: AttributeColumn): number {
  if (ArrayBuffer.isView(column)) return column.byteLength;
  let perRow = 8;
  for (let i = 0; i < column.length; i++) {
    const value = column[i];
    if (value === null || value === undefined) continue;
    if (typeof value === "string") perRow += 2 * value.length;
    break;
  }
  return column.length * perRow;
}

/** The byte-bounded per-row-group decode cache. See {@link CACHE_BYTE_BUDGET}. */
export interface DecodeCache {
  get(key: string): FeatureBatch | undefined;
  put(key: string, batch: FeatureBatch): void;
  clear(): void;
  /** Entries held. */
  readonly size: number;
  /** Sum of {@link batchBytes} over the entries held. */
  readonly bytes: number;
  /** Entries evicted so far -- a number that climbs steadily means the budget is too small
   *  for the way the caller pans, and every eviction is a re-decode later. */
  readonly evicted: number;
}

/**
 * One entry per ROW GROUP, because that is what the streaming path asks for: a row group's
 * `level:start:end` is a property of the file, not of the viewport, so a pan re-uses every
 * entry for a row group it still selects. Keying by `loadViewPlan`'s coalesced RUNS instead
 * would mean a pan that moved one run boundary invalidated every row group in that run and
 * re-decoded all of them -- nested-object assembly over millions of vertices for a wide
 * view.
 *
 * Insertion order is eviction order (`Map` preserves it), which for a pan is close enough
 * to LRU without tracking access times. The last entry is never evicted: a row group bigger
 * than the whole budget must still be returnable.
 */
export function createDecodeCache(
  { cacheBytes = CACHE_BYTE_BUDGET }: { readonly cacheBytes?: number } = {},
): DecodeCache {
  const entries = new Map<string, FeatureBatch>();
  let bytes = 0;
  let evicted = 0;
  return {
    get: (key) => entries.get(key),
    put(key, batch) {
      entries.set(key, batch);
      bytes += batchBytes(batch);
      while (bytes > cacheBytes && entries.size > 1) {
        // Non-null: `entries.size > 1`, so there is a first key.
        const oldest = entries.keys().next().value!;
        bytes -= batchBytes(entries.get(oldest)!);
        entries.delete(oldest);
        evicted += 1;
      }
    },
    clear() {
      entries.clear();
      bytes = 0;
    },
    get size() { return entries.size; },
    get bytes() { return bytes; },
    get evicted() { return evicted; },
  };
}
