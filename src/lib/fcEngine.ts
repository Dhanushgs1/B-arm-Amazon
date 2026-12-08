// FC Forecast calculation engine (2026-12-08). One engine for the page, the xlsx download and the
// reconciliation against the client's manual workbook ("FC_forecast_sheet_on 18.11.2026.xlsx").
//
// It does, in order, exactly what the workbook's HOW TO DO tab tells the team to do by hand:
//   1. five channel sales lists (3 months, and last 30 days)          -> NON-FBA SALES, FLIPKART SALES, ...
//   2. stack them one below the other                                  -> ALL IN ONE / ALL IN ONE(30days)
//   3. NAME = VLOOKUP(sku, 'SKUID,NAME'!A:B, 2, 0)                     -> column F
//   4. pivot: rows = NAME, columns = calendar month, sum of quantity   -> PIVOT 3 MONTHS (+ G = MAX(C:E))
//   5. pivot: rows = NAME, sum of quantity                             -> PIVOT 30 days
//   6. FORECAST SHEET per product in the product list:
//        B = VLOOKUP(A, 'PIVOT 3 MONTHS'!A:G, 7, 0)          (#N/A when the product is not in the pivot)
//        C = IFNA(VLOOKUP(A, 'PIVOT 30 days'!A:B, 2, FALSE), 0)
//        D = MAX(B, C)
//        E = MAX(ROUND(D * 1.5, 0), 5)
//
// Two lookup modes, never mixed silently:
//   "excel"   — Excel's own behaviour, verified on all 35,988 workbook rows: VLOOKUP exact match is
//               case-insensitive, takes the FIRST matching row, and does NOT trim spaces or strip hidden
//               characters. Product names are compared the same way.
//   "cleaned" — the same, after removing hidden characters (U+200B–U+200F, U+202A–U+202E, U+2060, U+FEFF)
//               and leading/trailing spaces from SKUs and product names. Shown next to "excel", never instead.

export type FcChannel = "amazon" | "flipkart" | "meesho" | "website" | "sellerflex";
export type FcRange = [string, string]; // inclusive YYYY-MM-DD
export type LookupMode = "excel" | "cleaned";

export const NA = "#N/A" as const;
export type NA = typeof NA;

/** One sold order line, as the channel's report gives it. */
export interface FcLine { date: string; channel: FcChannel; sku: string | null; title: string | null; qty: number }
/** One row of 'SKUID,NAME', in sheet order (duplicates kept: VLOOKUP uses the first). */
export interface FcMapRow { sku: string | null; product: string | null }

export interface FcEngineInput {
  lines: FcLine[];
  /** Separate 30-day lists, as the workbook keeps them; when left out, `lines` is used for both windows. */
  lines30?: FcLine[];
  map: FcMapRow[];
  /** FORECAST SHEET column A, in order. */
  products: string[];
  /** The three calendar months, oldest first (the pivot's month columns). */
  months: [FcRange, FcRange, FcRange];
  last30: FcRange;
  mode: LookupMode;
  /** HOW TO DO step 7: "make sure every product in the pivots is listed in column A". */
  addMissingProducts: boolean;
}

/** ALL IN ONE row: Date | fulfillment-channel | product-name | sku | quantity | NAME */
export interface FcAllInOneRow { date: string; label: string; title: string | null; sku: string | null; qty: number; name: string; channel: FcChannel }
export interface FcPivot3Row { label: string; months: [number | null, number | null, number | null]; total: number; max: number }
export interface FcPivot30Row { label: string; qty: number }
export interface FcForecastRow {
  product: string;
  months: [number, number, number]; // oldest first, 0 when not sold
  peak: number | NA;                // B
  last30: number;                   // C
  max: number | NA;                 // D
  minStock: number | NA;            // E
  channels: Record<FcChannel, number>; // last 30 days by channel
  added: boolean;                   // true = not in the product list, added by step 7
}
export interface FcUnmappedRow { sku: string; channel: FcChannel; lines: number; qty: number; title: string | null }
export interface FcChannelStage { channel: FcChannel; lines3m: number; qty3m: number; lines30: number; qty30: number }
export interface FcEngineResult {
  mode: LookupMode;
  months: [FcRange, FcRange, FcRange];
  monthLabels: [string, string, string];
  last30: FcRange;
  allInOne3m: FcAllInOneRow[];
  allInOne30: FcAllInOneRow[];
  pivot3: FcPivot3Row[];
  pivot30: FcPivot30Row[];
  forecast: FcForecastRow[];
  unmapped: FcUnmappedRow[];
  channels: FcChannelStage[];
}

