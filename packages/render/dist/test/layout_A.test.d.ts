/**
 * Real production manifest: /Users/majid/src/geoparquet-tiling/data/layout_A.gpqm
 * (READ-ONLY fixture, ~16KB, order-31 real data). Confirms the decoder handles a full-size
 * manifest without error, that hilbert_start is monotone within each layer (the property
 * planView's binary search in query.ts depends on), and — the 64-bit precision claim this
 * whole port hinges on — that a real hilbert_start value exceeds 2^53 and survives decode
 * exactly.
 */
export {};
//# sourceMappingURL=layout_A.test.d.ts.map