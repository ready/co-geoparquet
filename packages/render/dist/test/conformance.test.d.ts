/**
 * Cross-language conformance check: decode every `conformance/fixtures/*.gpqm` and compare
 * against its `conformance/expected/<name>.json`, the ground truth both the Python
 * (`~/cogp/packages/write`) and TypeScript implementations are checked against.
 *
 * The fixture set is enumerated, not listed: `conformance/generate.py` adds a fixture per
 * artifact kind cogp can write (default-encoding points, streaming points, WKB points,
 * points carrying the opt-in `lod_level` column, `kind: "geometry"` polygons with
 * `max_extent`) alongside the legacy `small_points` artifact, and each declares its own
 * `header.fields`. Nothing here may assume a field set
 * — the arrays compared per layer come from that fixture's own `header.fields`, exactly as
 * docs/FORMAT.md requires of any reader.
 *
 * hilbert_start values in a fixture can exceed 2^53 (see hilbert-precision.test.ts), so
 * this deliberately does NOT rely on `JSON.parse` for those — a plain `JSON.parse` of the
 * expected file would itself silently round the large hilbert_start values to the nearest
 * representable double, which would make this test pass even if the decoder truncated
 * precision the exact same (wrong) way. Instead hilbert_start digit strings are pulled
 * straight out of the raw file text with a regex and parsed with `BigInt`, so the
 * comparison is exact both ways.
 */
export {};
//# sourceMappingURL=conformance.test.d.ts.map