export const FC_CHANNEL_ORDER: FcChannel[] = ["amazon", "flipkart", "meesho", "website", "sellerflex"];
/** Stacking order of ALL IN ONE and ALL IN ONE(30days) in the workbook (checked row by row). */
export const STACK_3M: FcChannel[] = ["amazon", "flipkart", "meesho", "website", "sellerflex"];
export const STACK_30: FcChannel[] = ["flipkart", "amazon", "meesho", "website", "sellerflex"];
/** Column B ("fulfillment-channel") values the team uses in ALL IN ONE. */
export const CHANNEL_LABEL: Record<FcChannel, string> = {
  amazon: "Merchant", flipkart: "NON_FBF", meesho: "MEESHO", website: "B Arm", sellerflex: "Amazon",
};

const HIDDEN = /[​-‏‪-‮⁠﻿]/g;
/** Text as the "cleaned" mode compares it (case is ignored separately, as Excel does). */
export const cleanText = (s: string) => s.replace(HIDDEN, "").trim();
const lookupKey = (s: string, mode: LookupMode) => (mode === "excel" ? s : cleanText(s)).toLowerCase();

/** Excel ROUND(x, 0): halves go away from zero. */
export const excelRound = (x: number) => Math.sign(x) * Math.round(Math.abs(x) + 1e-9);
export const minStockOf = (max: number) => Math.max(excelRound(max * 1.5), 5);

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const monthAbbr = (r: FcRange) => MONTH_ABBR[Number(r[0].slice(5, 7)) - 1];
const inRange = (d: string, [a, b]: FcRange) => d >= a && d <= b;

/** VLOOKUP(sku, 'SKUID,NAME'!A:B, 2, 0) as a function: first match wins; blank product gives 0. */
export function buildLookup(map: FcMapRow[], mode: LookupMode): (sku: string | null) => string {
  const first = new Map<string, string>();
  for (const r of map) {
    if (r.sku === null || r.sku === undefined || String(r.sku) === "") continue;
    const k = lookupKey(String(r.sku), mode);
    if (k === "" || first.has(k)) continue;
    const p = r.product === null || r.product === undefined || String(r.product) === "" ? "0" : String(r.product);
    first.set(k, mode === "excel" ? p : cleanText(p));
  }
  return (sku) => {
    if (sku === null || sku === undefined || String(sku) === "") return NA;
    return first.get(lookupKey(String(sku), mode)) ?? NA;
  };
}

function stack(lines: FcLine[], order: FcChannel[], range: FcRange, lookup: (s: string | null) => string): FcAllInOneRow[] {
  const out: FcAllInOneRow[] = [];
  for (const ch of order) {
    // Pasted order is kept, as in the workbook (its B Arm and Seller Flex tabs are not in date order).
    for (const l of lines) if (l.channel === ch && inRange(l.date, range)) out.push({ date: l.date, label: CHANNEL_LABEL[ch], title: l.title, sku: l.sku, qty: l.qty, name: lookup(l.sku), channel: ch });
  }
  return out;
}

/** Pivot items are case-insensitive (Excel); the label shown is the first spelling met. */
const itemKey = (s: string) => s.toLowerCase();
const collator = new Intl.Collator("en", { sensitivity: "base", numeric: false });
const pivotOrder = (a: string, b: string) => {
  const rank = (s: string) => (s === NA ? 1 : 0);
  return rank(a) - rank(b) || collator.compare(a, b);
};

