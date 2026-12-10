// Pure grand-total and "ACOS & TACOS" sheet rules for the Amazon Historical Analysis report
// (historicalAnalysisReportExport.ts): the Analysis report GRAND TOTAL row, the per-SKU "ACOS & TACOS"
// sheet (one block per window, each closed by a platform total row), the "Calculation audit" rows and
// the totals30 / totals7 the email reads. Kept free of XLSX / Supabase imports so the regression tests
// exercise the same code the workbook uses (see historicalTotalsRules.test.ts).
//
// Grain rules — each metric is summed at the grain where it is a true account total:
//   Spend, Spend with GST, Advertised SKU Units (= Ad Orders), Ad Sales — per campaign x SKU pair. Each
//     pair's figures are its own, so summing the pair rows gives the account total with no repetition.
//   Total Units, Orders, Returns, Total Sales, Net Sales — per SKU. Amazon reports them per SKU, so a SKU
//     advertised by two campaigns repeats them on both rows. They are summed once per SKU.
//   Final — Orders − Returns, unclamped (a return can belong to an earlier order).
//
// Ratios follow the ONE shared rule set (acosTacosRules.ts, user spec 9 Dec 2026):
//   Ad Sales (per pair) = actual ad revenue, else ad orders × selling price (adSalesValue).
//   ACOS  = Σ Spend with Tax ÷ Σ Ad Sales   (overallAcos at total level, never averaged)
//   TACOS = Σ Spend with Tax ÷ Σ Total Sales (overallTacos at total level)
//   CPC   = Spend with GST ÷ Ad Orders; Spend with GST when there are no ad orders.
//   A price fallback (Spend ÷ price) is a per-row ratio only — never added to any Ad Sales / Total Sales
//   figure or total. No cell ever reads "Est.", "Estimated" or "N/A": an uncomputable ratio is blank.

import {
  acos, tacos, overallAcos, overallTacos, adSalesValue, cpc, ratioCell, type Ratio, type AuditRow, spendWithTax, basisLabel,
} from "./acosTacosRules.ts";

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const r2 = (v: number) => Math.round(v * 100) / 100;

export interface GrandPairInput {
  sku: string;
  /** This campaign x SKU pair's own ad spend EXCLUDING GST. */
  spend: number;
  /** This campaign x SKU pair's own Spend with GST (display + CPC only). */
  spendTax: number;
  /** This campaign x SKU pair's own Advertised SKU Units (ad orders). */
  advUnits: number;
  /** This campaign x SKU pair's own ACTUAL ad-attributed sales (₹). */
  adRevenue: number;
  /** The SKU's selling price — used to derive Ad Sales (ad orders × price) when there is no actual revenue. */
  price?: number;
}

export interface GrandSkuInput {
  sku: string;
  /** SKU-grain "Total Units (#)" — counted once per SKU. */
  totalUnits: number;
  /** SKU-grain Orders (units) — counted once per SKU. */
  orderUnits: number;
  /** SKU-grain Returns — counted once per SKU. */
  returns: number;
  /** SKU-grain GROSS order revenue (₹) in the window — counted once per SKU. */
  totalRevenue: number;
  /** The SKU's selling price — values returned units for Net Sales. */
  price?: number;
}

export interface GrandTotals {
  spend: number;
  spendTax: number;
  advUnits: number;
  /** Σ Ad Sales = actual + derived (ad orders × price). */
  adRevenue: number;
  actualAdRevenue: number;
  derivedAdRevenue: number;
  totalUnits: number;
  orderUnits: number;
  returns: number;
  final: number;
  /** Σ gross Total Sales (returns not deducted). */
  totalRevenue: number;
  /** Σ Net Sales = gross − returned units × price. */
  netRevenue: number;
  /** Spend with GST ÷ Advertised SKU Units; Spend with GST when there are no units. */
  cpc: number;
  acos: Ratio;
  tacos: Ratio;
}

