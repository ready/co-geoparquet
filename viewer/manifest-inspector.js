/**
 * ManifestInspector — shows what the manifest is asked, and what it answers.
 *
 * Deliberately self-contained and side-effect free: it observes through an
 * `onPlan`-shaped callback
 * (`{ bbox, plan, manifest }` — exactly `COGeoParquetLayer`'s own `onPlan` prop shape,
 * `layers.ts`'s `COGeoParquetPlanInfo`) and owns its own DOM. Delete this file and the one
 * `new ManifestInspector(...)` line plus its `observe` call site, and nothing else changes.
 *
 * Every zoom or pan runs the same three steps, and this makes each visible:
 *   1. viewport bbox        -> quantized integer box
 *   2. box                  -> a bounded set of Hilbert index ranges (a bbox is a rectangle,
 *                              a Hilbert range is a snake, so a box needs several ranges)
 *   3. ranges + budget      -> climb LOD levels while the budget allows; binary-search each
 *                              layer's monotone hilbert_start for the intersecting row groups
 *
 * ## A finding from porting this: step 3's budget accounting changed since the original
 *
 * The original inspector's step 3 showed one number, `plan.rows` (every selected row
 * group's FULL `row_count`, summed) captioned "budget → level LN, R rows" — implying that
 * sum is literally what the budget was checked against. Reading the CURRENT
 * `packages/layers/src/query.ts#planView` shows that stopped being true: it now accumulates
 * TWO different totals per candidate level — `plannedRows` (still the full row_count sum,
 * unchanged) and `estimatedRows` (`row_count * coveredFraction`, i.e. rows actually expected
 * ON SCREEN, since a row group's Hilbert span can extend far outside the query's ranges) —
 * and the budget comparison (`cumEst + est > budget`) gates on `estimatedRows`, not
 * `plannedRows`. Per that file's own docstring: "Charging a row group's FULL row_count
 * against the budget is what broke deep zoom... The number of rows FETCHED is unchanged —
 * only the budget accounting is." So porting step 3 verbatim would silently misdescribe the
 * current algorithm (implying the fetched-rows total is what gates the climb, when it is
 * actually the coverage-weighted estimate). This port shows both, labeled, so the panel
 * describes what `planView` does now rather than what the frozen reference's JS did.
 */
import { geometrySpan, requireField } from "../packages/layers/dist/src/manifest.js";
import { lonlatToXY } from "../packages/layers/dist/src/mercator.js";

const fmt = (n) => n.toLocaleString();
const short = (v) => {
  const s = String(v);
  return s.length > 12 ? s.slice(0, 6) + "…" + s.slice(-4) : s;
};

function rowCountOf(layer) {
  return requireField(layer, "row_count", "number");
}

export class ManifestInspector {
  constructor(el, { maxLog = 6 } = {}) {
    this.el = typeof el === "string" ? document.getElementById(el) : el;
    this.maxLog = maxLog;
    this.log = [];
    this.totals = { plans: 0, ranges: 0, rowGroups: 0 };
  }

