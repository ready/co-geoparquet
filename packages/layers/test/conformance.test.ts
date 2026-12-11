import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { decodeManifest, requireField } from '../src/manifest.js'
import { planView } from '../src/query.js'
import type { Manifest, ManifestFieldArray } from '../src/manifest.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(here, '../../..')
const FIXTURE_DIR = path.join(REPO_ROOT, 'conformance/fixtures')
const EXPECTED_DIR = path.join(REPO_ROOT, 'conformance/expected')

interface ExpectedLayer {
  readonly hilbert_start: number[]
  readonly [wireField: string]: number[]
}

interface ExpectedFixture {
  readonly views?: readonly {
    bbox: readonly [number, number, number, number]
    budget: number
    level: number
  }[]
  readonly header: Record<string, unknown>
  readonly layers: readonly ExpectedLayer[]
}

/** Pull each layer's `hilbert_start` array out of the raw JSON text as exact BigInts,
 *  bypassing JSON.parse's double-precision rounding for values above 2^53. */
function extractHilbertStartExact(rawJsonText: string): bigint[][] {
  const out: bigint[][] = []
  const re = /"hilbert_start"\s*:\s*\[([\s\S]*?)\]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(rawJsonText)) !== null) {
    const body = m[1] ?? ''
    const nums = body
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .map((s) => BigInt(s))
    out.push(nums)
  }
  return out
}

function fieldAsNumberArray(field: ManifestFieldArray): number[] {
  return field.representation === 'bigint'
    ? Array.from(field.values, Number)
    : Array.from(field.values)
}

interface Case {
  readonly name: string
  readonly manifest: Manifest
  readonly expected: ExpectedFixture
  readonly expectedHilbertStart: readonly bigint[][]
}

function loadCase(name: string): Case {
  const bytes = gunzipSync(readFileSync(path.join(FIXTURE_DIR, `${name}.gpqm`)))
  const manifest = decodeManifest(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  )
  const rawText = readFileSync(path.join(EXPECTED_DIR, `${name}.json`), 'utf8')
  return {
    name,
    manifest,
    expected: JSON.parse(rawText) as ExpectedFixture,
    expectedHilbertStart: extractHilbertStartExact(rawText)
  }
}

const NAMES = readdirSync(FIXTURE_DIR)
  .filter((f) => f.endsWith('.gpqm'))
  .map((f) => f.slice(0, -'.gpqm'.length))
  .sort()
const CASES = NAMES.map(loadCase)

test('conformance: the fixture directory is not empty', () => {
  assert.ok(CASES.length > 0, `no .gpqm fixtures found in ${FIXTURE_DIR}`)
})

for (const { name, manifest, expected, expectedHilbertStart } of CASES) {
  for (const view of expected.views ?? []) {
    test(`conformance [${name}]: viewport ${view.bbox} at row budget ${view.budget}`, () => {
      assert.equal(planView(manifest, view.bbox, view.budget).level, view.level)
    })
  }

  test(`conformance [${name}]: magic and layer count match the fixture`, () => {
    assert.equal(manifest.magic, 'GPQM3')
    assert.equal(manifest.layers.length, expected.layers.length)
  })

  test(`conformance [${name}]: header matches expected/${name}.json exactly`, () => {
    assert.deepStrictEqual(manifest.header, expected.header)
  })

  test(`conformance [${name}]: hilbert_start matches exactly (BigInt-precise) for every layer`, () => {
    assert.equal(
      expectedHilbertStart.length,
      expected.layers.length,
      'test bug: regex extraction miscounted layers'
    )
    for (let i = 0; i < manifest.layers.length; i++) {
      const layer = manifest.layers[i]!
      const got = Array.from(layer.hilbertStart)
      const want = expectedHilbertStart[i]!
      assert.deepStrictEqual(got, want, `layer ${i} hilbert_start`)
    }
  })

  test(`conformance [${name}]: every declared field matches expected/${name}.json exactly`, () => {
    for (let i = 0; i < manifest.layers.length; i++) {
      const layer = manifest.layers[i]!
      const expectedLayer = expected.layers[i]!
      for (const wire of manifest.header.fields) {
        const field = layer.fields.get(wire)
        assert.ok(field, `layer ${i} missing decoded field "${wire}"`)
        const got = fieldAsNumberArray(field)
        const want = expectedLayer[wire]
        assert.ok(
          want,
          `expected fixture missing field "${wire}" for layer ${i}`
        )
        assert.deepStrictEqual(got, want, `layer ${i} field "${wire}"`)
      }
    }
  })

  test(`conformance [${name}]: row_count field is readable via requireField`, () => {
    const layer = manifest.layers[0]!
    const rowCount = requireField(layer, 'row_count', 'number')
    assert.deepStrictEqual(
      Array.from(rowCount),
      expected.layers[0]!['row_count']
    )
  })
}

test('older and malformed line hints keep the supported fallback', () => {
  const { manifest } = loadCase('line_adaptive')
  const { vertex_grid, ...areaPolicy } = manifest.header.line_lod!
  const dense = [-0.1, -0.1, 0.49, 1.1] as const
  const plan = (line_lod: typeof manifest.header.line_lod) =>
    planView(
      { ...manifest, header: { ...manifest.header, line_lod } },
      dense,
      60000
    ).level
  assert.equal(plan(manifest.header.line_lod), 4)
  assert.equal(plan(areaPolicy), 9)
  assert.equal(
    plan({ ...areaPolicy, vertex_grid: { ...vertex_grid!, counts: [] } }),
    9
  )
  assert.equal(plan({ ...areaPolicy, overview_level: -1 }), plan(undefined))
})