/** Derived ad sales for one pair: ad orders × price, only when the pair has no actual ad revenue. */
export function pairDerivedAdSales(adRevenue: number, advUnits: number, price: number | undefined): number {
  return n(adRevenue) > 0 ? 0 : adSalesValue(0, advUnits, price);
}

/** Net Sales = gross Total Sales − returned units × price, the SAME price rule as the Weekly report
 *  (amazonReturnRules.periodFigures): Price = Gross ÷ Orders when the window has orders, else the
 *  fallback (selling) price. No deduction when no price is known (no invented value). */
export function netSalesValue(grossSales: number, returns: number, price: number | undefined, orders?: number): number {
  const o = n(orders);
  const p = o > 0 ? n(grossSales) / o : n(price);
  return n(grossSales) - (p > 0 ? n(returns) * p : 0);
}

/**
 * Account grand totals. `pairs` must hold every campaign x SKU row that is shown on the sheet;
 * `skus` must hold the SKU-grain figures for the SKUs that are shown (one entry per SKU).
 */
export function computeGrandTotals(pairs: GrandPairInput[], skus: GrandSkuInput[]): GrandTotals {
  let spend = 0, spendTax = 0, advUnits = 0, actualAdRevenue = 0, derivedAdRevenue = 0;
  for (const p of pairs) {
    spend += n(p.spend);
    spendTax += n(p.spendTax);
    advUnits += n(p.advUnits);
    actualAdRevenue += n(p.adRevenue);
    derivedAdRevenue += pairDerivedAdSales(p.adRevenue, p.advUnits, p.price);
  }
  let totalUnits = 0, orderUnits = 0, returns = 0, totalRevenue = 0, netRevenue = 0;
  for (const s of skus) {
    totalUnits += n(s.totalUnits);
    orderUnits += n(s.orderUnits);
    returns += n(s.returns);
    totalRevenue += n(s.totalRevenue);
    netRevenue += netSalesValue(s.totalRevenue, s.returns, s.price, s.orderUnits);
  }
  const adRevenue = actualAdRevenue + derivedAdRevenue;
  return {
    spend,
    spendTax,
    advUnits,
    adRevenue,
    actualAdRevenue,
    derivedAdRevenue,
    totalUnits,
    orderUnits,
    returns,
    final: orderUnits - returns,
    totalRevenue,
    netRevenue,
    cpc: cpc(spendTax, advUnits),
    acos: overallAcos(spend, adRevenue),
    tacos: overallTacos(spend, totalRevenue),
  };
}

// ── "ACOS & TACOS" sheet ──────────────────────────────────────────────────────────────────

export const ACOS_TACOS_SHEET_NAME = "ACOS & TACOS";

export const ACOS_TACOS_COLS = [
  "SKU", "ASIN", "Product Name", "Selling Price", "Ad Spend without GST", "Ad Spend with GST", "Ad Orders",
  "Ad Sales", "Total Orders", "Returns", "Final Orders", "Total Sales (gross)", "Net Sales", "CPC", "ACOS", "TACOS",
  "ACOS denominator (Ad Sales used)", "ACOS basis", "TACOS denominator (Total Sales used)", "TACOS basis",
] as const;
/** Column indexes on the ACOS & TACOS sheet. */
export const AT = {
  sku: 0, asin: 1, name: 2, price: 3, spend: 4, spendTax: 5, adOrders: 6, adSales: 7, orders: 8, returns: 9,
  final: 10, totalSales: 11, netSales: 12, cpc: 13, acos: 14, tacos: 15,
  acosDen: 16, acosBasis: 17, tacosDen: 18, tacosBasis: 19,
} as const;

