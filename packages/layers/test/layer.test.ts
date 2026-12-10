import { GeoArrowPolygonLayer, GeoArrowScatterplotLayer } from '@geoarrow/deck.gl-geoarrow'

import { COGeoParquetLayer } from '../src/COGeoParquetLayer.js'
import { PolygonFillLayer } from '../src/PolygonFillLayer.js'
import { buildRecordBatch } from '../src/geoarrow.js'
import { createCOGeoParquetSource } from '../src/source.js'

import type { Layer, PickingInfo } from '@deck.gl/core'
import type { COGeoParquetExplain } from '../src/source.js'
import type { DrawableRowGroup } from '../src/viewPlan.js'

function pointGroup(): DrawableRowGroup {
  return {
    level: 2,
    group: 3,
    batch: buildRecordBatch(0, {
      x: Float64Array.of(-118),
      y: Float64Array.of(34),
      offsets: [],
      lodLevel: Uint8Array.of(2)
    }),
    rows: 1,
    verticesDecoded: 1,
    verticesDrawn: 1,
    part: null
  }
}

describe('COGeoParquetLayer picking', () => {
  it('reports the row group even when a custom factory renames its sublayer', () => {
    const onClick = vi.fn()
    const layer = new COGeoParquetLayer({
      id: 'map',
      onClick: ({ batch, index, rowGroupKey }) => {
        onClick(batch, index, rowGroupKey)
      },
      sublayer: (_family, { rowGroupKey, ...props }) =>
        new GeoArrowScatterplotLayer({ ...props, id: `custom-${rowGroupKey}` })
    })
    layer.initializeState()
    const group = pointGroup()
    layer.state.rowGroups.set('L2:3', group)
    const [sourceLayer] = layer.renderLayers() as Layer[]
    const info: PickingInfo = {
      layer, index: 0, picked: true, x: 0, y: 0, color: null, pixelRatio: 1
    }

    expect(sourceLayer.id).toBe('custom-L2:3')
    const picked = layer.getPickingInfo({ info, mode: 'click', sourceLayer })
    expect(picked).toMatchObject({
      rowGroupKey: 'L2:3',
      batch: group.batch,
      index: 0
    })
    layer.onClick(picked, undefined)
    expect(onClick).toHaveBeenCalledWith(group.batch, 0, 'L2:3')
    expect(layer.getPickingInfo({
      info: { layer, index: -1, picked: false, x: 0, y: 0, color: null, pixelRatio: 1 },
      mode: 'hover',
      sourceLayer
    })).not.toHaveProperty('batch')
  })
})

describe('COGeoParquetLayer column projection', () => {
  it('keeps the previous sublayer until the new style has its columns', async () => {
    const source = createCOGeoParquetSource('https://files.test/points.parquet')
    const before = pointGroup()
    const after = {
      ...before,
      batch: buildRecordBatch(0, {
        x: Float64Array.of(-118),
        y: Float64Array.of(34),
        offsets: [],
        lodLevel: Uint8Array.of(2),
        attributes: new Map([['height', [12]]])
      })
    }
    const viewPlan: COGeoParquetExplain['viewPlan'] = {
      level: 2,
      picked: [{ level: 2, groups: [3] }],
      ranges: [],
      estimatedRows: 1,
      plannedRows: 1
    }
    vi.spyOn(source, 'explain').mockResolvedValue({
      spatial: { enabled: true, support: 'pushdown' },
      viewPlan,
      simplify: {}
    })
    let release!: () => void
    const waiting = new Promise<void>((resolve) => { release = resolve })
    const read = vi.spyOn(source, 'readRowGroups').mockImplementation(async function* () {
      await waiting
      yield after
    })

    const layer = new COGeoParquetLayer({
      id: 'map',
      source,
      columns: ['height'],
      sublayer: (_family, props) => {
        expect(props.data.getChild('height')?.get(0)).toBe(12)
        return new GeoArrowScatterplotLayer(props)
      }
    })
    layer.initializeState()
    layer.state.source = source
    layer.state.opened = true
    layer.state.kind = 'manifest'
    layer.state.rowGroups.set('L2:3', before)
    const previous = new GeoArrowScatterplotLayer({ data: before.batch })
    vi.spyOn(layer, 'getSubLayers').mockReturnValue([previous])
    vi.spyOn(layer, 'setNeedsUpdate').mockImplementation(() => {})
    layer['_readOptions'] = () => ({ bbox: [-180, -90, 180, 90], options: {} })

    const loading = layer['_load']()
    expect(layer.renderLayers()).toEqual([previous])
    release()
    await loading

    expect(read).toHaveBeenCalledWith(viewPlan, expect.objectContaining({ columns: ['height'] }))
    const [next] = layer.renderLayers() as Layer[]
    expect(next.props.data).toBe(after.batch)
  })
})

describe('PolygonFillLayer', () => {
  it('uses the updated fill for the default polygon sublayer', () => {
    const layer = new COGeoParquetLayer({ id: 'map' })
    layer.initializeState()
    const batch = buildRecordBatch(2, {
      x: Float64Array.of(0, 1, 1, 0),
      y: Float64Array.of(0, 0, 1, 0),
      offsets: [Int32Array.of(0, 1), Int32Array.of(0, 4)],
      lodLevel: Uint8Array.of(0)
    })
    layer.state.rowGroups.set('L0:0', { ...pointGroup(), batch })

    const [polygon] = layer.renderLayers() as GeoArrowPolygonLayer[]
    expect(polygon).toBeInstanceOf(GeoArrowPolygonLayer)
    expect(polygon.props._subLayerProps?.fill.type).toBe(PolygonFillLayer)
  })

  it('keeps the previous batch until the newest triangulation finishes', async () => {
    const oldBatch = pointGroup().batch
    const newBatch = pointGroup().batch
    const layer = new PolygonFillLayer({ data: oldBatch, earcutWorkerUrl: null })
    layer.initializeState(layer.context)
    let finishFirst!: (triangles: Uint32Array) => void
    let finishSecond!: (triangles: Uint32Array) => void
    vi.spyOn(layer, '_updateEarcut')
      .mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve }))
      .mockReturnValueOnce(new Promise((resolve) => { finishSecond = resolve }))
    layer.state.batch = oldBatch
    const stale = layer.updateData()
    layer.props = new PolygonFillLayer({ data: newBatch }).props
    const current = layer.updateData()

    expect(layer.state.batch).toBe(oldBatch)
    const triangles = Uint32Array.of(0, 1, 2)
    finishSecond(triangles)
    await current
    finishFirst(Uint32Array.of(2, 1, 0))
    await stale
    expect(layer.state.batch).toBe(newBatch)
    expect(layer.state.triangles).toBe(triangles)
  })
})
