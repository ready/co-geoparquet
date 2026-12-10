# @ready.net/co-geoparquet-layers (deck.gl 9)

The deck.gl 9 line of `@ready.net/co-geoparquet-layers`, ported from 0.3 (deck.gl 10, loaders.gl 5)
for apps that are still on deck.gl 9 and loaders.gl 4.

What differs from `packages/layers`:

- The row-group reader (`src/parquetReader.ts`) uses hyparquet and makes its own HTTP range
  requests, because loaders.gl 4 has no `ParquetSource`. zstd pages are decoded with `zstd-codec`.
- `COGeoParquetLayer` is a deck.gl 9 `CompositeLayer` drawing `@geoarrow/deck.gl-geoarrow` 0.4
  sublayers.

```sh
npm install
npm run typecheck
npm test        # vitest
npm run build   # tsc -> dist/
```

The source test reads the viewer's committed artifacts (`viewer/data/attrs.*`,
`viewer/data/polygons_verr.*`) and the plain GeoParquets in `test/fixtures/`.

On manifest-backed data, pass the attribute names your accessors need as
`COGeoParquetLayer.columns`. Keep the same layer ID and source when the style
changes. For example, you can switch from `columns: ['class']` to
`columns: ['height']` and update your sublayer factory to read `height`.
The previous sublayers stay visible until the new batches are ready.

If you drive the source directly, use `source.readRowGroups(plan, { columns })`
to override its default projection for that read. A cached row group reads only
the missing attributes. Its decoded geometry stays in the cache and can be
reused. Plain GeoParquet still reads every supported scalar attribute up front.