/** One SKU's figures for one window (SKU grain: every campaign advertising it summed). */
export interface AcosTacosWindow {
  /** Ad spend WITHOUT GST. */
  spend: number;
  /** Ad spend WITH GST. */
  spendTax: number;
  /** Advertised SKU Units — the same "ad orders" the Analysis report uses. */
  adOrders: number;
  /** Σ actual ad revenue of the SKU's campaign rows. */
  actualAdSales: number;
  /** Σ derived ad sales (ad orders × price) of the SKU's campaign rows that had no actual revenue. */
  derivedAdSales: number;
  /** Ordered units (not cancelled, standard order ids). */
  orders: number;
  returns: number;
  /** GROSS Total Sales (actual item-price, plus qty × price for blank-price Pending lines). */
  totalSales: number;
  /** The part of totalSales that is ordered qty × selling price (no actual revenue on file). Audit only. */
  derivedTotalSales?: number;
  /** Window's own selling price, when it differs from the SKU's (Flipkart / Meesho / Shopify). */
  price?: number;
}

export interface AcosTacosSkuInput {
  sku: string;
  asin: string;
  name: string;
  /** Selling price (median actual unit price, else listing price); 0 = none on file. */
  price: number;
  w30: AcosTacosWindow;
  w7: AcosTacosWindow;
}

/** Per-SKU ACOS: Spend ÷ (actual + derived ad sales); with neither, the shared fallback (Spend ÷ price). */
export function skuAcos(w: AcosTacosWindow, price: number): Ratio {
  const actual = n(w.actualAdSales);
  const derived = n(w.derivedAdSales);
  const sales = actual + derived;
  // Any derived part (a campaign row with ad orders but no ad revenue) marks the basis as derived.
  if (sales > 0) return { value: spendWithTax(w.spend) / sales, basis: derived > 0 ? "AdOrdersXPrice" : "Actual", denominator: sales };
  return acos({ spend: w.spend, adRevenue: 0, adOrders: w.adOrders, sellingPrice: price });
}

/** Per-SKU TACOS: Spend ÷ gross Total Sales; else orders × price; else Spend ÷ price (shared rule). */
export function skuTacosRatio(w: AcosTacosWindow, price: number): Ratio {
  const total = n(w.totalSales);
  if (n(w.derivedTotalSales) > 0 && total > 0 && n(w.spend) > 0) return { value: spendWithTax(w.spend) / total, basis: "QtyXPrice", denominator: total };
  return tacos({ spend: w.spend, totalRevenue: w.totalSales, orders: w.orders, sellingPrice: price });
}

export interface AcosTacosTotals {
  spend: number;
  spendTax: number;
  adOrders: number;
  adSales: number;
  orders: number;
  returns: number;
  final: number;
  totalSales: number;
  netSales: number;
  cpc: number;
  acos: Ratio;
  tacos: Ratio;
}

export interface AcosTacosSheet {
  aoa: (string | number)[][];
  /** Row indexes (0-based) of the window caption rows. */
  captionRows: number[];
  /** Row indexes of the column-header rows. */
  headerRows: number[];
  /** Row indexes of SKU / unmapped data rows (CPC + Final formulas go here). */
  dataRows: number[];
  /** Row indexes of the platform total rows. */
  totalRows: number[];
  /** Row index of the unmapped SB/SD row in each block, when present. */
  unmappedRows: number[];
  auditRows: AuditRow[];
  totals: { w30: AcosTacosTotals; w7: AcosTacosTotals };
  /** SKU / window pairs whose ACOS or TACOS is blank for lack of a valid selling price. */
  missingPrice: { sku: string; window: string }[];
}

/** Platform wording of the sheet. Defaults = Amazon. */
export interface AcosTacosSheetOptions {
  platform?: string;
  /** Header of the product-id column ("ASIN", "FSN", "Product ID"). */
  idHeader?: string;
  totalLabel?: string;
  unmappedLabel?: string;
  unmappedDescription?: string;
  /** Caption prefix, e.g. "Flipkart — " (Amazon: none). */
  captionPrefix?: string;
  /** Seller's Flipkart / Meesho rule (29 Sep 2026, same as their Weekly reports): per SKU, Final Orders =
   *  max(0, Orders − Returns) and Net Sales = price × that. Amazon leaves Final unclamped (a return can
   *  belong to an earlier order) — the seller's Amazon workbook. */
  floorFinalAtZero?: boolean;
}

