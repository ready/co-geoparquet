/**
 * Every geometry this package draws, with deck.gl's own layers fed flat binary attributes:
 * points with a point layer (`ScatterplotLayer` by default), lines with `PathLayer`, polygons
 * with `SolidPolygonLayer` plus a `PathLayer` outline.
 *
 * Each class takes one row group's `RecordBatch` as `data` and the prop names of the deck.gl
 * layer it wraps (`getFillColor`/`getRadius`, `getColor`/`getWidth`,
 * `getFillColor`/`getLineColor`/`getLineWidth`, `filled`/`stroked`, `lineWidth*`). Accessors:
 *
 * - a function is called with ONE argument, `{ index: row, data: { data: batch }, target }`;
 * - an Arrow column -- an `arrow.Data` with one value per row (`FixedSizeList<Uint8>` for a
 *   colour, a float for a size), or an `arrow.Vector` -- is read by row;
 * - anything else is a constant.
 *
 * Where a row draws as several objects (MultiPoint, MultiLineString, MultiPolygon, or a
 * polygon's holes drawn as outlines) each object is mapped back to its row, for accessors
 * and for picking, which reports the row index and `object` = `batch.get(row)`.
 *
 * Polygons are triangulated with earcut on the main thread (no worker, nothing fetched from
 * a CDN), spread across frames by the admission budget below; a polygon layer that is not
 * `filled` never triangulates. `extruded`/`wireframe`/`getElevation` go to the
 * SolidPolygonLayer (an extruded layer draws no PathLayer outline, as in deck.gl's
 * PolygonLayer, so `getLineColor` colours the wireframe there).
 *
 * The flattening and earcut are in `native-geometry.ts`, which has no deck.gl import.
 */
import { CompositeLayer } from "@deck.gl/core";
import type { Layer, PickingInfo, UpdateParameters } from "@deck.gl/core";
import { PathLayer, ScatterplotLayer, SolidPolygonLayer } from "@deck.gl/layers";
import type { RecordBatch } from "apache-arrow";
import { arrowColumnReader, flatten, trianglesFor, vertexCount, wrapArrowColumn } from "./native-geometry.js";
import type { FlatGeometry } from "./native-geometry.js";

type AnyProps = Record<string, unknown>;

// ---------------------------------------------------------------- per-frame admission

/**
 * Zooming OUT re-selects row groups the source already caches, so dozens to hundreds of them
 * land in one frame, and deck.gl would flatten, triangulate and upload all of them inside
 * that single frame (measured on a 3M-building artifact: 0.4-1.1 s frames). Fills are
 * admitted up to {@link nativeAdmission}`.vertexBudget` vertices per animation frame (earcut
 * counted at 3x) and the rest wait for later frames.
 *
 * Outlines and lines are admitted at once (cost 0 / their vertex count): for a big outline
 * view each frame is dominated by drawing what is already on screen, and spreading its
 * uploads over more frames measured slower overall, with more long tasks.
 *
 * Set `vertexBudget` to 0 to admit everything immediately.
 */
export const nativeAdmission = { vertexBudget: 250_000 };

let usedThisFrame = 0;
let resetPending = false;
const admitQueue: { cost: number; run: () => void }[] = [];

function nextFrame(fn: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(fn);
  else setTimeout(fn, 16);
}

function scheduleReset(): void {
  if (resetPending) return;
  resetPending = true;
  nextFrame(() => {
    resetPending = false;
    usedThisFrame = 0;
    const budget = nativeAdmission.vertexBudget;
    while (admitQueue.length > 0 && (usedThisFrame === 0 || usedThisFrame + admitQueue[0]!.cost <= budget)) {
      const job = admitQueue.shift()!;
      usedThisFrame += job.cost;
      job.run();
    }
    if (admitQueue.length > 0 || usedThisFrame > 0) scheduleReset();
  });
}

