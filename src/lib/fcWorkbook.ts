// FC Forecast workbook I/O (2026-12-08).
//   readFcWorkbook()  — reads the client's manual "FC forecast sheet" (raw tabs, SKUID,NAME, product list and
//                       every cached intermediate value) for the reconciliation.
//   buildFcWorkbook() — writes the same 17 sheets, sheet names, headers and formulas from an engine result,
//                       so the download is the team's workbook with the pasting and refreshing already done.
// Pivot tables are written as their refreshed values (SheetJS cannot write a live pivot); the formulas
// around them (ALL IN ONE column F, PIVOT 3 MONTHS column G, FORECAST SHEET B–E) are the workbook's own.

import * as XLSX from "xlsx";
import {
  CHANNEL_LABEL, NA, STACK_3M,
  type FcAllInOneRow, type FcChannel, type FcEngineResult, type FcLine, type FcMapRow, type FcModeDiff, type FcRange,
} from "./fcEngine.ts";

// ---------- layout of the client's workbook (checked against FC_forecast_sheet_on 18.11.2026.xlsx) ----------

type Cols = { date: number; title: number; sku: number; qty: number; label?: number };
interface RawTab { sheet: string; channel: FcChannel; header: string[]; cols: Cols; labelValue?: string }

export const RAW_3M: RawTab[] = [
  { sheet: "NON-FBA SALES", channel: "amazon", header: ["Date ", "fulfillment-channel", "product-name", "sku", "quantity"], cols: { date: 0, label: 1, title: 2, sku: 3, qty: 4 }, labelValue: "Merchant" },
  { sheet: "FLIPKART SALES", channel: "flipkart", header: ["fulfilment_type", "Date", "sku", "product_title", "quantity"], cols: { label: 0, date: 1, sku: 2, title: 3, qty: 4 }, labelValue: "NON_FBF" },
  { sheet: "MEESHO SALES", channel: "meesho", header: ["Order Date", "Product Name", "SKU", "Quantity"], cols: { date: 0, title: 1, sku: 2, qty: 3 } },
  { sheet: "B Arm sales ", channel: "website", header: ["Order Date", "SKU", "Item Name", "Quantity"], cols: { date: 0, sku: 1, title: 2, qty: 3 } },
  { sheet: "SELLER FLEX", channel: "sellerflex", header: ["Date ", "fulfillment-channel", "product-name", "sku", "quantity"], cols: { date: 0, label: 1, title: 2, sku: 3, qty: 4 }, labelValue: "Amazon" },
];
export const RAW_30: RawTab[] = [
  { sheet: "NON-FBF(30days)", channel: "flipkart", header: ["fulfilment_type", "Date", "sku", "product_title", "quantity"], cols: { label: 0, date: 1, sku: 2, title: 3, qty: 4 }, labelValue: "NON_FBF" },
  { sheet: "NON-FBA(30days)", channel: "amazon", header: ["Date ", "fulfillment-channel", "product-name", "sku", "quantity"], cols: { date: 0, label: 1, title: 2, sku: 3, qty: 4 }, labelValue: "Merchant" },
  { sheet: "MEESHO (30days)", channel: "meesho", header: ["Order Date", "fulfillment-channel", "Product Name", "SKU", "Quantity"], cols: { date: 0, label: 1, title: 2, sku: 3, qty: 4 }, labelValue: "MEESHO" },
  { sheet: "B - Arm(30days)", channel: "website", header: ["Order Date", "fulfillment-channel", "Item Name", "SKU", "Quantity"], cols: { date: 0, label: 1, title: 2, sku: 3, qty: 4 }, labelValue: "B Arm" },
  { sheet: "SELLER FLEX 30 DAYS ", channel: "sellerflex", header: ["Order Date", "fulfillment-channel", "Item Name", "SKU", "Quantity"], cols: { date: 0, label: 1, title: 2, sku: 3, qty: 4 }, labelValue: "Amazon" },
];

