# Attribute columns and styling

Geometry alone gets you a shape. Colouring it by a property means carrying that property's
Parquet column along with the geometry, which is what `columns` does.

```js
new COGeoParquetLayer({
  // The column belongs in the id: `columns` decides how the fetcher READS, and the layer
  // settles that once when it initializes. A new id is how deck.gl is told to start over.
  id: "buildings-class",
  source: "https://…/ca-buildings.parquet",
  columns: ["class"],
  polygonProps: {
    getFillColor: ({ index, data }) => {
      const column = data.data.getChild("class");
      const value = column ? column.get(index) : null;
      return value == null ? [110, 118, 132] : paletteFor(value);
    },
    updateTriggers: { getFillColor: "class" },
  },
})
```

Pass `columns: "all"` to read every supported scalar attribute. The source opens the
full Parquet schema once and uses it for both projection and `getColumns()`.

Requested columns arrive as extra fields on each row group's `RecordBatch`, so an accessor
is a plain `getChild(name).get(index)` — null-safe, because a row group may carry no value.

## Rules

- **Top-level columns only.** Nested ones (a struct, a list, a GeoArrow geometry) are
  refused.
- **`columns` is read once, at init.** It decides how the fetcher reads. Changing the set
  needs a new layer `id` — which is why the column name belongs *in* the id, as above.
- **`updateTriggers` is still your job.** deck.gl cannot see inside an accessor closure;
  give it something that changes when the colouring should.
- **The LOD level needs no column.** Every batch carries `lod_level` built from the
  manifest layer the row group came from, whether or not the artifact has the column. So
  colouring by LOD level costs nothing:

  ```js
  polygonProps: {
    getFillColor: ({ index, data }) => LOD_PALETTE[data.data.getChild("lod_level").get(index)],
  }
  ```

## What it costs

**Nothing, if the manifest addresses the column.** An artifact built with
`--attribute-offsets` (the default) records each passthrough column's byte range per row
group, so a reader fetches one the same way it fetches geometry: from the manifest, with no
footer read. `getTelemetry().source` (and `formatSpecificMetadata.source` from
`getMetadata({ formatSpecificMetadata: true })`) stays `"manifest"` and
`getTelemetry().footerBytes` stays `0`.

**One Parquet footer read, if it does not.** That is the case for an artifact built with
`--attribute-offsets none`, for one built before the feature existed, and for any column the
manifest does not address — the reason string names the column that forced it. Only the
footer says where an unaddressed chunk is. (This is the *planned* read. On the
[plain path](/guide/plain-geoparquet) the table is the whole file, so every column is
already there and `columns` is ignored — see below.)

The rest of this section is the cost when the column is **not** addressed. On the California
buildings artifact that footer is 10.40 MB, paid once at open, and the columns themselves
are nearly free ([Measurements §5](/MEASUREMENTS)):

| columns carried | source | open | whole L0 | payload past the footer |
|---|---|---|---|---|
| geometry only | manifest | 0 req · 0 B | 8 req · 1.70 MB | 1.70 MB |
| `["class", "height"]` | footer | 2 req · 10.40 MB | 10 req · 12.17 MB | 1.77 MB (+4.1%) |
| all 4 (`id`, `class`, `subtype`, `height`) | footer | 2 req · 10.40 MB | 10 req · 12.26 MB | 1.86 MB (+9.4%) |

So the shape of the cost is: a fixed, once-per-session footer read that scales with the
*file*, then per-view payload that scales with the columns. Two consequences worth
designing around:

- **Ask for every column you might want, at once.** The footer is the expensive part and
  it is paid whether you carry one column or four. A second layer with a different
  `columns` set pays a second footer.
- **Don't add a column to a geometry-only view for free.** Going from none to one is the
  step that costs 10.40 MB on that artifact; going from one to four costs 90 KB.
- **Or build the artifact so the question does not arise.** With the column addressed,
  going from none to one costs nothing at open and only the column's own bytes per view.
  The trade moves to the manifest, which grows by about a fifth per addressed column — see
  [`--attribute-offsets`](/guide/creating-artifacts#attribute-offsets).

`getTelemetry()` (reached through `onSource`) reports `footerBytes` so an app can show what
it paid, and `getMetadata({ formatSpecificMetadata: true })`'s `source` reports `"manifest"`
(the manifest's footer was used) versus `"footer"`.

::: info Free on the plain path
A [plain GeoParquet](/guide/plain-geoparquet) read carries **every** column and `columns` is
ignored: the table *is* the file, so there is nothing to select and no footer step to pay
for. `getColumns()` answers from metadata already in hand at 0 extra bytes, and recolouring by
another attribute costs no requests and no new layer `id` — the one place this API is
cheaper without a manifest than with one. `getTelemetry().footerBytes` stays `0`.
:::

## Discovering the columns

`source.getColumns()` lists the file's top-level columns, reading the footer once and lazily
— an app that never asks never pays for it, and on the plain path it costs nothing at all:

```js
onSource: async (source) => {
  if (!source) return;
  for (const col of await source.getColumns()) console.log(col);
}
```

The [demo viewer](/viewer)'s "list columns" button is exactly this call, and then offers
each column as a colour-by choice: string columns take a hashed palette, numeric columns
ramp over the domain observed so far, and nested columns are greyed out because they cannot
be carried. On a manifest-less file it reports `from the table, no footer read` and the
request count does not move.

## Next

- [Simplify by zoom](/guide/simplify) — the other prop that changes what is drawn.
- [The deck.gl layer](/guide/deckgl-layer#props) — the full prop tables.
