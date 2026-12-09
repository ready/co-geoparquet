/**
 * The six GeoArrow geometry types and what each one means to this reader. One table, so the
 * depth a manifest header implies, the depth a GeoParquet `geo` encoding implies, the
 * `ARROW:extension:name` a record batch is tagged with, and the deck.gl sublayer family that
 * draws it can never disagree.
 *
 * Dependency-free: `manifest.ts`-side code and the Arrow-building side both read it.
 */

/** GeoArrow list-nesting depth: Point 0, LineString 1, Polygon 2, MultiPolygon 3. */
export type GeometryDepth = 0 | 1 | 2 | 3

/** Which `@geoarrow/deck.gl-geoarrow` layer class draws a batch. A `Multi*` type maps to
 *  the same family as its singular: the family names the layer, not the geometry. */
export type GeometryFamily = 'Point' | 'LineString' | 'Polygon' | 'MultiPolygon'

/** Whether the innermost vertex lists are closed RINGS (Polygon, MultiPolygon) or open LINES
 *  (everything else). Thinning wants different minimum lengths for the two, and nesting
 *  depth alone cannot tell them apart: depth 2 is Polygon OR MultiLineString. */
export type VertexListKind = 'rings' | 'lines'

export interface GeoArrowType {
  readonly depth: GeometryDepth
  readonly extensionName: string
  readonly family: GeometryFamily
  readonly lists: VertexListKind
}

/**
 * Keyed by lower-case type name -- the form a GeoParquet `geo` encoding uses. A manifest
 * header's GeoJSON-style name (`"MultiPolygon"`) and an Arrow extension name
 * (`"geoarrow.multipolygon"`) both reach the same row through {@link geoArrowType}.
 *
 * The extension name is a property of the TYPE and not of the depth: `multipoint` nests
 * exactly as deeply as `linestring` and `multilinestring` as deeply as `polygon`, so a
 * depth-derived name would tag a bag of points `geoarrow.linestring` and draw it as a path.
 */
export const GEOARROW_TYPES: ReadonlyMap<string, GeoArrowType> = new Map<
  string,
  GeoArrowType
>([
  [
    'point',
    {
      depth: 0,
      extensionName: 'geoarrow.point',
      family: 'Point',
      lists: 'lines'
    }
  ],
  [
    'multipoint',
    {
      depth: 1,
      extensionName: 'geoarrow.multipoint',
      family: 'Point',
      lists: 'lines'
    }
  ],
  [
    'linestring',
    {
      depth: 1,
      extensionName: 'geoarrow.linestring',
      family: 'LineString',
      lists: 'lines'
    }
  ],
  [
    'multilinestring',
    {
      depth: 2,
      extensionName: 'geoarrow.multilinestring',
      family: 'LineString',
      lists: 'lines'
    }
  ],
  [
    'polygon',
    {
      depth: 2,
      extensionName: 'geoarrow.polygon',
      family: 'Polygon',
      lists: 'rings'
    }
  ],
  [
    'multipolygon',
    {
      depth: 3,
      extensionName: 'geoarrow.multipolygon',
      family: 'MultiPolygon',
      lists: 'rings'
    }
  ]
])

/** The row for a type name in any of the three spellings, or `undefined` for anything this
 *  reader does not render (`GeometryCollection`, `wkb`, a typo). */
export function geoArrowType(
  name: string | undefined
): GeoArrowType | undefined {
  if (name === undefined) return undefined
  const lower = name.toLowerCase()
  return GEOARROW_TYPES.get(
    lower.startsWith('geoarrow.') ? lower.slice('geoarrow.'.length) : lower
  )
}

/** The extension name a column of the given depth is tagged with when built from a manifest
 *  artifact, whose writer produces only the four singular-or-MultiPolygon types. */
export const EXTENSION_NAME_BY_DEPTH: Readonly<Record<GeometryDepth, string>> =
  {
    0: GEOARROW_TYPES.get('point')!.extensionName,
    1: GEOARROW_TYPES.get('linestring')!.extensionName,
    2: GEOARROW_TYPES.get('polygon')!.extensionName,
    3: GEOARROW_TYPES.get('multipolygon')!.extensionName
  }

export const FAMILY_BY_DEPTH: Readonly<Record<GeometryDepth, GeometryFamily>> =
  {
    0: 'Point',
    1: 'LineString',
    2: 'Polygon',
    3: 'MultiPolygon'
  }

/** GeoArrow nesting depth implied by a manifest header's `geometry_types`, or `undefined`
 *  when it says nothing this reader recognises (an absent key, an empty list, or only types
 *  these layers cannot render). A list naming several types takes the deepest, since the
 *  column has to be nested deeply enough for all of them. */
export function depthForGeometryTypes(
  types: readonly string[] | undefined
): GeometryDepth | undefined {
  if (types === undefined) return undefined
  let deepest: GeometryDepth | undefined
  for (const type of types) {
    const depth = geoArrowType(type)?.depth
    if (depth === undefined) continue
    if (deepest === undefined || depth > deepest) deepest = depth
  }
  return deepest
}