export const SHEET_ORDER = [
  "FORECAST SHEET", "HOW TO DO", "NON-FBA SALES", "FLIPKART SALES", "MEESHO SALES", "B Arm sales ", "SELLER FLEX",
  "ALL IN ONE", "PIVOT 3 MONTHS", "SKUID,NAME", "NON-FBF(30days)", "NON-FBA(30days)", "MEESHO (30days)",
  "B - Arm(30days)", "PIVOT 30 days", "ALL IN ONE(30days)", "SELLER FLEX 30 DAYS ",
] as const;

/** The workbook's HOW TO DO tab, word for word. */
export const HOW_TO_DO: (string | null)[][] = [
  ["FC STOCK FORECAST SHEET - HOW TO PREPARE", null, null],
  ["Paste the latest 3 months and last 30 days of sales from each channel into the sales sheets, map each SKU to its product name through 'SKUID,NAME', refresh the two pivots, and the forecast sheet takes the highest monthly sale of the last 3 months and the last 30 days' sale, picks the larger of the two, and sets the minimum stock needed as that number x 1.5 (rounded, minimum 5).", null, null],
  [null, null, null],
  ["Step", "Sheet", "What to do"],
  ["1", "NON-FBA SALES, FLIPKART SALES, MEESHO SALES, B Arm sales, SELLER FLEX", "Paste 3-month sales: Delete the old data and paste the latest 3 months of sales from each channel into its own sheet (keep the header row and the column order)."],
  ["2", "ALL IN ONE  (+ SKUID,NAME)", "Combine and map names: Copy the data from the five sheets one below the other into ALL IN ONE (Date, fulfillment-channel, product-name, sku, quantity). Drag the formula in column F down to the last row: =VLOOKUP(D2,'SKUID,NAME'!A:B,2,FALSE). If any row shows #N/A, add the new SKU and product name in SKUID,NAME and check again."],
  ["3", "PIVOT 3 MONTHS", "Refresh 3-month pivot: Right-click the pivot > Refresh (or Data > Refresh All). It shows the quantity sold per product for each month. In column G (MAX) the formula =MAX(C:E) gives the peak month for each product; drag it down if new products appear."],
  ["4", "NON-FBF(30days), NON-FBA(30days), MEESHO (30days), B - Arm(30days), SELLER FLEX 30 DAYS", "Paste 30-day sales: Delete the old data and paste the last 30 days of sales from each channel into its own sheet."],
  ["5", "ALL IN ONE(30days)", "Combine and map names (30 days): Copy the five sheets one below the other into ALL IN ONE(30days) and drag the Name formula in column F down: =VLOOKUP(D2,'SKUID,NAME'!A:B,2,0). Fix any #N/A in the same way as step 2."],
  ["6", "PIVOT 30 days", "Refresh 30-day pivot: Right-click the pivot > Refresh. It shows the total quantity sold per product in the last 30 days."],
  ["7", "FORECAST SHEET", "Update the forecast sheet: Make sure every product in the pivots is listed in column A (add new products and copy the formulas of columns B to E down). Column B gives the peak monthly sale of the 3 months, column C the last 30 days' sale, column D the higher of the two, and column E the minimum stock needed."],
  ["8", "FORECAST SHEET", "Check and share: Check there is no #N/A in column B (product name mismatch), scan column E for unusual values, then save the sheet with the date in the file name (for example FC forecast sheet on 17-10-2026) and mail it."],
  [null, null, null],
  ["FORECAST SHEET - what each column means", null, null],
  ["No.", "Column", "Meaning / formula"],
  ["1", "A  Product name", "Product list (name must match the pivot names exactly)"],
  ["2", "B  peak data in 3 months", "=VLOOKUP(A2,'PIVOT 3 MONTHS'!A:G,7,0)  - highest monthly sale in the last 3 months"],
  ["3", "C  last 30 days", "=IFNA(VLOOKUP(A2,'PIVOT 30 days'!A:B,2,FALSE),0)  - sale in the last 30 days (0 if no sale)"],
  ["4", "D  max", "=MAX(B2,C2)  - the higher of the 3-month peak and the 30-day sale"],
  ["5", "E  Minimum stock needed", "=MAX(ROUND(D2*1.5,0),5)  - 1.5 x max, rounded, never less than 5"],
  [null, null, null],
  ["Note: always refresh both pivots before checking the forecast sheet, otherwise columns B and C will show old numbers.", null, null],
];

