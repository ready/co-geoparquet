import { readFileSync } from 'node:fs'
import path from 'node:path'

import { parquetMetadata } from 'hyparquet'

import {
  familyForRecordBatch,
  UnsupportedGeoParquetError
} from '../src/layerSupport.js'
import { ObjectChangedError } from '../src/net.js'
import { chunkSpans } from '../src/parquetReader.js'
import { rowToFeature } from '../src/rowToFeature.js'
import {
  COGeoParquetSourceClosedError,
  createCOGeoParquetSource
} from '../src/source.js'
import { isPlanAborted } from '../src/viewPlan.js'

import type { FetchLike } from '../src/net.js'
import type { COGeoParquetSourceOptions } from '../src/source.js'
import type { DrawableRowGroup } from '../src/viewPlan.js'

// The co-geoparquet artifacts are the viewer's committed ones, except the
// multipoint and multilinestring ones, which live beside this test with the
// plain GeoParquets (a GAME result's shapes).
const FIXTURES = path.join(__dirname, '..', '..', '..', 'viewer', 'data')
const GAME_FIXTURES = path.join(__dirname, 'fixtures')

const HOST = 'https://files.test/'

interface Seen {
  url: string
  range: string | null
}

/** A fetch serving local files the way a bucket does: Range -> 206 + Content-Range + ETag. */
const bucket = (files: Record<string, string>) => {
  const seen: Seen[] = []
  let etag = '"v1"'
  const fetchImpl: FetchLike = async (url, init) => {
    const range = init?.headers?.Range ?? null
    seen.push({ url, range })
    if (init?.signal?.aborted) {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    }
    const file = files[url.replace(HOST, '').split('?')[0]]
    if (file === undefined) return new Response(null, { status: 404 })
    const bytes = readFileSync(file)
    if (range === null) {
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { ETag: etag }
      })
    }
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(range)!
    const start = Number(a)
    const end = Math.min(Number(b), bytes.length - 1)
    return new Response(new Uint8Array(bytes.subarray(start, end + 1)), {
      status: 206,
      headers: {
        ETag: etag,
        'Content-Range': `bytes ${start}-${end}/${bytes.length}`
      }
    })
  }
  return {
    fetchImpl,
    seen,
    replace: (next: string) => {
      etag = next
    }
  }
}

const readAll = async (
  url: string,
  options: COGeoParquetSourceOptions,
  read: { zoom?: number; simplify?: number | false } = {}
) => {
  const source = createCOGeoParquetSource(url, options)
  const explained = await source.explain(read)
  const groups: DrawableRowGroup[] = []
  for await (const item of source.readRowGroups(explained.viewPlan, {
    simplify: explained.simplify
  })) {
    groups.push(item)
  }
  return { source, explained, groups }
}

const attrs = {
  'attrs.parquet': path.join(FIXTURES, 'attrs.parquet'),
  'attrs.gpqm': path.join(FIXTURES, 'attrs.gpqm')
}

async function collect(items: AsyncIterable<DrawableRowGroup>): Promise<DrawableRowGroup[]> {
  const groups: DrawableRowGroup[] = []
  for await (const group of items) groups.push(group)
  return groups
}