/** Returns that come off Net Sales: all of them, or (floored platforms) at most the window's orders. */
export function netReturns(returns: number, orders: number, floorFinalAtZero = false): number {
  return floorFinalAtZero ? Math.min(n(returns), Math.max(0, n(orders))) : n(returns);
}

export const UNMAPPED_SHEET_LABEL = "⚠ Unmapped SB/SD campaigns";
export const PLATFORM_TOTAL_LABEL = "PLATFORM TOTAL (Amazon)";

/**
 * Builds the ACOS & TACOS sheet: a "Last 30 days" block then a "Last 7 days" block, each with one row
 * per SKU, an optional "⚠ Unmapped SB/SD campaigns" row (spend no SKU mapping carries, so the block's Σ
 * spend equals the Analysis report GRAND TOTAL) and a platform total row whose ratios come from the sums.
 */
export function buildAcosTacosSheet(
  skus: AcosTacosSkuInput[],
  unmapped: { w30: AcosTacosWindow; w7: AcosTacosWindow } | null,
  labels: { label30: string; label7: string },
  options: AcosTacosSheetOptions = {},
): AcosTacosSheet {
  const platform = options.platform ?? "Amazon";
  const header = [...ACOS_TACOS_COLS] as string[];
  header[AT.asin] = options.idHeader ?? "ASIN";
  const totalLabel = options.totalLabel ?? PLATFORM_TOTAL_LABEL;
  const unmappedLabel = options.unmappedLabel ?? UNMAPPED_SHEET_LABEL;
  const unmappedDescription = options.unmappedDescription ?? "Spend of SB/SD campaigns with no Campaign → SKU mapping (assign on the Upload page)";
  const missingPrice: { sku: string; window: string }[] = [];
  const aoa: (string | number)[][] = [];
  const captionRows: number[] = [], headerRows: number[] = [], dataRows: number[] = [], totalRows: number[] = [], unmappedRows: number[] = [];
  const auditRows: AuditRow[] = [];
  const totals = {} as { w30: AcosTacosTotals; w7: AcosTacosTotals };

  const blank = (): (string | number)[] => Array(ACOS_TACOS_COLS.length).fill("");

  const block = (key: "w30" | "w7", label: string, windowName: string) => {
    const cap = blank();
    cap[0] = `${options.captionPrefix ?? ""}${label}`;
    captionRows.push(aoa.length);
    aoa.push(cap);
    headerRows.push(aoa.length);
    aoa.push([...header]);
    const t = { spend: 0, spendTax: 0, adOrders: 0, adSales: 0, orders: 0, returns: 0, final: 0, totalSales: 0, netSales: 0 };
    const floor = !!options.floorFinalAtZero;
    for (const s of skus) {
      const w = s[key];
      const price = w.price !== undefined ? n(w.price) : n(s.price);
      const adSales = n(w.actualAdSales) + n(w.derivedAdSales);
      const net = netSalesValue(w.totalSales, netReturns(w.returns, w.orders, floor), price, w.orders);
      const final = floor ? Math.max(0, n(w.orders) - n(w.returns)) : n(w.orders) - n(w.returns);
      const a = skuAcos(w, price);
      const ta = skuTacosRatio(w, price);
      dataRows.push(aoa.length);
      aoa.push([
        s.sku, s.asin, s.name, price > 0 ? r2(price) : "", r2(n(w.spend)), r2(n(w.spendTax)), n(w.adOrders),
        r2(adSales), n(w.orders), n(w.returns), final, r2(n(w.totalSales)), r2(net),
        r2(cpc(w.spendTax, w.adOrders)), ratioCell(a), ratioCell(ta),
        r2(a.denominator ?? 0), basisLabel(a.basis), r2(ta.denominator ?? 0), basisLabel(ta.basis),
      ]);
      auditRows.push({ platform, window: windowName, sku: s.sku, name: s.name, sellingPrice: price, spend: w.spend, adSales, totalSales: w.totalSales, acos: a, tacos: ta });
      if (a.basis === "MissingPrice" || ta.basis === "MissingPrice") missingPrice.push({ sku: s.sku, window: windowName });
      t.spend += n(w.spend); t.spendTax += n(w.spendTax); t.adOrders += n(w.adOrders); t.adSales += adSales;
      t.orders += n(w.orders); t.returns += n(w.returns); t.final += final; t.totalSales += n(w.totalSales); t.netSales += net;
    }
    if (unmapped && (n(unmapped[key].spend) > 0 || n(unmapped[key].spendTax) > 0)) {
      const w = unmapped[key];
      // No SKU, so no price: only ACTUAL ad sales / ad orders the source carries for this spend (Amazon:
      // none — unmapped SB/SD sales are not attributed). Ratios from those sums (Σ spend ÷ 0 → blank).
      const adSales = n(w.actualAdSales);
      const adOrders = n(w.adOrders);
      const a = overallAcos(w.spend, adSales);
      const ta = overallTacos(w.spend, 0);
      unmappedRows.push(aoa.length);
      dataRows.push(aoa.length);
      aoa.push([
        unmappedLabel, "", unmappedDescription, "",
        r2(n(w.spend)), r2(n(w.spendTax)), adOrders, r2(adSales), 0, 0, 0, 0, 0, r2(cpc(w.spendTax, adOrders)), ratioCell(a), ratioCell(ta),
        r2(a.denominator ?? 0), basisLabel(a.basis), r2(ta.denominator ?? 0), basisLabel(ta.basis),
      ]);
      auditRows.push({ platform, window: windowName, sku: unmappedLabel, name: "", sellingPrice: 0, spend: w.spend, adSales, totalSales: 0, acos: a, tacos: ta });
      t.spend += n(w.spend); t.spendTax += n(w.spendTax); t.adOrders += adOrders; t.adSales += adSales;
    }
    const tot: AcosTacosTotals = {
      ...t,
      cpc: cpc(t.spendTax, t.adOrders),
      acos: overallAcos(t.spend, t.adSales),
      tacos: overallTacos(t.spend, t.totalSales),
    };
    totals[key] = tot;
    totalRows.push(aoa.length);
    aoa.push([
      totalLabel, "", "Σ of the rows above; ratios = Σ Spend ÷ Σ Ad Sales and Σ Spend ÷ Σ Total Sales", "",
      r2(tot.spend), r2(tot.spendTax), tot.adOrders, r2(tot.adSales), tot.orders, tot.returns, tot.final,
      r2(tot.totalSales), r2(tot.netSales), r2(tot.cpc), ratioCell(tot.acos), ratioCell(tot.tacos),
      r2(tot.acos.denominator ?? 0), basisLabel(tot.acos.basis), r2(tot.tacos.denominator ?? 0), basisLabel(tot.tacos.basis),
    ]);
    auditRows.push({ platform, window: windowName, sku: totalLabel, name: "", sellingPrice: 0, spend: tot.spend, adSales: tot.adSales, totalSales: tot.totalSales, acos: tot.acos, tacos: tot.tacos });
  };

  block("w30", labels.label30, "Last 30 days");
  aoa.push(blank());
  block("w7", labels.label7, "Last 7 days");
  return { aoa, captionRows, headerRows, dataRows, totalRows, unmappedRows, auditRows, totals, missingPrice };
}

/** True when any cell of an AOA carries a word the 9 Dec 2026 spec bans from user-facing output. */
export function findBannedWords(aoa: unknown[][]): { r: number; c: number; v: string }[] {
  const out: { r: number; c: number; v: string }[] = [];
  const re = /\bEst\.|\bEstimated?\b|\bN\/A\b/i;
  aoa.forEach((row, r) => row.forEach((cell, c) => {
    if (typeof cell === "string" && re.test(cell)) out.push({ r, c, v: cell });
  }));
  return out;
}