  /** Pass as an `onPlan`-shaped observer: `{ bbox, plan, manifest }`, exactly
   *  `COGeoParquetLayer`'s own `onPlan` prop shape (`Bbox` is `[west, south, east, north]`,
   *  not `{west,south,east,north}` — the one real shape difference from the original). */
  observe = ({ bbox, plan, manifest }) => {
    const [west, south, east, north] = bbox;
    const [x0, y1] = lonlatToXY(west, south);
    const [x1, y0] = lonlatToXY(east, north);
    const entry = {
      t: Date.now(),
      box: [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)],
      ranges: plan.ranges || [],
      level: plan.level,
      plannedRows: plan.plannedRows,
      estimatedRows: plan.estimatedRows,
      perLevel: (plan.picked || []).map(({ level, groups }) => {
        const rowCount = rowCountOf(manifest.layers[level]);
        return {
          level,
          n: groups.length,
          total: manifest.layers[level] ? rowCountOf(manifest.layers[level]).length : 0,
          rows: groups.reduce((a, i) => a + rowCount[i], 0),
        };
      }),
    };
    this.totals.plans++;
    this.totals.ranges += entry.ranges.length;
    this.totals.rowGroups += entry.perLevel.reduce((a, p) => a + p.n, 0);
    this.log.unshift(entry);
    if (this.log.length > this.maxLog) this.log.length = this.maxLog;
    this.manifest = manifest;
    this.render();
  };

  render() {
    if (!this.el) return;
    const m = this.manifest;
    const head = m
      ? `
      <div class="mi-head">
        <b>${m.layers.length}</b> levels, <b>${fmt(m.layers.reduce((a, l) => a + rowCountOf(l).length, 0))}</b>
        row groups, Hilbert order <b>${m.header.order ?? "–"}</b>. Bars show the row groups
        this view selected at each level.
      </div>`
      : "";

    const layers = m
      ? `<div class="mi-layers">${m.layers
          .map((l, i) => {
            const hit = this.log[0]?.perLevel.find((p) => p.level === i);
            const total = rowCountOf(l).length;
            const pct = hit ? (100 * hit.n) / total : 0;
            return `<div class="mi-lv"><b>L${i}</b>
        <u><s style="width:${pct.toFixed(2)}%"></s></u>
        <em>${hit ? `${fmt(hit.n)}/${fmt(total)}` : `0/${fmt(total)}`}</em>
      </div>`;
          })
          .join("")}</div>`
      : "";

    const last = this.log[0];
    const q = last
      ? `
      <div class="mi-step"><span>1. Viewport to grid cells</span>
        <code>x ${fmt(last.box[0])}‥${fmt(last.box[2])}<br>y ${fmt(last.box[1])}‥${fmt(last.box[3])}</code></div>
      <div class="mi-step"><span>2. Cells to ${last.ranges.length} Hilbert ranges</span>
        <code>${
          last.ranges
            .slice(0, 3)
            .map(([a, b]) => `[${short(a)}, ${short(b)})`)
            .join("<br>") || "none"
        }${last.ranges.length > 3 ? `<br>+${last.ranges.length - 3} more` : ""}</code></div>
      <div class="mi-step"><span>3. Budget reaches level ${last.level}</span>
        <code>${fmt(last.estimatedRows)} rows expected on screen, ${fmt(last.plannedRows)} fetched
          <span class="mi-d">The budget counts rows expected on screen. Fetched rows are higher
          because a row group can extend past the viewport.</span></code></div>`
      : "";

    const recent =
      this.log.length > 1
        ? `<div class="mi-log">${this.log
            .slice(1)
            .map((e) => `<div>Level ${e.level}, ${e.ranges.length} ranges, ${fmt(e.perLevel.reduce((a, p) => a + p.n, 0))} row groups</div>`)
            .join("")}</div>`
        : "";

    this.el.innerHTML =
      head +
      layers +
      q +
      recent +
      `<div class="mi-tot">This session: ${fmt(this.totals.plans)} plans, ${fmt(this.totals.ranges)} ranges, ${fmt(this.totals.rowGroups)} row groups selected</div>`;
  }

  reset() {
    this.log = [];
    this.totals = { plans: 0, ranges: 0, rowGroups: 0 };
    this.render();
  }
}


