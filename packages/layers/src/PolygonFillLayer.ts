import { GeoArrowSolidPolygonLayer } from '@geoarrow/deck.gl-geoarrow'
import { DataType } from 'apache-arrow'

import type { UpdateParameters } from '@deck.gl/core'

type Polygon = Parameters<GeoArrowSolidPolygonLayer['_renderPolygonLayer']>[0]
type MultiPolygon = Parameters<
  GeoArrowSolidPolygonLayer['_renderMultiPolygonLayer']
>[0]

function isMultiPolygon(
  geometry: Polygon | MultiPolygon
): geometry is MultiPolygon {
  return DataType.isList(geometry.children[0]?.children[0]?.type)
}

/** Keeps the last rendered fill until the replacement geometry has been triangulated. */
export class PolygonFillLayer extends GeoArrowSolidPolygonLayer {
  static override layerName = 'PolygonFillLayer'

  declare state: GeoArrowSolidPolygonLayer['state'] & {
    polygon?: Polygon | MultiPolygon
    revision?: number
    pool?: ReturnType<GeoArrowSolidPolygonLayer['initEarcutPool']>
    finalized?: boolean
  }

  override initEarcutPool() {
    return (this.state.pool ??= super.initEarcutPool().catch(() => null))
  }

  override updateState({
    props, oldProps, changeFlags
  }: UpdateParameters<this>): void {
    if (changeFlags.dataChanged || props.getPolygon !== oldProps.getPolygon) {
      void this.updateData()
    }
  }

  override async updateData(): Promise<void> {
    const { data, getPolygon } = this.props
    const revision = (this.state.revision ?? 0) + 1
    this.state.revision = revision
    try {
      const triangles = await (getPolygon
        ? isMultiPolygon(getPolygon)
          ? this._earcutMultiPolygonData(getPolygon)
          : this._earcutPolygonData(getPolygon)
        : this._updateEarcut(data))
      if (this.state.finalized || revision !== this.state.revision) return
      this.setState({ batch: data, triangles, polygon: getPolygon })
      this.setNeedsUpdate()
    } catch (error) {
      if (!this.state.finalized && revision === this.state.revision) {
        this.raiseError(error as Error, 'triangulating polygon')
      }
    }
  }

  override renderLayers() {
    if (
      this.state.batch !== this.props.data ||
      this.state.polygon !== this.props.getPolygon
    ) {
      return this.getSubLayers()
    }
    return super.renderLayers()
  }

  override async finalizeState(): Promise<void> {
    this.state.finalized = true
    await this.state.pool
    if (this.state.ownsEarcutWorkerPool) {
      await this.state.earcutWorkerPool?.terminate(true).catch(() => {})
    }
  }
}