// ---------- cells ----------

const DAY_MS = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);
export const serialToIso = (n: number) => new Date(EPOCH + Math.round(n) * DAY_MS).toISOString().slice(0, 10);
export const isoToSerial = (d: string) => Math.round((Date.parse(`${d}T00:00:00Z`) - EPOCH) / DAY_MS);

type Val = string | number | null;
function cell(ws: XLSX.WorkSheet, r: number, c: number): Val {
  const x = ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
  if (!x || x.v === undefined || x.v === null || x.t === "z") return null;
  if (x.t === "e") return x.w ?? NA;
  if (x.t === "d") return (x.v as Date).toISOString().slice(0, 10);
  return x.v as string | number;
}
const lastRow = (ws: XLSX.WorkSheet) => (ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]).e.r : -1);
const asText = (v: Val) => (v === null ? null : String(v));

// ---------- reader ----------

export interface FcWorkbookData {
  lines3m: FcLine[];
  lines30: FcLine[];
  map: FcMapRow[];
  products: string[];
  months: [FcRange, FcRange, FcRange];
  last30: FcRange;
  cached: {
    allInOne3m: { date: string; label: Val; sku: string | null; qty: number; name: string }[];
    allInOne30: { date: string; label: Val; sku: string | null; qty: number; name: string }[];
    pivot3: Map<string, { months: (number | null)[]; total: number | null; max: number | null; monthLabels: string[] }>;
    pivot30: Map<string, number | null>;
    forecast: { product: string; peak: Val; last30: Val; max: Val; minStock: Val }[];
  };
}

function readRaw(wb: XLSX.WorkBook, t: RawTab): FcLine[] {
  const ws = wb.Sheets[t.sheet];
  if (!ws) throw new Error(`Sheet "${t.sheet}" not found`);
  const out: FcLine[] = [];
  for (let r = 1; r <= lastRow(ws); r++) {
    const d = cell(ws, r, t.cols.date);
    if (d === null) continue;
    const date = typeof d === "number" ? serialToIso(d) : String(d).slice(0, 10);
    out.push({ date, channel: t.channel, sku: asText(cell(ws, r, t.cols.sku)), title: asText(cell(ws, r, t.cols.title)), qty: Number(cell(ws, r, t.cols.qty) ?? 0) });
  }
  return out;
}

function readAllInOne(ws: XLSX.WorkBook["Sheets"][string]) {
  const out: FcWorkbookData["cached"]["allInOne3m"] = [];
  for (let r = 1; r <= lastRow(ws); r++) {
    const d = cell(ws, r, 0);
    if (d === null) continue;
    out.push({ date: typeof d === "number" ? serialToIso(d) : String(d), label: cell(ws, r, 1), sku: asText(cell(ws, r, 3)), qty: Number(cell(ws, r, 4) ?? 0), name: String(cell(ws, r, 5) ?? "") });
  }
  return out;
}

const monthRange = (y: number, m: number): FcRange => {
  const from = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  const to = new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
  return [from, to];
};