/**
 * The chain from a row-group id to actual rows and bytes.
 *
 * The HUD shows "rg 37" but that number on its own is not actionable. Everything needed to
 * turn it into a byte range is already in the manifest -- this spells the derivation out so
 * the index is legible rather than magic. No network call is involved in any step except
 * the last one.
 *
 * Adapted from the original for `@ready.net/co-geoparquet-layers`'s field-map shape (`requireField` instead
 * of a plain `layer.byteOffsetX` array) and its explicit int64/number split
 * (`hilbertStart` stays `bigint`; byte offsets/row_start/row_count are already narrowed to
 * `number` by `manifest.ts`, so no `Number(...)` call is needed for those here, unlike the
 * original which narrowed everything itself).
 *
 * The byte range comes from `geometrySpan`, not from named fields, because there are two
 * layouts and only one range: manifest layout 0.2 records the geometry column group as
 * `byte_offset_geom`/`byte_length_geom` (and adds `num_values`, the leaf chunks' Parquet
 * value count), while 0.1 GeoArrow recorded the `x` and `y` leaves separately -- adjacently,
 * so the request was always the union. `leaves` below reports whichever the manifest
 * declares, so this panel keeps showing a legacy artifact's two-leaf derivation while
 * showing a 0.2 one what it actually carries.
 */
export function rowGroupChain(manifest, level, rg) {
  const L = manifest.layers[level];
  const rowCount = L ? rowCountOf(L) : null;
  if (!L || rg < 0 || rg >= rowCount.length) return null;
  let globalRg = rg;
  for (let i = 0; i < level; i++) globalRg += rowCountOf(manifest.layers[i]).length;
  const rowStart = requireField(L, "row_start", "number");
  const [spanStart, spanEnd] = geometrySpan(L, rg);
  const at = (wire) => L.fields.get(wire)?.values[rg];
  // Named fields, only where declared -- the point of the field map is that the set is the
  // producer's choice, so a reader reports what is there rather than what it expected.
  const leaves = [
    { name: "geometry", offset: at("byte_offset_geom"), length: at("byte_length_geom") },
  ];
  return {
    level,
    rg,
    globalRg,
    hilbertStart: L.hilbertStart[rg],
    hilbertEnd: L.hilbertStart[rg + 1],
    rowStart: rowStart[rg],
    rowCount: rowCount[rg],
    leaves,
    numValues: at("num_values"),
    span: { offset: spanStart, length: spanEnd - spanStart },
    totalBytes: spanEnd - spanStart,
  };
}

export function rowGroupChainHTML(manifest, level, rg) {
  const c = rowGroupChain(manifest, level, rg);
  if (!c) return '<div class="mi-empty">No row group with that number at this level.</div>';
  // hilbertStart is a BigInt and order-31 indices run past 2^53, so Number() would silently
  // round the very value this panel exists to show exactly.
  const n = (v) => (typeof v === "bigint" ? v.toLocaleString() : Number(v).toLocaleString());
  const rowEnd = c.rowStart + c.rowCount - 1;
  return `
  <div class="mi-chain">
    <div class="mi-chain-h">Row group ${c.rg}</div>
    <ol>
      <li><b>Manifest entry</b><br>layers[${level}] index ${c.rg}
          <span class="mi-d">Row group ${c.globalRg} in the file</span></li>
      <li><b>Hilbert span</b><br>${n(c.hilbertStart)} &hellip; ${n(c.hilbertEnd)}
          <span class="mi-d">Every row here has an index in this range</span></li>
      <li><b>Rows</b><br>${n(c.rowStart)} &hellip; ${n(rowEnd)}
          <span class="mi-d">${n(c.rowCount)} rows at level ${level}</span></li>
      <li><b>Bytes</b><br>${c.leaves.map((l) => `${l.name}: ${n(l.offset)} +${n(l.length)}`).join("<br>")}
          <span class="mi-d">${n(c.totalBytes)} B total${
            c.numValues === undefined ? "" : `, num_values ${n(c.numValues)} per leaf`}</span></li>
      <li><b>Request</b><br>
          <code>Range: bytes=${n(c.span.offset)}-${n(c.span.offset + c.span.length - 1)}</code>
          <span class="mi-d">The only step that uses the network${
            c.numValues === undefined
              ? ""
              : ". With num_values in the manifest, no Parquet footer is needed"}</span></li>
    </ol>
  </div>`;
}
