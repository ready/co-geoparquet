# Simplify by zoom

`simplify` is a screen-pixel tolerance for geometry thinning:

```js
new COGeoParquetLayer({
  id: "buildings",
  manifestUrl: "https://…/la-buildings.gpqm",
  simplify: 1,        // default: one screen pixel. `false` disables it.
})
```

On an artifact built with [`--vertex-err`](/BLG_TREE) each row group is thinned to the
Douglas–Peucker vertex set for the current zoom. Without the column it is a **silent
no-op** — nothing breaks, nothing is dropped.

::: info The manifest is what licenses it
The column's *meaning* comes from the manifest header (`vertex_err: {"encoding": "log2x8"}`),
which is what says the values are quantised deviations a reader may threshold against. So a
[plain GeoParquet](/guide/plain-geoparquet) file — one with no manifest at all — is drawn
un-thinned whatever its columns are called, and `simplify` is pinned at `qMin: 0` there
rather than thresholding bytes on a scale nobody declared. Same for a manifest that does not
carry the key, or carries an `encoding` this reader does not recognise. Never a failure, in
any of those cases: un-thinned geometry is always a correct answer. This rule is normative
in [FORMAT](/FORMAT#reader-recipe).
:::

## What it does and does not touch

`simplify` only ever drops **vertices**. Which *features* are drawn is the LOD ladder's
job, and the two are independent:

- A ring the tolerance would flatten collapses to a minimal 4-vertex quad rather than
  vanishing. Zooming out makes the picture cheaper, never emptier.
- Nothing is refetched. `simplify` is a **render-side** prop: changing it rebuilds the
  Arrow batches from the decode cache, with no network and no new layer `id`. (Contrast
  `columns`, which changes how the fetcher reads and therefore needs a new id — except on
  the plain path, where it is ignored outright.) Moving the camera far enough to change the
  derived threshold does the same rebuild; while the threshold is unchanged, every row group
  keeps its existing `RecordBatch` object, so deck.gl is not charged for a re-upload.

## The rule it applies

Each vertex carries one byte: its Douglas–Peucker importance, log-quantised, in order-31
grid units. Thinning is then a flat filter — keep every vertex whose code is at least
`qMin`, where

```
t_grid = pixels * 2^31 / (256 * 2^zoom)
qMin   = round(8 * log2(1 + t_grid))
```

clamped to `[0, 255]`. That is *exactly* Douglas–Peucker at tolerance `t_grid`, without
running Douglas–Peucker: the ordering the algorithm would produce is what the byte records.

The constants are the format's: a world tile is 256 px at zoom 0, and the quantized grid
is order 31 (~18.7 mm at the equator). One pixel is ~1,024 grid units at z13 (code 80) and
~32 at z18 (code 40), so **a zoom step of one moves the threshold by ~8 codes** — which is
why the layer recomputes this per view rather than per artifact.

Both clamps matter:

- **0** — a zoom so deep that a pixel is finer than the grid's own cell. The honest answer
  is "drop only the exactly collinear".
- **255** — the reserved *never drop* code. A threshold above it would drop even the
  mandatory vertices and tear every ring open, so 255 *is* maximum thinning.

The reader recipe is normative in [FORMAT](/FORMAT), and the structure behind the byte is
[the BLG-tree](/BLG_TREE).

## Measuring it

`onRowGroup` reports `verticesDecoded` and `verticesDrawn` as a view loads, and
`onLodLoad` reports the whole-view figures — so the thinning ratio is observable rather
than assumed (and equal on a file with nothing to thin, which is how you tell a no-op from
a bug):

```js
onRowGroup: ({ verticesDecoded, verticesDrawn }) => {
  setThinning(verticesDrawn / verticesDecoded);
}
```

The [demo viewer](/viewer) shows exactly that, and has a `simplify` control to move the
tolerance while a view is up — which is the fastest way to see that changing it costs no
requests. On a manifest-less file the control is greyed out with a note saying why, rather
than moving a threshold nothing reads.

## Building an artifact that supports it

`--vertex-err` is off by default, for lines and polygons only:

```sh
.venv/bin/co-geoparquet build roads.parquet out.parquet --streaming --vertex-err
```

It costs ~1.2 B/vertex compressed — +10.4% on a 100k LA-buildings artifact — and the column
is written **immediately before `geometry`**, so one range request still fetches both.

## Next

- [Vertex importance (BLG-tree)](/BLG_TREE) — how the byte is computed and why it works.
- [Attribute columns](/guide/attributes) — the other way to change what you see.