/** `true`: do the work now. `false`: `run` is called on a later frame. */
function admit(cost: number, run: () => void): boolean {
  const budget = nativeAdmission.vertexBudget;
  if (budget <= 0 || cost === 0) return true;
  if (admitQueue.length === 0 && (usedThisFrame === 0 || usedThisFrame + cost <= budget)) {
    usedThisFrame += cost;
    scheduleReset();
    return true;
  }
  admitQueue.push({ cost, run });
  scheduleReset();
  return false;
}

// ---------------------------------------------------------------- accessors

/** The function-accessor contract: `fn({ index: row, data: { data: batch }, target })`. */
function wrapAccessor(fn: (info: unknown) => unknown, batch: RecordBatch, toRow: Uint32Array | undefined) {
  const info = { index: 0, data: { data: batch }, target: null as unknown };
  return (_object: unknown, objectInfo: { index: number; target: unknown }) => {
    info.index = toRow === undefined ? objectInfo.index : toRow[objectInfo.index]!;
    info.target = objectInfo.target;
    return fn(info);
  };
}

/** Own props split into per-object accessors (`get*`) and everything else. */
function splitProps(props: AnyProps, exclude: readonly string[]): [AnyProps, AnyProps] {
  const accessors: AnyProps = {};
  const rest: AnyProps = {};
  for (const [key, value] of Object.entries(props)) {
    if (key === "id" || key === "data" || exclude.includes(key)) continue;
    // `getPolygonOffset` is a layer-level callback, not a per-object accessor.
    if (key.startsWith("get") && key !== "getPolygonOffset") accessors[key] = value;
    else rest[key] = value;
  }
  return [accessors, rest];
}

function applyAccessors(target: AnyProps, accessors: AnyProps, batch: RecordBatch, toRow: Uint32Array | undefined): void {
  for (const [key, value] of Object.entries(accessors)) {
    if (typeof value === "function") { target[key] = wrapAccessor(value as (info: unknown) => unknown, batch, toRow); continue; }
    const read = arrowColumnReader(value);
    target[key] = read === null ? value : wrapArrowColumn(read, toRow);
  }
}

function pickRow(info: PickingInfo, flat: FlatGeometry, toRow: Uint32Array | undefined): PickingInfo {
  if (info.index < 0) return info;
  const row = toRow === undefined ? info.index : toRow[info.index]!;
  return { ...info, index: row, object: flat.batch.get(row) };
}

// ---------------------------------------------------------------- layers

type GatedState = { ready: boolean; batch: RecordBatch | null; flat: FlatGeometry | null; triangles: Uint32Array | null };

/** Renders nothing until its batch has been admitted (see {@link admit}). */
abstract class NativeGatedLayer extends CompositeLayer<AnyProps> {
  // deck.gl warns about any layer class without a name, the abstract base included.
  static override layerName = "NativeGatedLayer";
  declare state: GatedState;

  override initializeState(): void {
    this.state = { ready: false, batch: null, flat: null, triangles: null };
  }

  /** Admission cost per vertex; 0 admits immediately. */
  protected costPerVertex(): number {
    return 1;
  }

  protected prepare(batch: RecordBatch): void {
    this.setState({ flat: flatten(batch), ready: true });
  }

  protected needsPrepare(params: UpdateParameters<this>): boolean {
    return Boolean(params.changeFlags.dataChanged) || this.state.batch !== params.props.data;
  }

  override updateState(params: UpdateParameters<this>): void {
    if (!this.needsPrepare(params)) return;
    const batch = params.props.data as RecordBatch;
    this.state.batch = batch;
    const run = (): void => {
      if (this.internalState === null || this.state.batch !== batch) return; // finalized or superseded
      this.prepare(batch);
    };
    if (admit(vertexCount(batch) * this.costPerVertex(), run)) this.prepare(batch);
    else this.setState({ ready: false });
  }
}

/** LineString / MultiLineString as deck.gl's PathLayer (its props, less `getPath`). */
export class NativePathLayer extends NativeGatedLayer {
  static override layerName = "NativePathLayer";

