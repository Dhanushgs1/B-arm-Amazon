// Consolidated Stock Sheet (user, 2026-10-12) — rebuilds the client's daily "Consolidate sheet" from
// the godown's "Combined godown stock sheet as on DD.MM.YYYY.xlsx", the file Kavinilavan mails daily.
// Checked against the 26-08-2026 pair of files: current stock and all 10 day columns matched the
// client's sheet for 242 of 243 products.
//
// Godown workbook, tab "FC Stock sheet " (one row per listing; several rows per master product):
//   col D (index 3)            master product name — the Consolidate sheet's product key
//   "Inbound shipped", "unfulfillable", "Final Stock in Warehouse", "QC Godown stock sheet",
//   "Packing godown stock sheet"   → current stock = their sum, summed over the product's rows
//   "Stock as on DD.MM.YYYY" blocks of 4 columns: Opening | Stock IN | Stock Out | Closing
//                                → shipped that day = Stock Out
// Tab "Discontinued products": product names (column A) — never listed as "no sales".
//
// Consolidate sheet columns (client formulas):
//   DAY 10 … DAY 1        Stock Out of the 10 latest dated blocks
//   Average/day          sum ÷ 10
//   Need 180/90/45 days  average × days
//   Qty to restock       need180 − (current + in-transit + order placed)
//   Final qty to restock MAX(qty to restock, purchase-sheet qty)       (never below 0 here)
//   Runs out in (days)   current ÷ average
// Lists: running out = selling and under 30 days of stock; sales dropped = DAY3 > DAY2 > DAY1;
// no sales = 0 shipped all 10 days with stock on hand (discontinued products left out).
// In-transit, order placed and purchase-sheet qty come from the separate "Total Orders and Minimum
// Stock" workbook (client VLOOKUPs: column S = order placed, T = in transit, W = purchase qty).

import { nameIndex } from "./productNameMatch.ts";

export const CONSOLIDATED_DAYS = 10;
export const RUNNING_OUT_DAYS = 30;

/** Products left off the No sales list only (user, 2026-10-15); they stay on All products and every
 *  other list. Matched by productKey. */
export const EXCLUDED_PRODUCTS = [
  "Mesh nebulizer MY123",
  "Silicone Tip",
  "Neck traction pillow (Blue)",
  "Neck traction pillow (green)",
  "Lancing device",
  "Bulb Syringe IUI applicator -8cm(Pack of 2)",
  "Bulb Syringe IUI applicator -8cm(Pack of 5)",
];

/** Combo stock to buy shows 0 for every product (user, 2026-10-15): the Components snapshot's stock
 *  is stale, so its needs are not shown. componentNeeds() is kept for when that is fixed. */
export const SHOW_COMBO_QTY = false;

export interface GodownProduct {
  product: string;
  currentStock: number;
  inboundShipped: number;
  unfulfillable: number;
  warehouse: number;
  qcGodown: number;
  packingGodown: number;
  /** FC Stock sheet "FBA" column (user, 2026-12-03): Amazon FBA stock, part of current stock. */
  fba?: number;
  /** Running-out stock parts (user, 2026-12-03): QC tab "Final Stock in Warehouse" and Packing tab
   *  "Opening Stock" of its latest day. undefined = the upload had none (older uploads). */
  qcFinal?: number;
  packingOpening?: number;
  skuRows: number;
  discontinued: boolean;
}

export interface GodownDay {
  date: string; // YYYY-MM-DD
  product: string;
  opening: number;
  stockIn: number;
  stockOut: number;
  closing: number;
}

export interface GodownParse {
  snapshotDate: string;
  products: GodownProduct[];
  daily: GodownDay[];
  warnings: string[];
}

/** In transit / order placed / Suggested RFQ for a product, from the week's Monday snapshot. */
export interface RestockInput {
  product: string;
  orderPlaced: number | null;
  stockIntransit: number | null;
  purchaseQty: number | null;
}

export interface ConsolidatedRow {
  product: string;
  days: (number | null)[]; // oldest → newest (DAY 10 … DAY 1); null = no data for that date
  avgPerDay: number;
  need180: number;
  need90: number;
  need45: number;
  currentStock: number;
  fcStock?: number | null; // "FC": the FC Stock sheet's Opening Stock of the latest godown day (null = no data); part of runOutStock, not of currentStock
  fbaStock?: number;       // the FC Stock sheet's FBA column, already inside currentStock
  qcFinalStock?: number;   // QC tab Final Stock in Warehouse (part of runOutStock)
  packingOpeningStock?: number; // Packing tab latest Opening Stock (part of runOutStock)
  runOutStock?: number;    // Products running out sheet (user, 2026-12-03): QC final + FC opening + Packing opening
  runOutDays?: number | null; // runOutStock ÷ average per day; null = not selling
  stockIntransit: number | null;
  orderPlaced: number | null;
  qtyToRestock: number;
  purchaseQty: number | null;
  finalQtyToRestock: number;
  comboQty: number | null; // "Stock to be purchased for Combo products": this product as a component
  peakQty: number | null;   // highest single-day Stock Out across every godown day passed in (null = never shipped)
  peakDate: string | null;  // the day of that peak (the latest one on a tie)

