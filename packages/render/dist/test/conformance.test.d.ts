/**
 * Cross-language conformance check: decode conformance/fixtures/small_points.gpqm and
 * compare against conformance/expected/small_points.json, the ground truth both the
 * Python (`~/cogp/packages/write`) and TypeScript implementations are checked against.
 *
 * hilbert_start values in the fixture can exceed 2^53 (see hilbert-precision.test.ts), so
 * this deliberately does NOT rely on `JSON.parse` for those — a plain `JSON.parse` of the
 * expected file would itself silently round the large hilbert_start values to the nearest
 * representable double, which would make this test pass even if the decoder truncated
 * precision the exact same (wrong) way. Instead hilbert_start digit strings are pulled
 * straight out of the raw file text with a regex and parsed with `BigInt`, so the
 * comparison is exact both ways.
 */
export {};
//# sourceMappingURL=conformance.test.d.ts.map