  override getPickingInfo({ info }: { info: PickingInfo }): PickingInfo {
    const flat = this.state.flat;
    return flat === null ? info : pickRow(info, flat, flat.toRow);
  }

  override renderLayers(): Layer | null {
    const flat = this.state.flat;
    if (!this.state.ready || flat === null) return null;
    const bin = (flat.bin["paths"] ??= {
      data: flat.batch, length: flat.length, startIndices: flat.startIndices,
      attributes: { getPath: { value: flat.positions, size: 2 } },
    });
    const [accessors, rest] = splitProps(this.props as AnyProps, ["getPath"]);
    const props: AnyProps = { _pathType: "open", ...rest, id: "paths", data: bin };
    applyAccessors(props, accessors, flat.batch, flat.toRow);
    return new PathLayer(this.getSubLayerProps(props));
  }
}

/**
 * Polygon / MultiPolygon, filled and/or stroked (deck.gl PolygonLayer's props). Fill:
 * SolidPolygonLayer with precomputed earcut `indices` and `_normalize: false`. Stroke:
 * PathLayer over every ring, holes included.
 */
export class NativePolygonLayer extends NativeGatedLayer {
  static override layerName = "NativePolygonLayer";
  // deck.gl's PolygonLayer draws both by default.
  static override defaultProps = { filled: true, stroked: true } as never;

  protected override costPerVertex(): number {
    // earcut on the main thread costs about twice the upload again; an outline only uploads.
    return this.props["filled"] ? 3 : 0;
  }

  protected override needsPrepare(params: UpdateParameters<this>): boolean {
    return super.needsPrepare(params) || (Boolean(params.props["filled"]) && !params.oldProps["filled"]);
  }

  protected override prepare(batch: RecordBatch): void {
    const flat = flatten(batch);
    this.setState({ flat, ready: true, triangles: this.props["filled"] ? trianglesFor(flat) : null });
  }

  override getPickingInfo({ info, sourceLayer }: { info: PickingInfo; sourceLayer?: Layer | null }): PickingInfo {
    const flat = this.state.flat;
    if (flat === null || flat.poly === undefined) return info;
    const stroke = sourceLayer?.id.endsWith("-stroke") ?? false;
    return pickRow(info, flat, stroke ? flat.poly.ringToRow : flat.poly.polyToRow);
  }

