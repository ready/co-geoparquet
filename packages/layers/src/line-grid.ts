import type { Manifest } from './manifest.js'

type LinePolicy = NonNullable<Manifest['header']['line_lod']>
const cache = new WeakMap<LinePolicy, Float64Array[] | null>()

function prefixTables(policy: LinePolicy, size: number): Float64Array[] | null {
  const levels = policy.vertex_grid!.counts
  if (
    !Array.isArray(levels) ||
    levels.length !== policy.cumulative_vertices.length
  )
    return null
  const tables: Float64Array[] = []
  const stride = size + 1
  let total = 0
  for (const cells of levels) {
    if (!Array.isArray(cells) || cells.length !== size * size) return null
    const table = new Float64Array(stride * stride)
    for (let y = 0; y < size; y++) {
      let row = 0
      for (let x = 0; x < size; x++) {
        const count = cells[y * size + x]
        if (!Number.isSafeInteger(count) || count < 0) return null
        row += count
        table[(y + 1) * stride + x + 1] = table[y * stride + x + 1]! + row
      }
    }
    total += table[table.length - 1]!
    if (total !== policy.cumulative_vertices[tables.length]) return null
    tables.push(table)
  }
  return tables
}

function integral(
  table: Float64Array,
  size: number,
  x: number,
  y: number
): number {
  const ix = Math.min(Math.floor(x), size - 1),
    iy = Math.min(Math.floor(y), size - 1)
  const dx = x - ix,
    dy = y - iy,
    stride = size + 1,
    i = iy * stride + ix
  const top = table[i]! * (1 - dx) + table[i + 1]! * dx
  const bottom = table[i + stride]! * (1 - dx) + table[i + stride + 1]! * dx
  return top * (1 - dy) + bottom * dy
}

export function gridLevelLimit(
  policy: LinePolicy,
  left: number,
  top: number,
  right: number,
  bottom: number
): number | undefined {
  const size = policy.vertex_grid?.size
  if (size !== 16 && size !== 32 && size !== 64) return undefined
  let tables = cache.get(policy)
  if (tables === undefined) {
    tables = prefixTables(policy, size)
    cache.set(policy, tables)
  }
  if (!tables) return undefined
  const inGrid = (fraction: number) => Math.max(0, Math.min(1, fraction)) * size
  const x0 = inGrid(left),
    y0 = inGrid(top),
    x1 = inGrid(right),
    y1 = inGrid(bottom)
  const budget = policy.cumulative_vertices[policy.overview_level]!
  let visible = 0
  for (const [level, table] of tables.entries()) {
    visible +=
      integral(table, size, x1, y1) -
      integral(table, size, x0, y1) -
      integral(table, size, x1, y0) +
      integral(table, size, x0, y0)
    if (visible > budget) return Math.max(0, level - 1)
  }
  return tables.length - 1
}
