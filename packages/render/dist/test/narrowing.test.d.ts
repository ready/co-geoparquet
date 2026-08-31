/**
 * Guards the narrowing introduced in TASK-10: `hilbert_start` stays `bigint` (no bound
 * exists), but the other int64-declared fields (`row_start`, `byte_offset_*`, `bbox_*`,
 * `max_extent`) are structurally bounded (by row count, file size, or the order-31
 * quantization grid — see manifest.ts's module docstring) and are narrowed to `number` via
 * {@link toSafeNumber}. That narrowing must be loud, not silent, if a manifest ever
 * violates the bound it relies on.
 *
 * No real manifest seen so far carries a value this large (layout_A.gpqm's max
 * byte_offset_x is 218,981,502 — see layout_A.test.ts), so this constructs one
 * synthetically: a minimal hand-encoded GPQM3 buffer whose one declared field
 * (`byte_offset_x`) carries a value one past `Number.MAX_SAFE_INTEGER`.
 */
export {};
//# sourceMappingURL=narrowing.test.d.ts.map