export function readFcWorkbook(wb: XLSX.WorkBook): FcWorkbookData {
  const lines3m = RAW_3M.flatMap((t) => readRaw(wb, t));
  const lines30 = RAW_30.flatMap((t) => readRaw(wb, t));

  const mapWs = wb.Sheets["SKUID,NAME"];
  const map: FcMapRow[] = [];
  for (let r = 1; r <= lastRow(mapWs); r++) map.push({ sku: asText(cell(mapWs, r, 0)), product: asText(cell(mapWs, r, 1)) });

  const fcWs = wb.Sheets["FORECAST SHEET"];
  const forecast: FcWorkbookData["cached"]["forecast"] = [];
  for (let r = 1; r <= lastRow(fcWs); r++) {
    const p = cell(fcWs, r, 0);
    if (p === null || String(p) === "") continue;
    forecast.push({ product: String(p), peak: cell(fcWs, r, 1), last30: cell(fcWs, r, 2), max: cell(fcWs, r, 3), minStock: cell(fcWs, r, 4) });
  }

  // Exact windows of the workbook's own data: 3 calendar months of the 3-month tabs, and the 30-day tabs' span.
  const d3 = lines3m.map((l) => l.date).sort();
  const last = new Date(`${d3[d3.length - 1]}T00:00:00Z`);
  const months = [2, 1, 0].map((b) => monthRange(last.getUTCFullYear(), last.getUTCMonth() - b)) as [FcRange, FcRange, FcRange];
  const d30 = lines30.map((l) => l.date).sort();
  const first30 = new Date(`${d30[0]}T00:00:00Z`);
  // The team pastes whole days; the 30-day tabs of the 18.11 file run 1–31 Oct (B Arm's first sale is on 2 Oct).
  const last30: FcRange = [new Date(Date.UTC(first30.getUTCFullYear(), first30.getUTCMonth(), first30.getUTCDate())).toISOString().slice(0, 10), d30[d30.length - 1]];

  const pivot3 = new Map<string, { months: (number | null)[]; total: number | null; max: number | null; monthLabels: string[] }>();
  const pws = wb.Sheets["PIVOT 3 MONTHS"];
  let rl = -1;
  for (let r = 0; r <= lastRow(pws); r++) if (cell(pws, r, 0) === "Row Labels") { rl = r; break; }
  const monthLabels = [2, 3, 4].map((c) => String(cell(pws, rl - 2, c) ?? ""));
  for (let r = rl + 1; r <= lastRow(pws); r++) {
    const l = cell(pws, r, 0);
    if (l === null) continue;
    if (l === "Grand Total") break;
    const num = (c: number) => { const v = cell(pws, r, c); return v === null ? null : Number(v); };
    pivot3.set(String(l), { months: [num(2), num(3), num(4)], total: num(5), max: num(6), monthLabels });
  }
  const pivot30 = new Map<string, number | null>();
  const qws = wb.Sheets["PIVOT 30 days"];
  let rl30 = -1;
  for (let r = 0; r <= lastRow(qws); r++) if (cell(qws, r, 0) === "Row Labels") { rl30 = r; break; }
  for (let r = rl30 + 1; r <= lastRow(qws); r++) {
    const l = cell(qws, r, 0);
    if (l === null) continue;
    if (l === "Grand Total") break;
    const v = cell(qws, r, 1);
    pivot30.set(String(l), v === null ? null : Number(v));
  }

  return {
    lines3m, lines30, map, products: forecast.map((f) => f.product), months, last30,
    cached: { allInOne3m: readAllInOne(wb.Sheets["ALL IN ONE"]), allInOne30: readAllInOne(wb.Sheets["ALL IN ONE(30days)"]), pivot3, pivot30, forecast },
  };
}

// ---------- writer ----------

type Cell = XLSX.CellObject;
const s = (v: string | null): Cell | null => (v === null ? null : { t: "s", v });
const n = (v: number | null): Cell | null => (v === null ? null : { t: "n", v });
const date = (iso: string): Cell => ({ t: "n", v: isoToSerial(iso), z: "dd-mm-yyyy" });
const err = (): Cell => ({ t: "e", v: 0x2a, w: NA });
const f = (formula: string, v: string | number): Cell =>
  v === NA ? { t: "e", v: 0x2a, w: NA, f: formula } : typeof v === "number" ? { t: "n", v, f: formula } : { t: "s", v, f: formula };

