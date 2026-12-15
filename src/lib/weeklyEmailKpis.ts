// Pure aggregation behind the Weekly Sales reports' KPI block — the workbook's "Sales & Ads Summary"
// sheet AND the weekly mail body (src/pages/api/weekly-report.ts, send-platform-report.ts) are both
// rendered from the WeeklyKpis objects built here, so the mail, the attachment and the dashboard
// download can never show different figures. Kept dependency-free (no XLSX / Supabase) so it can be
// unit tested directly.
//
// Rules (user spec 9 Dec 2026, acosTacosRules.ts):
//   Ad Spend (without GST) = ad-report spend.  Ad Spend (with GST) = × 1.18.
//   Gross Sales = actual order revenue of the week's non-cancelled lines (qty × price only for lines
//   with no revenue).  Net Sales = Gross − returned units × price.
//   ACOS  = Σ spend ÷ Σ ad sales (actual + ad orders × price).  TACOS = Σ spend ÷ Σ GROSS sales.
//   CPC   = spend with GST ÷ ad orders (spend with GST when there are no ad orders).
//   No ad data (Shopify / BARM website): spend ₹0, ACOS / TACOS 0.00%.
// A ratio that cannot be computed reads "—" in the mail and is left blank in the workbook.

import { overallAcos, overallTacos, cpc as cpcRule, ratioText, ratioCell, type Ratio } from "./acosTacosRules.ts";

/** Spend with GST = spend without GST × 1.18 (display + CPC only). */
export const GST_MULTIPLIER = 1.18;

type AdRow = { report_date?: string; spend?: unknown; sales?: unknown; sales_7d?: unknown; sales_14d?: unknown; units_7d?: unknown };

/** Week totals across Sponsored Products, Brands and Display. Every ad-report row is ONE day's
 *  figures — sales_7d / sales_14d are the attributed sales for that day's clicks, not a rolling
 *  total — so spend and sales are both summed over every day in [start, end]. `spSpendDivisor` is the
 *  orphan-campaign spend share applied to each SP row (1 = plain sum). Ad orders = SP units_7d (Brand /
 *  Display carry no SKU-level units — the Historical report's rule). SD rows built from the daily upload
 *  carry their sales as `sales`, so `sales_14d` falls back to it. */
export function weekAdKpis(
  spRows: AdRow[], sbRows: AdRow[], sdRows: AdRow[], start: string, end: string,
  spSpendDivisor: (r: AdRow) => number = () => 1
): { spend: number; adSales: number; adOrders: number } {
  const n = (v: unknown) => Number(v) || 0;
  const inRange = (r: AdRow) => !!r.report_date && r.report_date >= start && r.report_date <= end;
  const sp = spRows.filter(inRange), sb = sbRows.filter(inRange), sd = sdRows.filter(inRange);
  const spend =
    sp.reduce((s, r) => s + n(r.spend) / spSpendDivisor(r), 0) +
    sb.reduce((s, r) => s + n(r.spend), 0) +
    sd.reduce((s, r) => s + n(r.spend), 0);
  const adSales =
    sp.reduce((s, r) => s + n(r.sales_7d), 0) +
    sb.reduce((s, r) => s + n(r.sales), 0) +
    sd.reduce((s, r) => s + n(r.sales_14d ?? r.sales), 0);
  const adOrders = sp.reduce((s, r) => s + n(r.units_7d), 0);
  return { spend, adSales, adOrders };
}

export const roasOf = (a: { spend: number; adSales: number }) => (a.spend > 0 ? a.adSales / (a.spend * GST_MULTIPLIER) : 0);
export const acosPctOf = (a: { spend: number; adSales: number }) => (a.adSales > 0 ? ((a.spend * GST_MULTIPLIER) / a.adSales) * 100 : 0);

type PeriodStat = { orders: number; totalSales: number };
export type ProductPeriods = { sku: string; name: string; category: string; periods: Record<string, PeriodStat | undefined> };

/** One week's per-product figures from the workbook's own rows: sales is the workbook's Net Sales
 *  (after returns), units its Orders. */
export function productMapForPeriod(products: ProductPeriods[], label: string): Map<string, { name: string; sku: string; category: string; sales: number; units: number }> {
  const out = new Map<string, { name: string; sku: string; category: string; sales: number; units: number }>();
  for (const p of products) {
    const s = p.periods[label];
    if (!s) continue;
    out.set(p.sku, { name: p.name, sku: p.sku, category: p.category, sales: s.totalSales, units: s.orders });
  }
  return out;
}

// ── Platform KPIs for one week ────────────────────────────────────────────────────────────