export function runFcEngine(input: FcEngineInput): FcEngineResult {
  const { lines, map, months, last30, mode } = input;
  const lookup = buildLookup(map, mode);
  const span: FcRange = [months[0][0], months[2][1]];
  const allInOne3m = stack(lines, STACK_3M, span, lookup);
  const allInOne30 = stack(input.lines30 ?? lines, STACK_30, last30, lookup);

  // PIVOT 3 MONTHS
  const p3 = new Map<string, FcPivot3Row>();
  for (const r of allInOne3m) {
    const k = itemKey(r.name);
    let row = p3.get(k);
    if (!row) { row = { label: r.name, months: [null, null, null], total: 0, max: 0 }; p3.set(k, row); }
    const m = months.findIndex((mr) => inRange(r.date, mr));
    row.months[m] = (row.months[m] ?? 0) + r.qty;
    row.total += r.qty;
  }
  for (const row of p3.values()) row.max = Math.max(0, ...row.months.map((v) => v ?? 0)); // =MAX(C:E), empty = 0
  const pivot3 = [...p3.values()].sort((a, b) => pivotOrder(a.label, b.label));

  // PIVOT 30 days
  const p30 = new Map<string, FcPivot30Row>();
  const ch30 = new Map<string, Record<FcChannel, number>>();
  for (const r of allInOne30) {
    const k = itemKey(r.name);
    const row = p30.get(k) ?? { label: r.name, qty: 0 };
    row.qty += r.qty;
    p30.set(k, row);
    const c = ch30.get(k) ?? { amazon: 0, flipkart: 0, meesho: 0, website: 0, sellerflex: 0 };
    c[r.channel] += r.qty;
    ch30.set(k, c);
  }
  const pivot30 = [...p30.values()].sort((a, b) => pivotOrder(a.label, b.label));

  // FORECAST SHEET: VLOOKUP of column A into the pivots (case-insensitive, exact; "cleaned" also trims).
  const productKey = (s: string) => lookupKey(s, mode);
  const p3ByProduct = new Map<string, FcPivot3Row>();
  for (const r of pivot3) if (!p3ByProduct.has(productKey(r.label))) p3ByProduct.set(productKey(r.label), r);
  const p30ByProduct = new Map<string, FcPivot30Row>();
  for (const r of pivot30) if (!p30ByProduct.has(productKey(r.label))) p30ByProduct.set(productKey(r.label), r);
  const chByProduct = new Map<string, Record<FcChannel, number>>();
  for (const [k, v] of ch30) chByProduct.set(productKey(p30.get(k)!.label), v);

  const list = input.products.map((p) => ({ product: mode === "excel" ? p : cleanText(p), added: false }));
  if (input.addMissingProducts) {
    const have = new Set(list.map((x) => productKey(x.product)));
    const extra = [...pivot3, ...pivot30].map((r) => r.label)
      .filter((l) => l !== NA && l !== "0" && !have.has(productKey(l)))
      .filter((l, i, a) => a.findIndex((x) => productKey(x) === productKey(l)) === i)
      .sort(collator.compare);
    list.push(...extra.map((product) => ({ product, added: true })));
  }

  const forecast: FcForecastRow[] = list.map(({ product, added }) => {
    const k = productKey(product);
    const r3 = p3ByProduct.get(k);
    const peak: number | NA = r3 ? r3.max : NA;
    const l30 = p30ByProduct.get(k)?.qty ?? 0;
    const max: number | NA = peak === NA ? NA : Math.max(peak, l30);
    return {
      product,
      months: (r3 ? r3.months.map((v) => v ?? 0) : [0, 0, 0]) as [number, number, number],
      peak, last30: l30, max,
      minStock: max === NA ? NA : minStockOf(max),
      channels: chByProduct.get(k) ?? { amazon: 0, flipkart: 0, meesho: 0, website: 0, sellerflex: 0 },
      added,
    };
  });

  // #N/A lines of both windows (a line in both windows is counted once).
  const um = new Map<string, FcUnmappedRow>();
  const addUm = (r: FcAllInOneRow) => {
    const k = `${r.channel}|${(r.sku ?? "").toLowerCase()}`;
    const u = um.get(k) ?? { sku: r.sku ?? "", channel: r.channel, lines: 0, qty: 0, title: r.title };
    u.lines += 1; u.qty += r.qty;
    um.set(k, u);
  };
  for (const r of allInOne3m) if (r.name === NA) addUm(r);
  for (const r of allInOne30) if (r.name === NA && !inRange(r.date, span)) addUm(r);
  const unmapped = [...um.values()].sort((a, b) => b.qty - a.qty || a.sku.localeCompare(b.sku));

  const channels: FcChannelStage[] = FC_CHANNEL_ORDER.map((channel) => {
    const a = allInOne3m.filter((r) => r.channel === channel);
    const b = allInOne30.filter((r) => r.channel === channel);
    return { channel, lines3m: a.length, qty3m: a.reduce((s, r) => s + r.qty, 0), lines30: b.length, qty30: b.reduce((s, r) => s + r.qty, 0) };
  });

  return {
    mode, months, last30,
    monthLabels: months.map(monthAbbr) as [string, string, string],
    allInOne3m, allInOne30, pivot3, pivot30, forecast, unmapped, channels,
  };
}

/** Product-level differences between an "excel" and a "cleaned" run of the same data. */
export interface FcModeDiff { product: string; field: "peak" | "last30" | "max" | "minStock" | "missing"; excel: number | NA | null; cleaned: number | NA | null }
export function compareModes(excel: FcEngineResult, cleaned: FcEngineResult): FcModeDiff[] {
  const key = (s: string) => cleanText(s).toLowerCase();
  const e = new Map(excel.forecast.map((r) => [key(r.product), r]));
  const c = new Map(cleaned.forecast.map((r) => [key(r.product), r]));
  const out: FcModeDiff[] = [];
  for (const [k, cr] of c) {
    const er = e.get(k);
    if (!er) { out.push({ product: cr.product, field: "missing", excel: null, cleaned: cr.minStock }); continue; }
    for (const f of ["peak", "last30", "max", "minStock"] as const) if (er[f] !== cr[f]) out.push({ product: cr.product, field: f, excel: er[f], cleaned: cr[f] });
  }
  for (const [k, er] of e) if (!c.has(k)) out.push({ product: er.product, field: "missing", excel: er.minStock, cleaned: null });
  return out;
}