describe('COGeoParquetSource on a co-geoparquet artifact', () => {
  it('opens from the manifest footer and reads each row group in one range request', async () => {
    const server = bucket(attrs)
    const { source, explained, groups } = await readAll(
      `${HOST}attrs.parquet`,
      { fetch: server.fetchImpl, columns: ['class', 'height'] }
    )
    const parquetRequests = server.seen.filter((r) =>
      r.url.endsWith('attrs.parquet')
    )
    const picked = explained.viewPlan.picked.flatMap((p) => p.groups)

    expect(picked.length).toBeGreaterThan(0)
    expect(groups).toHaveLength(picked.length)
    // the one-byte identity probe, then one request per row group: no footer read
    expect(parquetRequests[0].range).toBe('bytes=0-0')
    expect(parquetRequests).toHaveLength(1 + groups.length)
    expect(source.getTelemetry()).toMatchObject({
      source: 'manifest',
      footerBytes: 0
    })

    const { batch } = groups[0]
    expect(familyForRecordBatch(batch)).toBe('Polygon')
    expect(batch.schema.fields.map((f) => f.name)).toEqual([
      'lod_level',
      'geometry',
      'class',
      'height'
    ])
    expect(typeof batch.getChild('class')!.get(0)).toBe('string')
    expect(typeof batch.getChild('height')!.get(0)).toBe('number')
  })

  it('reads an explicit manifest URL instead of probing for a companion', async () => {
    const server = bucket(attrs)
    await readAll(`${HOST}attrs.parquet?sig=a`, {
      fetch: server.fetchImpl,
      manifestUrl: `${HOST}attrs.gpqm?sig=b`
    })

    expect(server.seen[0].url).toBe(`${HOST}attrs.gpqm?sig=b`)
    expect(server.seen.some((r) => r.url.includes('gpqm?sig=a'))).toBe(false)
  })

  it('discovers all scalar attributes in one open even if the manifest footer is trimmed', async () => {
    const server = bucket(attrs)
    const { source, groups } = await readAll(`${HOST}attrs.parquet`, {
      fetch: server.fetchImpl,
      manifestUrl: `${HOST}attrs.gpqm`,
      columns: 'all'
    })

    expect(source.getTelemetry()).toMatchObject({ source: 'footer' })
    expect(groups[0].batch.getChild('class')!.get(0)).toEqual(expect.any(String))
    expect(groups[0].batch.getChild('height')!.get(0)).toEqual(expect.any(Number))
    const requests = server.seen.length
    await expect(source.getColumns()).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'class' }),
      expect.objectContaining({ name: 'height' })
    ]))
    expect(server.seen).toHaveLength(requests)
    expect(server.seen.filter((request) => request.url.endsWith('.gpqm'))).toHaveLength(1)
  })

  it('reads only newly projected chunks and reuses cached geometry', async () => {
    const server = bucket(attrs)
    const { source, groups, explained } = await readAll(`${HOST}attrs.parquet`, {
      fetch: server.fetchImpl,
      columns: ['class']
    })
    const seen = server.seen.length
    const metadata = parquetMetadata(Uint8Array.from(readFileSync(attrs['attrs.parquet'])).buffer)
    const heightSpans = metadata.row_groups.flatMap((_, index) =>
      chunkSpans(metadata, index, ['height'], 0).map(([start, end]) => `bytes=${start}-${end - 1}`)
    )
    const heights = await collect(source.readRowGroups(explained.viewPlan, {
      ...explained,
      columns: ['height']
    }))
    const requests = server.seen.slice(seen)
    expect(requests).toHaveLength(groups.length)
    expect(heightSpans).toEqual(expect.arrayContaining(requests.map((r) => r.range)))
    for (const item of heights) {
      const before = groups.find(({ level, group }) => level === item.level && group === item.group)
      expect(item.part?.x).toBe(before?.part?.x)
      expect(item.batch.getChild('height')?.get(0)).toEqual(expect.any(Number))
      expect(item.batch.getChild('class')).toBeNull()
    }
    const after = server.seen.length
    const both = await collect(source.readRowGroups(explained.viewPlan, {
      columns: ['class', 'height'],
      simplify: explained.simplify
    }))
    expect(both[0].batch.getChild('class')?.get(0)).toEqual(expect.any(String))
    expect(server.seen).toHaveLength(after)
    expect(source.getTelemetry().cachedRowGroups).toBe(groups.length)
    await source.close()
    expect(source.getTelemetry().cacheBytes).toBe(0)
  })

  it('keeps disjoint column reads in the same cache and reads a full footer once', async () => {
    const server = bucket(attrs)
    const { source, explained, groups } = await readAll(`${HOST}attrs.parquet`, {
      fetch: server.fetchImpl,
      manifestUrl: `${HOST}attrs.gpqm`
    })
    const plan = explained.viewPlan
    const afterGeometry = server.seen.length
    await Promise.all([
      collect(source.readRowGroups(plan, { columns: ['class'] })),
      collect(source.readRowGroups(plan, { columns: ['height'] }))
    ])
    expect(server.seen).toHaveLength(afterGeometry + 2 * groups.length)
    const beforeFooter = server.seen.length
    const reads = await Promise.all([
      collect(source.readRowGroups(plan, { columns: 'all' })),
      collect(source.readRowGroups(plan, { columns: 'all' }))
    ])
    expect(reads[0][0].batch.getChild('class')?.get(0)).toEqual(expect.any(String))
    expect(reads[1][0].batch.getChild('height')?.get(0)).toEqual(expect.any(Number))
    expect(source.getTelemetry().footerBytes).toBeGreaterThan(0)
    const afterFooter = server.seen.length
    expect(afterFooter).toBeGreaterThan(beforeFooter)
    const footerRanges = server.seen.slice(beforeFooter).map((request) => request.range)
    expect(new Set(footerRanges).size).toBe(footerRanges.length)
    await collect(source.readRowGroups(plan, { columns: 'all' }))
    expect(server.seen).toHaveLength(afterFooter)
    expect(server.seen.filter((request) => request.url.endsWith('.gpqm'))).toHaveLength(1)
    await source.close()
  })

  it('loads the codec for a newly projected column outside the embedded footer', async () => {
    const server = bucket({
      'mixed-codec.parquet': path.join(GAME_FIXTURES, 'mixed-codec.parquet'),
      'mixed-codec.gpqm': path.join(GAME_FIXTURES, 'mixed-codec.gpqm')
    })
    // The embedded footer describes Snappy geometry. Only the file footer describes ZSTD height.
    const { source, explained, groups } = await readAll(`${HOST}mixed-codec.parquet`, {
      manifestUrl: `${HOST}mixed-codec.gpqm`,
      fetch: server.fetchImpl
    })
    expect(source.getTelemetry().footerBytes).toBe(0)
    await expect(source.getColumns()).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'height' })
    ]))
    const requests = server.seen.length
    const [projected] = await collect(source.readRowGroups(explained.viewPlan, {
      columns: ['height']
    }))

    expect(server.seen).toHaveLength(requests + 1)
    expect(projected.part?.x).toBe(groups[0].part?.x)
    expect(Array.from(projected.batch.getChild('height')!)).toEqual([45, 12])
    await source.close()
  })

  it('thins vertex_err geometry by zoom and rebuilds it without refetching', async () => {
    const server = bucket({
      'polygons_verr.parquet': path.join(FIXTURES, 'polygons_verr.parquet'),
      'polygons_verr.gpqm': path.join(FIXTURES, 'polygons_verr.gpqm')
    })
    const { source, explained, groups } = await readAll(
      `${HOST}polygons_verr.parquet`,
      { fetch: server.fetchImpl },
      { zoom: 8, simplify: 1 }
    )
    const decoded = groups.reduce((n, g) => n + g.verticesDecoded, 0)
    const drawn = groups.reduce((n, g) => n + g.verticesDrawn, 0)
    const requests = server.seen.length

    expect(explained.simplify.qMin).toBeGreaterThan(0)
    expect(drawn).toBeLessThan(decoded)

    const full = groups.map((g) => source.rebuild(g, { qMin: 0 }))
    expect(full.reduce((n, g) => n + g.verticesDrawn, 0)).toBe(decoded)
    expect(server.seen).toHaveLength(requests)
  })

  it('fails with ObjectChangedError when the object is replaced mid-session', async () => {
    const server = bucket(attrs)
    const source = createCOGeoParquetSource(`${HOST}attrs.parquet`, {
      fetch: server.fetchImpl
    })
    const { viewPlan } = await source.explain()
    server.replace('"v2"')

    const reading = (async () => {
      for await (const _ of source.readRowGroups(viewPlan)) {
        // drain
      }
    })()
    await expect(reading).rejects.toBeInstanceOf(ObjectChangedError)
  })

  it('stops reading when the plan is aborted', async () => {
    const server = bucket(attrs)
    const source = createCOGeoParquetSource(`${HOST}attrs.parquet`, {
      fetch: server.fetchImpl,
      concurrency: 1
    })
    const { viewPlan } = await source.explain()
    const controller = new AbortController()
    let read = 0
    const reading = (async () => {
      for await (const _ of source.readRowGroups(viewPlan, {
        signal: controller.signal
      })) {
        read += 1
        controller.abort()
      }
    })()

    await expect(reading).rejects.toSatisfy(isPlanAborted)
    expect(read).toBe(1)
  })

  it('classifies closure during open and on later calls as cancellation', async () => {
    const onError = vi.fn()
    const source = createCOGeoParquetSource(`${HOST}attrs.parquet`, {
      fetch: bucket(attrs).fetchImpl,
      onError
    })
    const opening = source.getMetadata()
    await source.close()

    await expect(opening).rejects.toSatisfy(isPlanAborted)
    await expect(source.getColumns()).rejects.toBeInstanceOf(COGeoParquetSourceClosedError)
    expect(onError).not.toHaveBeenCalled()
  })

  it('classifies closure during iteration as cancellation', async () => {
    const source = createCOGeoParquetSource(`${HOST}attrs.parquet`, {
      fetch: bucket(attrs).fetchImpl,
      concurrency: 1
    })
    const { viewPlan } = await source.explain()
    const rows = source.readRowGroups(viewPlan)
    expect((await rows.next()).done).toBe(false)
    await source.close()
    await expect(rows.next()).rejects.toSatisfy(isPlanAborted)
  })
  // Nesting depth alone reads a MultiPoint as a LineString and a
  // MultiLineString as a Polygon, so the tag must come from the manifest.
  it.each([
    ['multipoint', 'Point'],
    ['multilinestring', 'LineString']
  ] as const)(
    'tags a %s artifact with its own type, not the type of its depth',
    async (type, family) => {
      const server = bucket({
        [`${type}.parquet`]: path.join(GAME_FIXTURES, `${type}.parquet`),
        [`${type}.gpqm`]: path.join(GAME_FIXTURES, `${type}.gpqm`)
      })
      const { groups } = await readAll(`${HOST}${type}.parquet`, {
        fetch: server.fetchImpl
      })
      const { batch } = groups[0]

      expect(
        batch.schema.fields
          .find((f) => f.name === 'geometry')!
          .metadata.get('ARROW:extension:name')
      ).toBe(`geoarrow.${type}`)
      expect(familyForRecordBatch(batch)).toBe(family)
      expect(rowToFeature(batch, 0).geometry).toMatchObject({
        type: type === 'multipoint' ? 'MultiPoint' : 'MultiLineString'
      })
    }
  )
})