export interface WeeklyKpiInput {
  /** Units ordered (non-cancelled). */
  units: number;
  /** Returned units counted against the week (all channels, de-duplicated, capped). */
  allReturns: number;
  /** Genuine customer returns (courier RTO excluded), when the channel separates them. */
  customerReturns?: number;
  /** False when the channel has no returns data (Shopify, BARM website). */
  returnsTracked: boolean;
  /** Gross Sales: order revenue before returns. */
  grossSales: number;
  /** Net Sales: Gross − returned units × price. */
  netSales: number;
  /** False when the platform has no ad data at all (Shopify, BARM website): spend 0, ratios 0.00%. */
  hasAds: boolean;
  /** Ad spend WITHOUT GST. */
  spend: number;
  /** Σ ad sales: actual ad revenue + derived (ad orders × price). Never price fallbacks. */
  adSales: number;
  /** Ad-attributed orders (units). */
  adOrders: number;
}

export interface WeeklyKpis extends WeeklyKpiInput {
  /** Ad spend WITH GST (× 1.18). */
  spendInclGst: number;
  /** Spend with GST ÷ ad orders (spend with GST when 0 ad orders). */
  cpc: number;
  acos: Ratio;
  tacos: Ratio;
  /** Ad sales ÷ Spend with Tax (spend × 1.18); 0 with no spend. */
  roas: number;
}

const num = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

export function weeklyKpis(i: WeeklyKpiInput): WeeklyKpis {
  const spend = i.hasAds ? num(i.spend) : 0;
  const adSales = i.hasAds ? num(i.adSales) : 0;
  const adOrders = i.hasAds ? num(i.adOrders) : 0;
  const spendInclGst = spend * GST_MULTIPLIER;
  return {
    ...i,
    units: num(i.units),
    allReturns: num(i.allReturns),
    grossSales: num(i.grossSales),
    netSales: num(i.netSales),
    spend,
    adSales,
    adOrders,
    spendInclGst,
    cpc: cpcRule(spendInclGst, adOrders),
    acos: overallAcos(spend, adSales),
    tacos: overallTacos(spend, num(i.grossSales)),
    // ROAS = Ad Sales ÷ Spend with Tax (spend × 1.18), the same GST-inclusive basis as ACOS / TACOS / CPC (acosTacosRules.roas).
    roas: spendInclGst > 0 ? adSales / spendInclGst : 0,
  };
}

export interface WeeklyKpiPair {
  last: WeeklyKpis;
  now: WeeklyKpis;
}

const pctChange = (last: number, now: number) => (!last ? (now > 0 ? 100 : 0) : ((now - last) / last) * 100);
const ratioDelta = (x: Ratio, y: Ratio) => (x.value == null || y.value == null ? NaN : pctChange(x.value, y.value));

export interface CompareRow {
  label: string;
  lastStr: string;
  thisStr: string;
  deltaPct: number;
  goodUp: boolean;
}