function sheetOf(rows: (Cell | null)[][], widths?: number[]): XLSX.WorkSheet {
  const ws: XLSX.WorkSheet = {};
  let maxC = 0;
  rows.forEach((row, r) => row.forEach((c, ci) => {
    if (c) { ws[XLSX.utils.encode_cell({ r, c: ci })] = c; if (ci > maxC) maxC = ci; }
  }));
  ws["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(rows.length - 1, 0), c: maxC } });
  if (widths) ws["!cols"] = widths.map((wch) => ({ wch }));
  return ws;
}

function rawRows(t: RawTab, rows: FcAllInOneRow[]): (Cell | null)[][] {
  const out: (Cell | null)[][] = [t.header.map((h) => s(h))];
  for (const r of rows.filter((x) => x.channel === t.channel)) {
    const row: (Cell | null)[] = new Array(t.header.length).fill(null);
    row[t.cols.date] = date(r.date);
    if (t.cols.label !== undefined) row[t.cols.label] = s(t.labelValue ?? CHANNEL_LABEL[t.channel]);
    row[t.cols.title] = s(r.title);
    row[t.cols.sku] = s(r.sku);
    row[t.cols.qty] = n(r.qty);
    out.push(row);
  }
  return out;
}

function allInOneRows(rows: FcAllInOneRow[], nameHeader: string): (Cell | null)[][] {
  const out: (Cell | null)[][] = [["Date ", "fulfillment-channel", "product-name", "sku", "quantity", nameHeader].map((h) => s(h))];
  rows.forEach((r, i) => {
    const x = i + 2;
    out.push([date(r.date), s(r.label), s(r.title), s(r.sku), n(r.qty), f(`VLOOKUP(D${x},'SKUID,NAME'!A:B,2,0)`, r.name)]);
  });
  return out;
}

export interface FcWorkbookInput {
  result: FcEngineResult;
  map: FcMapRow[];
  /** Optional comparison with the "cleaned" run, written as an extra sheet. */
  modeDiffs?: FcModeDiff[];
  asOf: string;
}

export function buildFcWorkbook({ result, map, modeDiffs, asOf }: FcWorkbookInput): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  const sheets: Record<string, XLSX.WorkSheet> = {};

  // FORECAST SHEET
  const fc: (Cell | null)[][] = [["PRODUCT NAME", "peak data in 3 months", "last 30 days", "max", "Minimum stock needed"].map((h) => s(h))];
  result.forecast.forEach((r, i) => {
    const x = i + 2;
    fc.push([
      s(r.product),
      f(`VLOOKUP(A${x},'PIVOT 3 MONTHS'!A:G,7,0)`, r.peak),
      f(`_xlfn.IFNA(VLOOKUP(A${x},'PIVOT 30 days'!A:B,2,FALSE),0)`, r.last30),
      f(`MAX(B${x},C${x})`, r.max),
      f(`MAX(ROUND(D${x}*1.5,0),5)`, r.minStock),
    ]);
  });
  sheets["FORECAST SHEET"] = sheetOf(fc, [48, 22, 14, 10, 22]);
  sheets["HOW TO DO"] = sheetOf(HOW_TO_DO.map((r) => r.map((v) => s(v))), [12, 60, 120]);

  for (const t of RAW_3M) sheets[t.sheet] = sheetOf(rawRows(t, result.allInOne3m));
  for (const t of RAW_30) sheets[t.sheet] = sheetOf(rawRows(t, result.allInOne30));
  sheets["ALL IN ONE"] = sheetOf(allInOneRows(result.allInOne3m, "NAME"), [12, 18, 60, 30, 10, 40]);
  sheets["ALL IN ONE(30days)"] = sheetOf(allInOneRows(result.allInOne30, "Name "), [12, 18, 60, 30, 10, 40]);

  // PIVOT 3 MONTHS, laid out as the refreshed pivot (A3:F…, MAX in G)
  const p3: (Cell | null)[][] = [[], [], [s("Sum of quantity"), s("Column Labels")],
    [null, s(`<${result.months[0][0].split("-").reverse().join("-")}`), ...result.monthLabels.map((m) => s(m)), s("Grand Total")],
    [], [s("Row Labels"), null, null, null, null, null, s("MAX")]];
  const totals: [number, number, number] = [0, 0, 0];
  for (const r of result.pivot3) {
    const x = p3.length + 1;
    r.months.forEach((v, i) => { totals[i] += v ?? 0; });
    p3.push([s(r.label), null, n(r.months[0]), n(r.months[1]), n(r.months[2]), n(r.total), f(`MAX(C${x}:E${x})`, r.max)]);
  }
  { const x = p3.length + 1; p3.push([s("(blank)"), null, null, null, null, null, f(`MAX(C${x}:E${x})`, 0)]); }
  { const x = p3.length + 1; const t = totals[0] + totals[1] + totals[2]; p3.push([s("Grand Total"), null, n(totals[0]), n(totals[1]), n(totals[2]), n(t), f(`MAX(C${x}:E${x})`, Math.max(...totals))]); }
  sheets["PIVOT 3 MONTHS"] = sheetOf(p3, [48, 12, 10, 10, 10, 12, 8]);

  sheets["SKUID,NAME"] = sheetOf([[s("SKUID"), s("Product")], ...map.map((m) => [s(m.sku), s(m.product)])], [32, 60]);

  const p30: (Cell | null)[][] = [[], [], [s("Row Labels"), s("Sum of quantity")]];
  let t30 = 0;
  for (const r of result.pivot30) { t30 += r.qty; p30.push([s(r.label), n(r.qty)]); }
  p30.push([s("(blank)"), null], [s("Grand Total"), n(t30)]);
  sheets["PIVOT 30 days"] = sheetOf(p30, [48, 16]);

  for (const name of SHEET_ORDER) XLSX.utils.book_append_sheet(wb, sheets[name], name);

  // Extra sheets (not in the manual workbook): what the team would otherwise check by eye.
  const um: (Cell | null)[][] = [["SKU", "Channel", "Order lines", "Units", "Title"].map((h) => s(h))];
  for (const u of result.unmapped) um.push([s(u.sku), s(CHANNEL_LABEL[u.channel]), n(u.lines), n(u.qty), s(u.title)]);
  XLSX.utils.book_append_sheet(wb, sheetOf(um, [32, 12, 12, 8, 60]), "UNMAPPED SKUS");

  const checks: (Cell | null)[][] = [
    [s("FC forecast as of"), s(asOf), s("Lookup"), s(result.mode === "excel" ? "Excel (as the manual sheet)" : "Cleaned (hidden characters and edge spaces removed)")],
    [s("3 months"), s(`${result.months[0][0]} to ${result.months[2][1]}`), s("Last 30 days"), s(`${result.last30[0]} to ${result.last30[1]}`)],
    [],
    ["Channel", "Lines (3 months)", "Units (3 months)", "Lines (30 days)", "Units (30 days)"].map((h) => s(h)),
    ...STACK_3M.map((c) => {
      const x = result.channels.find((y) => y.channel === c)!;
      return [s(CHANNEL_LABEL[c]), n(x.lines3m), n(x.qty3m), n(x.lines30), n(x.qty30)];
    }),
    [s("Total"), n(result.allInOne3m.length), n(result.allInOne3m.reduce((a, r) => a + r.qty, 0)), n(result.allInOne30.length), n(result.allInOne30.reduce((a, r) => a + r.qty, 0))],
    [s("#N/A (unmapped)"), n(result.allInOne3m.filter((r) => r.name === NA).length), n(result.allInOne3m.filter((r) => r.name === NA).reduce((a, r) => a + r.qty, 0)),
      n(result.allInOne30.filter((r) => r.name === NA).length), n(result.allInOne30.filter((r) => r.name === NA).reduce((a, r) => a + r.qty, 0))],
    [],
    [s("Products in FORECAST SHEET"), n(result.forecast.length), s("added by step 7"), n(result.forecast.filter((r) => r.added).length)],
  ];
  XLSX.utils.book_append_sheet(wb, sheetOf(checks, [28, 26, 18, 26, 16]), "CHECKS");

  if (modeDiffs) {
    const d: (Cell | null)[][] = [["PRODUCT NAME", "Field", "Excel lookup", "Cleaned lookup"].map((h) => s(h))];
    for (const x of modeDiffs) d.push([s(x.product), s(x.field), x.excel === null ? null : x.excel === NA ? err() : n(x.excel), x.cleaned === null ? null : x.cleaned === NA ? err() : n(x.cleaned)]);
    XLSX.utils.book_append_sheet(wb, sheetOf(d, [48, 12, 14, 16]), "EXCEL VS CLEANED");
  }
  return wb;
}

