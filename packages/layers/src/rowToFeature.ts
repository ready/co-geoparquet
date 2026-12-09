import { geoArrowType } from './geometryTypes.js'

import type { RecordBatch } from 'apache-arrow'

type Position = number[]
type Geometry =
  | { type: 'Point'; coordinates: Position }
  | { type: 'MultiPoint'; coordinates: Position[] }
  | { type: 'LineString'; coordinates: Position[] }
  | { type: 'MultiLineString'; coordinates: Position[][] }
  | { type: 'Polygon'; coordinates: Position[][] }
  | { type: 'MultiPolygon'; coordinates: Position[][][] }

type Attribute = string | number | boolean | null

export interface COGeoParquetFeature {
  type: 'Feature'
  geometry: Geometry | null
  properties: Record<string, Attribute>
}

function position(value: unknown): Position | null {
  if (!value || typeof value !== 'object') return null
  const coords = 'x' in value && 'y' in value
    ? [value.x, value.y, ...('z' in value && value.z != null ? [value.z] : [])]
    : Symbol.iterator in value
      ? Array.from(value as Iterable<unknown>)
      : []
  return coords.length >= 2 && coords.every(
    (part): part is number => typeof part === 'number' && Number.isFinite(part)
  ) ? coords : null
}

function list<T>(convert: (value: unknown) => T | null) {
  return (value: unknown): T[] | null => {
    if (!value || typeof value !== 'object' || !(Symbol.iterator in value)) {
      return null
    }
    const result: T[] = []
    for (const item of value as Iterable<unknown>) {
      const converted = convert(item)
      if (converted === null) return null
      result.push(converted)
    }
    return result
  }
}

const positions = list(position)
const lines = list(positions)
const polygons = list(lines)

function geometryFor(extension: string, value: unknown): Geometry | null {
  switch (extension) {
    case 'geoarrow.point': {
      const coordinates = position(value)
      return coordinates && { type: 'Point', coordinates }
    }
    case 'geoarrow.multipoint':
    case 'geoarrow.linestring': {
      const coordinates = positions(value)
      const type = extension === 'geoarrow.multipoint' ? 'MultiPoint' : 'LineString'
      return coordinates && { type, coordinates }
    }
    case 'geoarrow.multilinestring':
    case 'geoarrow.polygon': {
      const coordinates = lines(value)
      const type = extension === 'geoarrow.multilinestring' ? 'MultiLineString' : 'Polygon'
      return coordinates && { type, coordinates }
    }
    case 'geoarrow.multipolygon': {
      const coordinates = polygons(value)
      return coordinates && { type: 'MultiPolygon', coordinates }
    }
    default:
      return null
  }
}

function attribute(value: unknown): Attribute | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') {
    return Number.isSafeInteger(Number(value)) ? Number(value) : String(value)
  }
  if (value instanceof Date) return value.toJSON()
  return undefined
}

/** Convert one row of a GeoArrow batch to a JSON-serializable GeoJSON feature. */
export function rowToFeature(batch: RecordBatch, index: number): COGeoParquetFeature {
  if (!Number.isInteger(index) || index < 0 || index >= batch.numRows) {
    throw new RangeError(`rowToFeature: row index ${index} is outside the batch`)
  }

  let geometry: Geometry | null = null
  const properties: [string, Attribute][] = []
  for (const [column, field] of batch.schema.fields.entries()) {
    const value: unknown = batch.getChildAt(column)?.get(index)
    const encoding = geoArrowType(field.metadata.get('ARROW:extension:name'))
    if (encoding) {
      geometry ??= geometryFor(encoding.extensionName, value)
    } else {
      const scalar = attribute(value)
      if (scalar !== undefined) properties.push([field.name, scalar])
    }
  }
  return { type: 'Feature', geometry, properties: Object.fromEntries(properties) }
}
