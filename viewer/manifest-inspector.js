/**
 * ManifestInspector — shows what the manifest is asked, and what it answers.
 *
 * Ported from `geoparquet-tiling/viewer/manifest-inspector.js` (frozen reference) to
 * `@ready/co-geoparquet-layers`'s current manifest/query shapes. Deliberately self-contained and
 * side-effect free, same as the original: it observes through an `onPlan`-shaped callback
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
import { geometrySpan, lonlatToXY, requireField } from "../packages/layers/dist/src/index.js";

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
        <b>${m.layers.length}</b> layers ·
        <b>${fmt(m.layers.reduce((a, l) => a + rowCountOf(l).length, 0))}</b> row groups ·
        order <b>${m.header.order ?? "–"}</b>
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
      <div class="mi-step"><span>1 · bbox → grid</span>
        <code>x ${fmt(last.box[0])}‥${fmt(last.box[2])}<br>y ${fmt(last.box[1])}‥${fmt(last.box[3])}</code></div>
      <div class="mi-step"><span>2 · grid → hilbert ranges (${last.ranges.length})</span>
        <code>${
          last.ranges
            .slice(0, 3)
            .map(([a, b]) => `[${short(a)}, ${short(b)})`)
            .join("<br>") || "—"
        }${last.ranges.length > 3 ? `<br>+${last.ranges.length - 3} more` : ""}</code></div>
      <div class="mi-step"><span>3 · budget → level L${last.level}</span>
        <code>fetched (row_count sum): ${fmt(last.plannedRows)} rows<br>
          budget charged against (row_count × covered fraction): ${fmt(last.estimatedRows)} rows
          <span class="mi-d">— planView gates the LOD climb on THIS number, not the fetched
          total, since a row group's Hilbert span can reach well past the query's ranges</span><br>
          ${last.perLevel.map((p) => `L${p.level}: ${fmt(p.n)} rg → ${fmt(p.rows)} rows fetched`).join("<br>")}
        </code></div>`
      : "";

    const recent =
      this.log.length > 1
        ? `<div class="mi-log">${this.log
            .slice(1)
            .map((e) => `<div>▭ L${e.level} · ${e.ranges.length} ranges · ${fmt(e.perLevel.reduce((a, p) => a + p.n, 0))} rg</div>`)
            .join("")}</div>`
        : "";

    this.el.innerHTML =
      head +
      layers +
      q +
      recent +
      `<div class="mi-tot">${fmt(this.totals.plans)} plans · ${fmt(this.totals.ranges)} ranges · ${fmt(this.totals.rowGroups)} row-group hits</div>`;
  }

  reset() {
    this.log = [];
    this.totals = { plans: 0, ranges: 0, rowGroups: 0 };
    this.render();
  }
}

export const INSPECTOR_CSS = `
  .mi-head{color:#7d8797;font-size:11px;margin-bottom:6px}
  .mi-head b{color:#b8c0cd;font-weight:400}
  .mi-layers{margin-bottom:8px}
  .mi-lv{display:flex;align-items:center;gap:6px;font-size:10.5px;margin:2px 0}
  .mi-lv b{font-weight:400;color:#7d8797;width:18px}
  .mi-lv u{text-decoration:none;flex:1;height:4px;background:#232a36;border-radius:2px;overflow:hidden}
  .mi-lv u s{display:block;height:100%;background:#47b3f0;text-decoration:none;min-width:1px}
  .mi-lv em{font-style:normal;color:#8fa0b8;min-width:74px;text-align:right;
            font-variant-numeric:tabular-nums}
  .mi-step{margin:7px 0}
  .mi-step span{display:block;color:#5d6675;font-size:10px;text-transform:uppercase;
                letter-spacing:.05em}
  .mi-step code{display:block;color:#8fa0b8;font-size:10.5px;line-height:1.45;margin-top:2px}
  .mi-log{margin-top:8px;padding-top:6px;border-top:1px solid #232a36;
          color:#5d6675;font-size:10px;line-height:1.5}
  .mi-tot{margin-top:7px;color:#5d6675;font-size:10px}
  .mi-chain{margin-top:10px;border-top:1px solid #1e2530;padding-top:8px}
  .mi-chain-h{font-weight:700;color:#e8eefc;margin-bottom:6px;font-size:11px}
  .mi-chain ol{margin:0;padding-left:18px}
  .mi-chain li{margin:0 0 6px;color:#c6cfdd;line-height:1.45;font-size:11px}
  .mi-chain b{color:#7aa2f7;font-weight:600}
  .mi-chain code{color:#ffd23f;font-size:10.5px;word-break:break-all}
  .mi-d{display:block;color:#5d6675;font-size:10.5px}
  .mi-empty{color:#5d6675;font-size:11px}
`;

/**
 * The chain from a row-group id to actual rows and bytes.
 *
 * The HUD shows "rg 37" but that number on its own is not actionable. Everything needed to
 * turn it into a byte range is already in the manifest -- this spells the derivation out so
 * the index is legible rather than magic. No network call is involved in any step except
 * the last one.
 *
 * Adapted from the original for `@ready/co-geoparquet-layers`'s field-map shape (`requireField` instead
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
  const leaves = at("byte_offset_geom") !== undefined
    ? [{ name: "geometry", offset: at("byte_offset_geom"), length: at("byte_length_geom") }]
    : [
      { name: "x", offset: at("byte_offset_x"), length: at("byte_length_x") },
      { name: "y", offset: at("byte_offset_y"), length: at("byte_length_y") },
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
  if (!c) return '<div class="mi-empty">no such row group</div>';
  // hilbertStart is a BigInt and order-31 indices run past 2^53, so Number() would silently
  // round the very value this panel exists to show exactly.
  const n = (v) => (typeof v === "bigint" ? v.toLocaleString() : Number(v).toLocaleString());
  const rowEnd = c.rowStart + c.rowCount - 1;
  return `
  <div class="mi-chain">
    <div class="mi-chain-h">rg ${c.rg} &rarr; rows</div>
    <ol>
      <li><b>manifest entry</b><br>layers[${level}] index ${c.rg}
          <span class="mi-d">(file-wide row group ${c.globalRg})</span></li>
      <li><b>hilbert span</b><br>${n(c.hilbertStart)} &hellip; ${n(c.hilbertEnd)}
          <span class="mi-d">every row here has an index in this range</span></li>
      <li><b>rows</b><br>${n(c.rowStart)} &hellip; ${n(rowEnd)}
          <span class="mi-d">${n(c.rowCount)} rows, level ${level}</span></li>
      <li><b>bytes</b><br>${c.leaves.map((l) => `${l.name}: ${n(l.offset)} +${n(l.length)}`).join("<br>")}
          <span class="mi-d">${n(c.totalBytes)} B total${
            c.numValues === undefined ? "" : ` · num_values ${n(c.numValues)} per leaf`}</span></li>
      <li><b>the request</b><br>
          <code>Range: bytes=${n(c.span.offset)}-${n(c.span.offset + c.span.length - 1)}</code>
          <span class="mi-d">the only step that touches the network${
            c.numValues === undefined
              ? ""
              : " — and with num_values, the only metadata the reader needs: no Parquet footer"}</span></li>
    </ol>
  </div>`;
}