describe('COGeoParquetSource on a plain GeoParquet (a GAME result)', () => {
  const game = {
    'multipolygon.parquet': path.join(
      GAME_FIXTURES,
      'multipolygon-geoarrow.parquet'
    ),
    'points.parquet': path.join(GAME_FIXTURES, 'point-interleaved.parquet'),
    'wkb.parquet': path.join(GAME_FIXTURES, 'mixed-wkb.parquet')
  }

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('reads every row group and carries every scalar column', async () => {
    const server = bucket(game)
    const { explained, groups } = await readAll(`${HOST}multipolygon.parquet`, {
      fetch: server.fetchImpl,
      manifestUrl: null
    })
    const { batch } = groups[0]

    expect(explained.spatial.support).toBe('none')
    expect(server.seen.some((r) => r.url.endsWith('.gpqm'))).toBe(false)
    expect(batch.numRows).toBe(2)
    expect(familyForRecordBatch(batch)).toBe('MultiPolygon')
    expect(batch.getChild('name')!.get(0)).toEqual(expect.any(String))
    expect(typeof batch.getChild('pop')!.get(0)).toBe('bigint')
    const feature = rowToFeature(batch, 0)
    expect(feature).toMatchObject({
      type: 'Feature',
      geometry: { type: 'MultiPolygon' },
      properties: { name: batch.getChild('name')!.get(0) }
    })
    expect(feature.properties).not.toHaveProperty('geometry')
    expect(() => JSON.stringify(feature)).not.toThrow()
  })

  it('falls back to plain when the companion manifest is missing', async () => {
    const server = bucket(game)
    const { groups } = await readAll(`${HOST}points.parquet`, {
      fetch: server.fetchImpl
    })
    const geometry = groups[0].batch.getChild('geometry')!

    expect(server.seen[0].url).toBe(`${HOST}points.gpqm`)
    expect(familyForRecordBatch(groups[0].batch)).toBe('Point')
    expect(Number.isFinite(geometry.get(0)!.x)).toBe(true)
    expect(rowToFeature(groups[0].batch, 0).geometry).toEqual({
      type: 'Point',
      coordinates: [geometry.get(0)!.x, geometry.get(0)!.y]
    })
  })

  it('refuses WKB geometry before reading any row group', async () => {
    const server = bucket(game)
    const source = createCOGeoParquetSource(`${HOST}wkb.parquet`, {
      fetch: server.fetchImpl,
      manifestUrl: null
    })

    await expect(source.explain()).rejects.toBeInstanceOf(
      UnsupportedGeoParquetError
    )
  })
})