  daysOfStock: number | null; // null = not selling
  discontinued: boolean;
  godownName?: string;        // set when `product` shows the Current stock sheet's spelling: the name godown history uses
}

type Cell = unknown;
const num = (v: Cell): number => {
  if (v === null || v === undefined || v === "") return 0;
  const n = typeof v === "number" ? v : Number(String(v).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
};
export const productKey = (s: Cell) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const label = (s: Cell) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** Current stock from the godown workbook's "Not restocked Products" tab (user, 2026-10-17: the client
 *  counts it — "Nail cleaning device" moved there in the 14.10.2026 file with 2 units). Master name in
 *  the column headed "MASTER NAME" (C); stock = Inbound + unfulfillable + Final Stock in Warehouse +
 *  QC godown + Packing godown, as on the FC Stock sheet (#N/A counts as 0), summed per master product.
 *  Its dated blocks end in 2025, so daily Stock Out keeps coming from the FC Stock sheet only. */
export function parseNotRestockedStock(rows: Cell[][]): { products: GodownProduct[]; warnings: string[] } {
  const head = rows[0] ?? [], sub = rows[1] ?? [];
  const masterCol = sub.findIndex((h) => label(h) === "master name");
  const find = (re: RegExp) => head.findIndex((h) => re.test(label(h)));
  const cols = {
    inbound: find(/^inbound( shipped)?$/), unfulfillable: find(/^unfulfillable$/), warehouse: find(/^final stock in warehouse$/),
    qc: find(/^qc godown stock sheet$/), packing: find(/^packing godown stock sheet$/),
  };
  const missing = [...(masterCol < 0 ? ["MASTER NAME"] : []), ...Object.entries(cols).filter(([k, i]) => i < 0 && k !== "inbound" && k !== "unfulfillable").map(([k]) => k)];
  if (missing.length) return { products: [], warnings: [`"Not restocked Products" tab skipped: column ${missing.join(", ")} not found.`] };
  const by = new Map<string, GodownProduct>();
  for (const r of rows.slice(2)) {
    const name = String(r[masterCol] ?? "").replace(/\s+/g, " ").trim();
    const key = productKey(name);
    if (!key || key === "0") continue;
    const p = by.get(key) ?? { product: name, currentStock: 0, inboundShipped: 0, unfulfillable: 0, warehouse: 0, qcGodown: 0, packingGodown: 0, skuRows: 0, discontinued: false };
    p.inboundShipped += num(r[cols.inbound]); p.unfulfillable += num(r[cols.unfulfillable]); p.warehouse += num(r[cols.warehouse]);
    p.qcGodown += num(r[cols.qc]); p.packingGodown += num(r[cols.packing]);
    p.currentStock = p.warehouse + p.qcGodown + p.packingGodown;
    p.skuRows++;
    by.set(key, p);
  }
  return { products: [...by.values()], warnings: [] };
}

/** "Stock as on 26.08.2026" → "2026-08-26". */
export function blockDate(header: Cell): string | null {
  const m = String(header ?? "").match(/stock as on\s*(\d{1,2})[./-](\d{1,2})[./-](\d{4})/i);
  if (!m) return null;
  return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/** Where a date block's columns sit, read from the sub-header row under it. The godown sheet has two
 *  layouts (user's file of 11.10.2026): blocks from 19.07.2026 on are Opening Stock | Stock IN |
 *  Stock Out | Closing Stock; older ones are Stock IN | Stock Out | Total Stock Count. Reading the old
 *  ones with the 4-column offsets took Total Stock Count as Stock Out. No labels at all (older test
 *  files) = the 4-column layout. */
interface Block { date: string; col: number; openingAt: number | null; inAt: number; outAt: number; closingAt: number; incomplete?: string }
function blockLayout(sub: Cell[], col: number, head: Cell[]): Omit<Block, "date" | "col"> {
  let end = col + 1;
  while (end < Math.max(head.length, sub.length) && end < col + 6 && !blockDate(head[end])) end++;
  const at = (re: RegExp) => { for (let c = col; c < end; c++) if (re.test(label(sub[c]))) return c - col; return null; };
  const inAt = at(/^stock in$/), outAt = at(/^stock out$/), closingAt = at(/^(closing stock|total stock count)$/), openingAt = at(/^opening stock$/);
  if (inAt === null || outAt === null || closingAt === null) {
    // Labelled but missing Stock Out or the stock count (the oldest block of 20.11.2024 is cut off at
    // the sheet's last column): skipped, never read with guessed offsets.
    if ([inAt, outAt, closingAt, openingAt].some((v) => v !== null)) {
      return { openingAt: 0, inAt: 1, outAt: 2, closingAt: 3, incomplete: sub.slice(col, end).map((x) => String(x ?? "")).filter(Boolean).join(" | ") };
    }
    return { openingAt: 0, inAt: 1, outAt: 2, closingAt: 3 };
  }
  return { openingAt, inAt, outAt, closingAt };
}

/** Parse the godown workbook's "FC Stock sheet" rows (header row first) and the discontinued list.
 *  dailyDays: how many of the latest dated blocks to keep (the sheet carries ~2 years of them). */
/** Packing tab → "FINAL STOCK TODAY" per product key (the column the FC Stock sheet's packing VLOOKUP reads,
 *  C:G index 5). Used only when that VLOOKUP came back #N/A (a name typed with a double space in the Packing
 *  tab, e.g. "Human  Anatomy Cube", makes the exact-match lookup fail). Names are matched through productKey,
 *  which folds repeated spaces and case; column A (name) and C (the lookup key) are both indexed. */
export function packingFinalByProduct(packingRows: Cell[][]): Map<string, number> {
  const out = new Map<string, number>();
  const head = packingRows[0] ?? [], sub = packingRows[1] ?? [];
  let col = -1;
  for (let c = 0; c < Math.min(12, Math.max(head.length, sub.length)); c++) {
    if (label(head[c]) === "final stock today" || label(sub[c]) === "final stock today") { col = c; break; }
  }
  if (col < 0) return out;
  for (const r of packingRows.slice(2)) {
    const v = r[col];
    if (v === null || v === undefined || v === "" || !Number.isFinite(Number(v))) continue;
    for (const nameCol of [0, 2]) {
      const k = productKey(r[nameCol]);
      if (k && k !== "0" && !out.has(k)) out.set(k, num(v));
    }
  }
  return out;
}

export function parseGodownSheet(rows: Cell[][], discontinuedRows: Cell[][] = [], dailyDays = 31, fbaRows: Cell[][] = [], packingRows: Cell[][] = []): GodownParse {
  const warnings: string[] = [];
  const head = rows[0] ?? [];
  // Master product name: column D in the old layout ("Products" in A1), column B in the client's
  // template from 05.10.2026 ("Master Data" in B1, listing name in A, master SKU in C).
  const masterCol = /^products?$/i.test(String(head[0] ?? "").trim()) ? 3
    : /^master data$/i.test(String(head[1] ?? "").trim()) ? 1 : -1;
  if (masterCol < 0) {
    throw new Error('This does not look like the godown "FC Stock sheet" — expected "Products" in A1 or "Master Data" in B1.');
  }
  const find = (re: RegExp) => head.findIndex((h) => re.test(label(h)));
  // "FBA" is also a marker text in a data column; the quantity column is the one whose sub-header says QTY (else the last one)
  const fbaCols = head.map((h, i) => (label(h) === "fba" ? i : -1)).filter((i) => i >= 0);
  const fbaCol = fbaCols.find((i) => label((rows[1] ?? [])[i]) === "qty") ?? fbaCols[fbaCols.length - 1] ?? -1;
  const cols = {
    inboundShipped: find(/^inbound shipped$/),
    unfulfillable: find(/^unfulfillable$/),
    warehouse: find(/^final stock in warehouse$/),
    qc: find(/^qc godown stock sheet$/),
    packing: find(/^packing godown stock sheet$/),
  };
  for (const [k, i] of Object.entries(cols)) if (i < 0 && k !== "inboundShipped" && k !== "unfulfillable") throw new Error(`Column "${k}" not found in the FC Stock sheet header.`);
  const blocks: Block[] = [];
  head.forEach((h, c) => { const d = blockDate(h); if (d) blocks.push({ date: d, col: c, ...blockLayout(rows[1] ?? [], c, head) }); });
  if (!blocks.length) throw new Error('No "Stock as on DD.MM.YYYY" columns found in the FC Stock sheet.');
  blocks.sort((a, b) => (a.date < b.date ? 1 : -1));
  const complete = blocks.filter((b) => !b.incomplete);
  const kept = complete.slice(0, dailyDays);
  // warn about a cut-off block only when it falls inside what is being read (all of history = the import)
  const oldestRead = kept.length === complete.length ? "" : kept[kept.length - 1]?.date ?? "";
  for (const b of blocks.filter((x) => x.incomplete && x.date >= oldestRead)) {
    warnings.push(`Skipped "Stock as on ${b.date.split("-").reverse().join(".")}": only ${b.incomplete} columns (no Stock Out / stock count).`);
  }
  const snapshotDate = kept[0].date;

  // FBA sales (user, 2026-12-02): the godown workbook's "FBA" tab has its own "Stock as on DD.MM.YYYY" blocks
  // (Stock Out = units Amazon FBA shipped that day, per master product). They are added to the same day's
  // Stock Out, only for days the FC Stock sheet also has (the FBA tab can be a day ahead).
  const fba = parseFbaDaily(fbaRows, kept.map((b) => b.date), warnings);
  const discontinued = new Set(discontinuedRows.slice(1).map((r) => productKey(r[0])).filter(Boolean));
  const byProduct = new Map<string, GodownProduct>();
  const daily = new Map<string, GodownDay>();
  const packingFinal = packingFinalByProduct(packingRows);
  const packingFallback = new Map<string, string>();
  const packingSeen = new Set<string>(); // products with at least one SKU row whose packing lookup worked
  for (const r of rows.slice(2)) {
    const name = String(r[masterCol] ?? "").trim();
    const key = productKey(name);
    if (!key || key === "0") continue; // section headings / rows with no master product
    const p = byProduct.get(key) ?? {
      product: name, currentStock: 0, inboundShipped: 0, unfulfillable: 0, warehouse: 0, qcGodown: 0, packingGodown: 0, fba: 0,
      skuRows: 0, discontinued: discontinued.has(key),
    };
    p.inboundShipped += num(r[cols.inboundShipped]);
    p.unfulfillable += num(r[cols.unfulfillable]);
    p.warehouse += num(r[cols.warehouse]);
    p.qcGodown += num(r[cols.qc]);
    // A failed VLOOKUP (#N/A) reads as an empty cell; a real number (0 included) means the lookup worked.
    const pk = r[cols.packing];
    p.packingGodown += num(pk);
    if (pk !== null && pk !== undefined && pk !== "" && Number.isFinite(Number(pk))) packingSeen.add(key);
    p.fba = (p.fba ?? 0) + (fbaCol >= 0 ? num(r[fbaCol]) : 0);
    // Current stock (user, 2026-12-03) = Final Stock in Warehouse + QC godown + Packing godown + FBA
    p.currentStock = p.warehouse + p.qcGodown + p.packingGodown + p.fba;
    p.skuRows++;
    byProduct.set(key, p);
    for (const b of kept) {
      const dk = `${b.date}|${key}`;
      const d = daily.get(dk) ?? { date: b.date, product: p.product, opening: 0, stockIn: 0, stockOut: 0, closing: 0 };
      const stockIn = num(r[b.col + b.inAt]), closing = num(r[b.col + b.closingAt]);
      const stockOut = num(r[b.col + b.outAt]);
      // 3-column blocks have no Opening: derived as Closing − Stock IN + Stock Out.
      d.opening += b.openingAt === null ? closing - stockIn + stockOut : num(r[b.col + b.openingAt]);
      d.stockIn += stockIn;
      d.stockOut += stockOut;
      d.closing += closing;
      daily.set(dk, d);
    }
  }
  // FBA sales onto the FC sheet's own days; a master the FC Stock sheet does not list has no row to add to
  let fbaUnmatched = 0;
  for (const [fk, units] of fba) {
    const day = daily.get(fk);
    if (day) day.stockOut += units; else if (units) fbaUnmatched++;
  }
  if (fbaUnmatched) warnings.push(`FBA tab: ${fbaUnmatched} product-day(s) of sales not added — the master product is not on the FC Stock sheet.`);
  if (!byProduct.size) warnings.push("No product rows found (master product name column is empty).");
  // The Packing tab has ONE line per master product, while the FC Stock sheet has one row per SKU: add its
  // figure once per product, and only when no SKU row's own lookup worked (else it would be counted twice).
  for (const [key, p] of byProduct) {
    if (packingSeen.has(key) || !packingFinal.has(key)) continue;
    p.packingGodown += packingFinal.get(key)!;
    p.currentStock = p.warehouse + p.qcGodown + p.packingGodown + (p.fba ?? 0);
    packingFallback.set(key, p.product);
  }
  if (packingFallback.size) warnings.push(`Packing godown: the FC Stock sheet's lookup failed (#N/A) for ${[...packingFallback.values()].join(", ")} — read from the Packing tab's FINAL STOCK TODAY instead (check the name spelling in the Packing tab).`);
  return { snapshotDate, products: [...byProduct.values()], daily: [...daily.values()], warnings };
}

/** Running-out stock parts (user, 2026-12-03), per product key:
 *  qcFinal        the QC tab's (headed "Product Master (live)" with a "QC Passed" column, usually
 *                 "Sheet1") "Final Stock in Warehouse" column;
 *  packingOpening the "Packing Godown stock sheet" tab's "Opening Stock" of its latest dated block.
 *  The FC part (the FC Stock sheet's Opening Stock) already comes from the godown daily rows. A product
 *  on neither tab is absent (counts 0). */
export function parseRunOutParts(qcRows: Cell[][], packingRows: Cell[][], warnings: string[] = []): Map<string, { qcFinal?: number; packingOpening?: number }> {
  const out = new Map<string, { qcFinal?: number; packingOpening?: number }>();
  const put = (key: string, k: "qcFinal" | "packingOpening", v: number) => { const o = out.get(key) ?? {}; o[k] = (o[k] ?? 0) + v; out.set(key, o); };
  if (qcRows.length) {
    const col = (qcRows[0] ?? []).findIndex((h) => label(h) === "final stock in warehouse");
    if (col < 0) warnings.push('QC tab skipped: no "Final Stock in Warehouse" column.');
    else for (const r of qcRows.slice(2)) { const k = productKey(r[0]); if (k && k !== "0") put(k, "qcFinal", num(r[col])); }
  }
  if (packingRows.length) {
    const head = packingRows[0] ?? [], sub = packingRows[1] ?? [];
    let found: { iso: string; col: number } | null = null;
    head.forEach((h, c) => {
      const m = String(h ?? "").trim().match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
      if (!m || label(sub[c]) !== "opening stock") return;
      const iso = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
      if (!found || iso > found.iso) found = { iso, col: c };
    });
    const f = found as { iso: string; col: number } | null;
    if (!f) warnings.push('Packing tab skipped: no dated "Opening Stock" block found.');
    else for (const r of packingRows.slice(2)) { const k = productKey(r[0]); if (k && k !== "0") put(k, "packingOpening", num(r[f.col])); }
  }
  return out;
}

/** The QC tab of the godown workbook: the one headed "Product Master (live)" with a "QC Passed" column (named "Sheet1"). */
export const isQcTab = (rows: Cell[][]) => (rows[0] ?? []).some((h) => label(h) === "product master (live)") && (rows[0] ?? []).some((h) => label(h) === "qc passed");

/** FBA tab → units shipped per `date|productKey`, for the given dates only. Master product = the column headed
 *  "Master Data" (C); blocks are read like the FC Stock sheet's (header row 1, sub-header row 2, data from row 3). */
export function parseFbaDaily(rows: Cell[][], dates: string[], warnings: string[] = []): Map<string, number> {
  const out = new Map<string, number>();
  if (!rows.length) return out;
  const head = rows[0] ?? [], sub = rows[1] ?? [];
  const masterCol = head.findIndex((h) => label(h) === "master data");
  if (masterCol < 0) { warnings.push('FBA tab skipped: no "Master Data" column.'); return out; }
  const want = new Set(dates);
  const blocks: Block[] = [];
  head.forEach((h, c) => { const d = blockDate(h); if (d && want.has(d)) blocks.push({ date: d, col: c, ...blockLayout(sub, c, head) }); });
  for (const r of rows.slice(2)) {
    const key = productKey(r[masterCol]);
    if (!key || key === "0") continue;
    for (const b of blocks) {
      if (b.incomplete) continue;
      const k = `${b.date}|${key}`;
      out.set(k, (out.get(k) ?? 0) + num(r[b.col + b.outAt]));
    }
  }
  if (!blocks.length) warnings.push("FBA tab has none of the FC Stock sheet's days, so no FBA sales were added.");
  return out;
}

export interface ComponentRow {
  component: string;
  required: number | null; // stored "Required Component Quantity" (qty per unit × the product's RFQ)
  stock: number | null;    // stored "Current Stock" of the component
}

export interface ComponentNeed {
  component: string;
  required: number;
  stock: number;
  finalQty: number;
}

/** The tool's Components Sheet (build_stock_purchase_payload_v3): per component, Σ Required Component
 *  Quantity less max(Current Stock), never below 0; blanks count as 0, exactly as the tool does. */
export function componentNeeds(rows: ComponentRow[]): ComponentNeed[] {
  const by = new Map<string, ComponentNeed>();
  for (const r of rows) {
    const key = productKey(r.component);
    if (!key) continue;
    const c = by.get(key) ?? { component: r.component.trim(), required: 0, stock: 0, finalQty: 0 };
    c.required += r.required ?? 0;
    c.stock = Math.max(c.stock, r.stock ?? 0);
    by.set(key, c);
  }
  for (const c of by.values()) c.finalQty = Math.max(0, c.required - c.stock);
  return [...by.values()];
}

/** Monday (yyyy-mm-dd) of the week holding `iso`; weeks run Monday–Sunday. */
export function mondayOf(iso: string): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** Today's date in IST (the business day), yyyy-mm-dd. */
export const istToday = (now = new Date()) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** Rows of barm_weekly_rfq_snapshot / barm_weekly_component_snapshot (the Monday 10:00 IST copy). */
export interface WeeklyRfqRow { product: string; stock_intransit: unknown; order_placed: unknown; suggested_rfq: unknown }
export interface WeeklyComponentRow { component: string; required_qty: unknown; component_stock: unknown }

const numOrNull = (v: unknown) => (v === null || v === undefined || String(v).trim() === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** The week's snapshot as restock inputs and combo needs (blank component stock counts as 0, as in the tool). */
export function weeklyInputs(rfq: WeeklyRfqRow[], components: WeeklyComponentRow[]): { inputs: RestockInput[]; combos: ComponentNeed[] } {
  return {
    inputs: rfq.map((r) => ({ product: String(r.product).trim(), stockIntransit: numOrNull(r.stock_intransit), orderPlaced: numOrNull(r.order_placed), purchaseQty: numOrNull(r.suggested_rfq) })),
    combos: componentNeeds(components.map((c) => ({ component: String(c.component ?? ""), required: numOrNull(c.required_qty), stock: numOrNull(c.component_stock) }))),
  };
}

// Restock inputs upload (user, 2026-10-14), given every Friday. The kind is told by the headers:
//   "Stock Purchase Sheet.xlsx"  (tool) Marketplace | Product | SKU ID | … | Stock intransit | Order placed | Suggested RFQ
//                                one row per SKU; the values are per product, repeated on each SKU row
//   "Components Sheet.xlsx"      (tool) Component | Product Entity | Quantities required | RFQ |
//                                Required Component Quantity | Current Stock | Final Components required quantity
//   "Current stock sheet-DD-MM-YYYY.xlsx"  (client) Product name | Inbound shipped | unfulfillable |
//                                Final Stock in Warehouse | QC Godown stock sheet | Packing godown stock sheet |
//                                Stock intransit | Order placed — gives in transit and order placed only (current
//                                stock stays from the godown sheet; its own stock total is kept for audit)
// Rows come out in the Monday snapshot's shape, so weeklyInputs() turns any source into the same
// restock inputs and combo needs.
export type RestockUploadRow = WeeklyRfqRow & { product: string };
export type CurrentSheetRow = RestockUploadRow & { current_stock: number | null };
export type ComponentUploadRow = WeeklyComponentRow & { product: string | null; qty_per_unit: number | null; rfq: number | null };
export type RestockUpload =
  | { kind: "purchase"; rfq: RestockUploadRow[]; components: [] }
  | { kind: "current"; rfq: CurrentSheetRow[]; components: [] }
  | { kind: "components"; rfq: []; components: ComponentUploadRow[] };

const cleanName = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
const headKey = (v: unknown) => cleanName(v).toLowerCase();
const CURRENT_STOCK_COLS = ["inbound shipped", "unfulfillable", "final stock in warehouse", "qc godown stock sheet", "packing godown stock sheet"];

/** One row per product (first one wins), from a header row's product column. */
function perProduct<T>(body: unknown[][], prod: number, row: (r: unknown[], product: string) => T): T[] {
  const by = new Map<string, T>();
  for (const r of body) {
    const product = cleanName(r[prod]);
    if (product && !by.has(productKey(product))) by.set(productKey(product), row(r, product));
  }
  return [...by.values()];
}

export function parseRestockRows(rows: unknown[][]): RestockUpload {
  for (let h = 0; h < Math.min(rows.length, 10); h++) {
    const head = (rows[h] ?? []).map(headKey);
    const at = (name: string) => head.indexOf(name);
    const body = rows.slice(h + 1);
    const [transit, ordered, rfq] = [at("stock intransit"), at("order placed"), at("suggested rfq")];
    if (at("product") >= 0 && transit >= 0 && ordered >= 0 && rfq >= 0) {
      const out = perProduct(body, at("product"), (r, product) => ({ product, stock_intransit: numOrNull(r[transit]), order_placed: numOrNull(r[ordered]), suggested_rfq: numOrNull(r[rfq]) }));
      if (!out.length) throw new Error("Stock Purchase Sheet has no product rows.");
      return { kind: "purchase", rfq: out, components: [] };
    }
    if (at("product name") >= 0 && transit >= 0 && ordered >= 0) {
      const stockCols = CURRENT_STOCK_COLS.map(at).filter((i) => i >= 0);
      const out = perProduct(body, at("product name"), (r, product) => ({
        product, stock_intransit: numOrNull(r[transit]), order_placed: numOrNull(r[ordered]), suggested_rfq: null,
        current_stock: stockCols.length ? stockCols.reduce((a, i) => a + (numOrNull(r[i]) ?? 0), 0) : null,
      }));
      if (!out.length) throw new Error("Current stock sheet has no product rows.");
      return { kind: "current", rfq: out, components: [] };
    }
    const [comp, entity, per, crfq, req, stock] = [at("component"), at("product entity"), at("quantities required"), at("rfq"), at("required component quantity"), at("current stock")];
    if (comp >= 0 && req >= 0 && stock >= 0) {
      const components = body.filter((r) => cleanName(r[comp])).map((r) => ({
        component: cleanName(r[comp]), product: entity >= 0 ? cleanName(r[entity]) || null : null,
        qty_per_unit: per >= 0 ? numOrNull(r[per]) : null, rfq: crfq >= 0 ? numOrNull(r[crfq]) : null,
        required_qty: numOrNull(r[req]), component_stock: numOrNull(r[stock]),
      }));
      if (!components.length) throw new Error("Components Sheet has no product rows.");
      return { kind: "components", rfq: [], components };
    }
  }
  throw new Error('Not a restock file — upload "Current stock sheet-DD-MM-YYYY.xlsx" or the tool\'s "Stock Purchase Sheet.xlsx" / "Components Sheet.xlsx".');
}

/** "…-09-10-2026.xlsx" / "… 9.10.2026.xlsx" → 2026-10-09; null when the name has no valid date. */
export function dateFromFileName(name: string): string | null {
  const m = name.match(/(\d{1,2})[-.](\d{1,2})[-.](\d{4})/);
  if (!m) return null;
  const iso = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  const d = new Date(iso + "T00:00:00Z");
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}

/** Source priority (user, 2026-10-14; purchase qty changed 2026-10-22):
 *    in transit / order placed   the latest Current stock sheet dated on or before the picked date
 *                                (found by the caller), else that week's Monday snapshot
 *    purchase sheet qty          the last uploaded Stock Purchase Sheet, whatever its date, else that
 *                                week's Monday snapshot
 *    combo                       that week's Monday snapshot only (immutable); none = 0 + warning */
export function restockSources(currentUpload: { date: string } | null, snapshotOk: boolean, purchaseUpload: { date: string } | null = null) {
  const snap = snapshotOk ? "snapshot" as const : "none" as const;
  return { transit: currentUpload ? "current" as const : snap, purchase: purchaseUpload ? "upload" as const : snap, components: snap };
}

/** A Suggested RFQ that could not be joined to the sheet by name (productNameMatch.ts):
 *    ambiguous  the source has several products of that name with different quantities — left empty
 *    unmatched  a product in the source that matches no product on the sheet — kept as its own row */
export interface RfqMatchIssue { product: string; kind: "ambiguous" | "unmatched"; source: "purchase" | "snapshot"; note: string }

/** Suggested RFQ from `source` onto `rows` by product name (case, spacing and punctuation aside; see
 *  productNameMatch.ts). A real 0 stays 0; a product not found, or found with a blank quantity, gets
 *  null. Products only in `source` are appended with its RFQ and no in transit / order placed. */
function joinRfq(rows: WeeklyRfqRow[], source: WeeklyRfqRow[], from: RfqMatchIssue["source"]): { rows: WeeklyRfqRow[]; issues: RfqMatchIssue[] } {
  const label = from === "purchase" ? "Stock Purchase Sheet" : "Monday snapshot";
  const bySource = nameIndex(source, (r) => r.product, (r) => numOrNull(r.suggested_rfq));
  const byRow = nameIndex(rows, (r) => r.product, () => 0); // only "is it on the sheet?"
  const issues: RfqMatchIssue[] = [];
  const joined = rows.map((r) => {
    const m = bySource.find(r.product);
    if (m.status === "ambiguous") {
      issues.push({ product: r.product, kind: "ambiguous", source: from, note: `${label} has ${m.candidates.map((c) => `"${c}"`).join(" and ")} with different Suggested RFQ; left empty` });
    }
    return { ...r, suggested_rfq: m.status === "exact" || m.status === "normalized" ? numOrNull(m.row.suggested_rfq) : null };
  });
  const extra = source.filter((r) => byRow.find(r.product).status === "missing");
  for (const r of extra) issues.push({ product: r.product, kind: "unmatched", source: from, note: `in the ${label} but not on the sheet` });
  return { rows: [...joined, ...extra.map((r) => ({ ...r, stock_intransit: null, order_placed: null }))], issues };
}

/** Suggested RFQ from the uploaded Stock Purchase Sheet (user, 2026-10-22) in place of the snapshot's.
 *  Products not in the file get none. */
export function matchUploadedRfq(rows: WeeklyRfqRow[], upload: WeeklyRfqRow[] | null) {
  return upload ? joinRfq(rows, upload, "purchase") : { rows, issues: [] as RfqMatchIssue[] };
}
export const withUploadedRfq = (rows: WeeklyRfqRow[], upload: WeeklyRfqRow[] | null): WeeklyRfqRow[] => matchUploadedRfq(rows, upload).rows;

/** Per product: in transit / order placed from the uploaded Current stock sheet (when there is one),
 *  Suggested RFQ from the snapshot. Products missing from the upload get no in transit / order placed. */
export function matchRestockRows(current: WeeklyRfqRow[] | null, snapshot: WeeklyRfqRow[]) {
  return current ? joinRfq(current, snapshot, "snapshot") : { rows: snapshot, issues: [] as RfqMatchIssue[] };
}
export const mergeRestockRows = (current: WeeklyRfqRow[] | null, snapshot: WeeklyRfqRow[]): WeeklyRfqRow[] => matchRestockRows(current, snapshot).rows;

/** Products named in the restock file but missing from the godown sheet become rows with 0 stock
 *  (user, 2026-10-14), so every product in the file shows on the sheet. */
export function withExtraProducts(products: GodownProduct[], names: string[]): GodownProduct[] {
  const seen = new Set(products.map((p) => productKey(p.product)));
  const out = [...products];
  for (const n of names) {
    const name = cleanName(n), key = productKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ product: name, currentStock: 0, inboundShipped: 0, unfulfillable: 0, warehouse: 0, qcGodown: 0, packingGodown: 0, skuRows: 0, discontinued: false });
  }
  return out;
}

/** Once a restock input (Current stock sheet) is uploaded, the sheet lists only the products named in
 *  it (user, 2026-10-15): godown-only products are left out; godown still supplies their stock and sales. */
export function onlyRestockProducts(products: GodownProduct[], names: string[]): GodownProduct[] {
  const keep = new Set(names.map((n) => productKey(cleanName(n))).filter(Boolean));
  return withExtraProducts(products.filter((p) => keep.has(productKey(p.product))), names);
}

/** The 10 latest dates with data, oldest first (DAY 10 … DAY 1). */
export function lastDates(daily: { date: string }[], n = CONSOLIDATED_DAYS): string[] {
  return [...new Set(daily.map((d) => d.date))].sort().slice(-n);
}

export function buildConsolidated(
  products: GodownProduct[],
  daily: { date: string; product: string; stockOut: number; opening?: number }[],
  inputs: RestockInput[] = [],
  n = CONSOLIDATED_DAYS,
  combos: ComponentNeed[] = [],
): { dates: string[]; rows: ConsolidatedRow[] } {
  const dates = lastDates(daily, n);
  const out = new Map<string, number>();
  for (const d of daily) out.set(`${d.date}|${productKey(d.product)}`, (out.get(`${d.date}|${productKey(d.product)}`) ?? 0) + num(d.stockOut));
  const opening = new Map<string, number>();
  for (const d of daily) if (d.opening !== undefined) opening.set(`${d.date}|${productKey(d.product)}`, (opening.get(`${d.date}|${productKey(d.product)}`) ?? 0) + num(d.opening));
  // by name, case / spacing / punctuation aside; an ambiguous name gets no inputs (productNameMatch.ts)
  const inputBy = nameIndex(inputs, (i) => i.product, (i) => [i.stockIntransit, i.orderPlaced, i.purchaseQty]);
  const comboBy = new Map(combos.map((c) => [productKey(c.component), c.finalQty]));
  // Peak sales (user, 2026-10-13): the best single day over all days given, not just the last 10.
  const peak = new Map<string, { qty: number; date: string }>();
  for (const [k, qty] of out) {
    if (qty <= 0) continue;
    const [date, key] = [k.slice(0, 10), k.slice(11)];
    const p = peak.get(key);
    if (!p || qty > p.qty || (qty === p.qty && date > p.date)) peak.set(key, { qty, date });
  }
  const rows = products.map((p) => {
    const key = productKey(p.product);
    const days = dates.map((d) => (out.has(`${d}|${key}`) ? out.get(`${d}|${key}`)! : null));
    const avg = days.reduce<number>((a, v) => a + (v ?? 0), 0) / n;
    const found = inputBy.find(p.product);
    const inp = found.status === "exact" || found.status === "normalized" ? found.row : undefined;
    const intransit = inp?.stockIntransit ?? null;
    const ordered = inp?.orderPlaced ?? null;
    const fc = dates.length ? opening.get(`${dates[dates.length - 1]}|${key}`) ?? null : null;
    // Current stock (user, 2026-12-03) = final stock in warehouse + QC godown + packing godown + FBA
    const stock = p.currentStock;
    // Products running out (user, 2026-12-03): QC tab final stock + FC opening + Packing opening only;
    // an upload without those tabs falls back to current stock
    const hasParts = p.qcFinal !== undefined || p.packingOpening !== undefined;
    const runOutStock = hasParts ? (p.qcFinal ?? 0) + (fc ?? 0) + (p.packingOpening ?? 0) : stock;
    const need180 = avg * 180;
    const qty = need180 - (stock + (intransit ?? 0) + (ordered ?? 0));
    const purchase = inp?.purchaseQty ?? null;
    return {
      product: p.product, days, avgPerDay: avg, need180, need90: avg * 90, need45: avg * 45,
      currentStock: stock, fcStock: fc, fbaStock: p.fba ?? 0, qcFinalStock: p.qcFinal ?? 0, packingOpeningStock: p.packingOpening ?? 0, runOutStock, runOutDays: avg > 0 ? runOutStock / avg : null, stockIntransit: intransit, orderPlaced: ordered,
      qtyToRestock: qty, purchaseQty: purchase, finalQtyToRestock: Math.max(qty, purchase ?? 0, 0), comboQty: SHOW_COMBO_QTY ? comboBy.get(key) ?? null : 0,
      peakQty: peak.get(key)?.qty ?? null, peakDate: peak.get(key)?.date ?? null,
      daysOfStock: avg > 0 ? runOutStock / avg : null, discontinued: p.discontinued, // daysOfStock (user 2026-12-03): same days as the Running out list, so red (< 30) = listed there
    };
  });
  return { dates, rows };
}

/** Selling, and the stock lasts under RUNNING_OUT_DAYS days. Soonest first. */
export const runDays = (r: ConsolidatedRow) => (r.runOutDays !== undefined ? r.runOutDays : r.daysOfStock);
export const runningOut = (rows: ConsolidatedRow[], limit = RUNNING_OUT_DAYS) =>
  rows.filter((r) => runDays(r) !== null && (runDays(r) as number) < limit).sort((a, b) => (runDays(a) as number) - (runDays(b) as number));

/** Shipped less each day for the last 3 days: DAY 3 > DAY 2 > DAY 1. */
export const salesDropped = (rows: ConsolidatedRow[]) =>
  rows.filter((r) => { const [d3, d2, d1] = r.days.slice(-3).map((v) => v ?? 0); return r.days.length >= 3 && d3 > d2 && d2 > d1; });

/** No sales list leaves out products holding fewer than this many units (user, 2026-10-14). */
export const NO_SALES_MIN_STOCK = 5;
const NO_SALES_EXCLUDED = new Set(EXCLUDED_PRODUCTS.map(productKey));

/** Nothing shipped in any of the days (Runs out in = #DIV/0!), at least NO_SALES_MIN_STOCK in stock, not discontinued,
 *  not in EXCLUDED_PRODUCTS (user, 2026-12-03: the original rules, restored). Most stock first. */
export const noSales = (rows: ConsolidatedRow[]) =>
  rows.filter((r) => !NO_SALES_EXCLUDED.has(productKey(r.product)) && !NO_SALES_EXCLUDED.has(productKey(r.godownName)) && !r.discontinued && r.currentStock >= NO_SALES_MIN_STOCK && r.days.every((v) => !v)).sort((a, b) => b.currentStock - a.currentStock);
