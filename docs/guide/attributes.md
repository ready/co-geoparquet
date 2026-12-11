# Attribute columns and styling

To colour geometry by a property, carry that property's Parquet column along with it using
`columns`:

```js
new COGeoParquetLayer({
  // `columns` is read once, at init, so the column belongs in the id:
  // a new id is how deck.gl is told to start over.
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

Requested columns arrive as fields on each row group's `RecordBatch`. Read them with
`getChild(name).get(index)`, null-safe, because a row group may have no value.

## Rules

- **Top-level columns only.** Nested ones (a struct, a list, a geometry) are refused.
- **`columns` is read once, at init.** Changing the set needs a new layer `id`.
- **`updateTriggers` is your job.** deck.gl cannot see inside an accessor closure.
- **The LOD level needs no column.** Every batch carries `lod_level`, so colouring by it
  is free:

  ```js
  polygonProps: {
    getFillColor: ({ index, data }) => LOD_PALETTE[data.data.getChild("lod_level").get(index)],
  }
  ```

## What it costs

**Nothing extra at open, if the manifest addresses the column.** An artifact built with
`--attribute-offsets` (the default) records each attribute column's byte range per row
group, so the column is fetched like geometry, with no footer read. `source` stays
`"manifest"` and `footerBytes` stays `0`.

**One Parquet footer read, if it does not.** That applies to an artifact built with
`--attribute-offsets none`, and to any column the manifest does not address; `footerReason`
names the column. The footer read happens once at open and its size grows with the file, not
with the number of columns. After that, each view pays only for the columns' own bytes.

So:

- **Ask for every column you might need at once.** The footer costs the same for one column
  or four, and a second layer with a different `columns` set reads it again.
- **Or address the columns at build time.** Then carrying a column costs only its own bytes
  per view. The manifest grows by about a fifth per addressed column; see
  [`--attribute-offsets`](/guide/creating-artifacts#attribute-offsets).

`getTelemetry()` (through `onSource`) reports `footerBytes`, and
`getMetadata({ formatSpecificMetadata: true })`'s `source` reports `"manifest"` or `"footer"`.

::: info Free on the plain path
A [plain GeoParquet](/guide/plain-geoparquet) read carries every column and ignores
`columns`. `getColumns()` costs no extra bytes, and recolouring by another attribute needs
no requests and no new layer `id`.
:::

## Discovering the columns

`source.getColumns()` lists the file's top-level columns, reading the footer once, lazily
(free on the plain path):

```js
onSource: async (source) => {
  if (!source) return;
  for (const col of await source.getColumns()) console.log(col);
}
```

The [demo viewer](/viewer)'s "list columns" button makes this call and offers each column as
a colour-by choice: string columns get a hashed palette, numeric columns a ramp over the
values seen so far, and nested columns are greyed out.

## Next

- [Simplify by zoom](/guide/simplify): the other prop that changes what is drawn.
- [The deck.gl layer](/guide/deckgl-layer#props): the full prop tables.