const inr = (v: number, digits = 0) =>
  "₹" + new Intl.NumberFormat("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(digits ? v || 0 : Math.round(v || 0));

/** The mail's metric table (send-email.ts "weeklyReport"), from the same WeeklyKpis the workbook's
 *  Sales & Ads Summary sheet shows. Every platform gets Ad Spend (without / with GST), Ad Sales, CPC,
 *  ACOS and TACOS; a platform with no ad data shows ₹0 and 0.00%. */
export function weeklyCompareRows(k: WeeklyKpiPair, opts: { money?: (v: number) => string } = {}): CompareRow[] {
  const money = opts.money ?? ((v: number) => inr(v));
  const { last: L, now: T } = k;
  const returnsStr = (x: WeeklyKpis) => (x.customerReturns !== undefined ? `${x.allReturns} (${x.customerReturns} customer)` : String(x.allReturns));
  return [
    { label: "Gross Sales (before returns)", lastStr: money(L.grossSales), thisStr: money(T.grossSales), deltaPct: pctChange(L.grossSales, T.grossSales), goodUp: true },
    { label: "Net Sales (after returns)", lastStr: money(L.netSales), thisStr: money(T.netSales), deltaPct: pctChange(L.netSales, T.netSales), goodUp: true },
    { label: "Units Ordered", lastStr: String(L.units), thisStr: String(T.units), deltaPct: pctChange(L.units, T.units), goodUp: true },
    T.returnsTracked
      ? { label: "Returns (units)", lastStr: returnsStr(L), thisStr: returnsStr(T), deltaPct: pctChange(L.allReturns, T.allReturns), goodUp: false }
      : { label: "Returns", lastStr: "Not tracked", thisStr: "Not tracked", deltaPct: NaN, goodUp: false },
    { label: "Ad Spend (without GST)", lastStr: money(L.spend), thisStr: money(T.spend), deltaPct: pctChange(L.spend, T.spend), goodUp: false },
    { label: "Ad Spend (with GST)", lastStr: money(L.spendInclGst), thisStr: money(T.spendInclGst), deltaPct: pctChange(L.spendInclGst, T.spendInclGst), goodUp: false },
    { label: "Ad Sales", lastStr: money(L.adSales), thisStr: money(T.adSales), deltaPct: pctChange(L.adSales, T.adSales), goodUp: true },
    { label: "Ad Orders", lastStr: String(Math.round(L.adOrders)), thisStr: String(Math.round(T.adOrders)), deltaPct: pctChange(L.adOrders, T.adOrders), goodUp: true },
    { label: "CPC (spend with GST ÷ ad orders)", lastStr: inr(L.cpc, 2), thisStr: inr(T.cpc, 2), deltaPct: pctChange(L.cpc, T.cpc), goodUp: false },
    { label: "ACOS (spend ÷ ad sales)", lastStr: ratioText(L.acos), thisStr: ratioText(T.acos), deltaPct: ratioDelta(L.acos, T.acos), goodUp: false },
    { label: "TACOS (spend ÷ gross sales)", lastStr: ratioText(L.tacos), thisStr: ratioText(T.tacos), deltaPct: ratioDelta(L.tacos, T.tacos), goodUp: false },
    { label: "ROAS", lastStr: L.roas.toFixed(2) + "x", thisStr: T.roas.toFixed(2) + "x", deltaPct: pctChange(L.roas, T.roas), goodUp: true },
  ];
}

export type KpiCellFormat = "money" | "int" | "pct" | "text";

/** Rows of the workbook's "Sales & Ads Summary" sheet (header first), with a format per row. Ratio
 *  cells are numeric fractions (format 0.00%), blank only when uncomputable. */
export function weeklyKpiSheetRows(lastLabel: string, thisLabel: string, k: WeeklyKpiPair): { aoa: (string | number)[][]; formats: KpiCellFormat[] } {
  const { last: L, now: T } = k;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const change = (a: number, b: number): number | "" => (a ? Math.round(((b - a) / a) * 10000) / 10000 : "");
  const ratioChange = (a: Ratio, b: Ratio): number | "" => (a.value == null || b.value == null ? "" : change(a.value, b.value));
  const aoa: (string | number)[][] = [["Metric", `Last week (${lastLabel})`, `This week (${thisLabel})`, "Change %"]];
  const formats: KpiCellFormat[] = ["text"];
  const push = (label: string, a: number | string, b: number | string, c: number | "", f: KpiCellFormat) => {
    aoa.push([label, a, b, c]);
    formats.push(f);
  };
  push("Gross Sales (order value before returns)", r2(L.grossSales), r2(T.grossSales), change(L.grossSales, T.grossSales), "money");
  push("Net Sales (Gross − returned units × price)", r2(L.netSales), r2(T.netSales), change(L.netSales, T.netSales), "money");
  push("Units Ordered", L.units, T.units, change(L.units, T.units), "int");
  if (T.returnsTracked) {
    push("Returns (units)", L.allReturns, T.allReturns, change(L.allReturns, T.allReturns), "int");
    if (T.customerReturns !== undefined) push("Customer Returns (units)", L.customerReturns ?? 0, T.customerReturns ?? 0, change(L.customerReturns ?? 0, T.customerReturns ?? 0), "int");
  } else {
    push("Returns (units)", "Not tracked", "Not tracked", "", "text");
  }
  push("Ad Spend (without GST)", r2(L.spend), r2(T.spend), change(L.spend, T.spend), "money");
  push("Ad Spend (with GST, × 1.18)", r2(L.spendInclGst), r2(T.spendInclGst), change(L.spendInclGst, T.spendInclGst), "money");
  push("Ad Sales", r2(L.adSales), r2(T.adSales), change(L.adSales, T.adSales), "money");
  push("Ad Orders", L.adOrders, T.adOrders, change(L.adOrders, T.adOrders), "int");
  push("CPC (spend with GST ÷ ad orders)", r2(L.cpc), r2(T.cpc), change(L.cpc, T.cpc), "money");
  push("ACOS (Spend with Tax ÷ ad sales)", ratioCell(L.acos), ratioCell(T.acos), ratioChange(L.acos, T.acos), "pct");
  push("TACOS (Spend with Tax ÷ gross sales)", ratioCell(L.tacos), ratioCell(T.tacos), ratioChange(L.tacos, T.tacos), "pct");
  push("ROAS (ad sales ÷ spend with Tax)", r2(L.roas), r2(T.roas), change(L.roas, T.roas), "text");
  return { aoa, formats };
}

/** Week totals of a weekly product list (per-SKU PeriodStats) — the sales half of WeeklyKpiInput. */
export function weekSalesTotals(
  rows: { periods: Record<string, { orders: number; allReturns: number; returns: number; totalSales: number; grossSales?: number; price: number } | undefined> }[],
  label: string,
): { units: number; allReturns: number; customerReturns: number; grossSales: number; netSales: number } {
  const t = { units: 0, allReturns: 0, customerReturns: 0, grossSales: 0, netSales: 0 };
  for (const p of rows) {
    const s = p.periods[label];
    if (!s) continue;
    t.units += num(s.orders);
    t.allReturns += num(s.allReturns);
    t.customerReturns += num(s.returns);
    t.grossSales += typeof s.grossSales === "number" ? s.grossSales : num(s.price) * num(s.orders);
    t.netSales += num(s.totalSales);
  }
  return t;
}
