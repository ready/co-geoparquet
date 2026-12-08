# Simplify by zoom

`simplify` is a screen-pixel tolerance for geometry thinning:

```js
new COGeoParquetLayer({
  id: "buildings",
  source: "https://…/la-buildings.parquet",
  simplify: 1,        // default: one screen pixel. `false` disables it.
})
```

On an artifact built with [`--vertex-err`](/BLG_TREE), each row group is thinned to the
Douglas–Peucker vertex set for the current zoom. Otherwise `simplify` is a silent no-op.

::: info The manifest is what enables it
The manifest header (`vertex_err: {"encoding": "log2x8"}`) declares how the column is
quantised. Without that key, or with an `encoding` this reader does not recognise, or on a
[plain GeoParquet](/guide/plain-geoparquet) file, geometry is drawn un-thinned (`qMin: 0`).
This is never an error. The rule is normative in [FORMAT](/FORMAT#reader-recipe).
:::

## What it does and does not touch

`simplify` only drops **vertices**. Which *features* are drawn is decided by the LOD ladder.

- A ring the tolerance would flatten collapses to a minimal 4-vertex quad rather than
  vanishing, so zooming out never empties the map.
- Nothing is refetched. Changing `simplify` rebuilds the Arrow batches from the decode cache,
  with no network request and no new layer `id`. A camera move that changes the threshold
  does the same; while the threshold is unchanged, each row group keeps its `RecordBatch`, so
  nothing is re-uploaded to the GPU.

## The rule it applies

Each vertex carries one byte: its Douglas–Peucker importance, log-quantised, in order-31 grid
units. Thinning keeps every vertex whose code is at least `qMin`:

```
t_grid = pixels * 2^31 / (256 * 2^zoom)
qMin   = round(8 * log2(1 + t_grid))
```

clamped to `[0, 255]`. This gives exactly Douglas–Peucker at tolerance `t_grid` without
running it.

A world tile is 256 px at zoom 0, and the grid is order 31 (~18.7 mm at the equator). One
pixel is ~1,024 grid units at z13 (code 80) and ~32 at z18 (code 40), so **one zoom step
moves the threshold by ~8 codes**. The layer recomputes it per view.

The clamps:

- **0**: a pixel finer than a grid cell; only exactly collinear vertices are dropped.
- **255**: the reserved *never drop* code. A higher threshold would drop mandatory vertices
  and break rings, so 255 is maximum thinning.

The reader recipe is normative in [FORMAT](/FORMAT); the structure behind the byte is
[the BLG-tree](/BLG_TREE).

## Measuring it

`onRowGroup` reports `verticesDecoded` and `verticesDrawn` as a view loads, and `onLodLoad`
reports them for the whole view. Equal values mean nothing was thinned:

```js
onRowGroup: ({ verticesDecoded, verticesDrawn }) => {
  setThinning(verticesDrawn / verticesDecoded);
}
```

The [demo viewer](/viewer) shows this ratio and has a `simplify` control (greyed out for a
manifest-less file).

## Building an artifact that supports it

`--vertex-err` is off by default and applies to lines and polygons:

```sh
.venv/bin/co-geoparquet build roads.parquet out.parquet --vertex-err
```

It costs about 1.2 bytes per vertex compressed. The column is written immediately before
`geometry`, so one range request fetches both.

## Next

- [Vertex importance (BLG-tree)](/BLG_TREE): how the byte is computed.
- [Attribute columns](/guide/attributes): the other way to change what you see.