  override renderLayers(): Layer[] | null {
    const flat = this.state.flat;
    if (!this.state.ready || flat === null || flat.poly === undefined) return null;
    const p = flat.poly;
    const [accessors, rest] = splitProps(this.props as AnyProps, ["getPolygon"]);
    const {
      filled: _filled, stroked: _stroked, lineWidthUnits, lineWidthScale, lineWidthMinPixels, lineWidthMaxPixels,
      lineJointRounded, lineMiterLimit, ...base
    } = rest;
    // `rest` holds only the props passed in (own entries); deck.gl keeps defaults on the
    // prototype, so these two are read from `this.props` or the class defaults are lost.
    const filled = Boolean(this.props["filled"]);
    const stroked = Boolean(this.props["stroked"]);
    const layers: Layer[] = [];
    if (filled && this.state.triangles !== null) {
      const bin = (flat.bin["fill"] ??= {
        data: flat.batch, length: p.nPoly, startIndices: p.polyStarts,
        attributes: {
          getPolygon: { value: flat.positions, size: 2 },
          indices: { value: this.state.triangles, size: 1 },
        },
      });
      const props: AnyProps = { _normalize: false, _windingOrder: "CCW", ...base, id: "fill", data: bin };
      const { getLineColor, getLineWidth: _lineWidth, ...fillAccessors } = accessors;
      // SolidPolygonLayer draws an extruded wireframe's edges in getLineColor; anywhere
      // else the colour belongs to the PathLayer outline below.
      if (base["extruded"] && base["wireframe"] && getLineColor !== undefined) fillAccessors["getLineColor"] = getLineColor;
      applyAccessors(props, fillAccessors, flat.batch, p.polyToRow);
      layers.push(new SolidPolygonLayer(this.getSubLayerProps(props)));
    }
    if (stroked && !base["extruded"]) {
      const bin = (flat.bin["stroke"] ??= {
        data: flat.batch, length: p.ringOffsets.length - 1, startIndices: p.ringOffsets,
        attributes: { getPath: { value: flat.positions, size: 2 } },
      });
      // Rings are already closed (last vertex == first), so they are drawn as open paths:
      // with a binary buffer deck.gl ignores `_pathType: "loop"` anyway.
      const props: AnyProps = {
        ...base, id: "stroke", data: bin, _pathType: "open",
        widthUnits: lineWidthUnits ?? "meters", widthScale: lineWidthScale ?? 1,
        widthMinPixels: lineWidthMinPixels ?? 0, widthMaxPixels: lineWidthMaxPixels ?? Number.MAX_SAFE_INTEGER,
        jointRounded: lineJointRounded ?? false, miterLimit: lineMiterLimit ?? 4,
      };
      const strokeAccessors: AnyProps = {};
      if (accessors["getLineColor"] !== undefined) strokeAccessors["getColor"] = accessors["getLineColor"];
      if (accessors["getLineWidth"] !== undefined) strokeAccessors["getWidth"] = accessors["getLineWidth"];
      applyAccessors(props, strokeAccessors, flat.batch, p.ringToRow);
      layers.push(new PathLayer(this.getSubLayerProps(props)));
    }
    return layers;
  }
}

/** Fill-only (deck.gl SolidPolygonLayer's shape). */
export class NativeSolidPolygonLayer extends NativePolygonLayer {
  static override layerName = "NativeSolidPolygonLayer";
  static override defaultProps = { filled: true, stroked: false } as never;
}

/** A deck.gl layer class that draws points from `getPosition`. */
export type PointLayerClass = new (props: AnyProps) => Layer;

/**
 * Point / MultiPoint with any deck.gl point layer: `ScatterplotLayer` unless `layer` names
 * another (`ColumnLayer`, `PointCloudLayer`, `HeatmapLayer`, ...), so this package needs
 * no import of the modules those live in. Props are the inner layer's, less `getPosition`.
 * Positions go in as xyz (z = 0), the attribute size every deck.gl point layer accepts.
 */
export class NativePointLayer extends NativeGatedLayer {
  static override layerName = "NativePointLayer";
  static override defaultProps = { layer: { type: "function", value: ScatterplotLayer, compare: true } } as never;

  protected override costPerVertex(): number {
    return 0; // nothing to compute beyond the copy below
  }

  override getPickingInfo({ info }: { info: PickingInfo }): PickingInfo {
    const flat = this.state.flat;
    return flat === null ? info : pickRow(info, flat, flat.toRow);
  }

  override renderLayers(): Layer | null {
    const flat = this.state.flat;
    if (!this.state.ready || flat === null) return null;
    const bin = (flat.bin["points"] ??= {
      data: flat.batch, length: flat.length,
      attributes: { getPosition: { value: xyz(flat.positions), size: 3 } },
    });
    const [accessors, rest] = splitProps(this.props as AnyProps, ["getPosition"]);
    const { layer: _layer, ...base } = rest;
    const Inner = this.props["layer"] as PointLayerClass;
    const props: AnyProps = { ...base, id: "points", data: bin };
    applyAccessors(props, accessors, flat.batch, flat.toRow);
    return new Inner(this.getSubLayerProps(props));
  }
}

/** Interleaved xy -> xyz with z = 0. */
function xyz(xy: Float64Array): Float64Array {
  const n = xy.length / 2;
  const out = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[3 * i] = xy[2 * i]!;
    out[3 * i + 1] = xy[2 * i + 1]!;
  }
  return out;
}
