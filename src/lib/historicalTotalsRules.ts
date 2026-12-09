// Pure grand-total rules for the Historical Analysis report (Analysis report GRAND TOTAL row, the
// Key Insights aggregates and the totals30 / totals7 the email reads). Kept free of XLSX / Supabase
// imports so the regression tests can exercise the same code the workbook uses (see
// historicalTotalsRules.test.ts).
//
// Grain rules — each metric is summed at the grain where it is a true account total:
//   Spend, Spend+Tax, Advertised SKU Units, Ad Sales — per campaign x SKU pair. Each pair's figures are
//     its own, so summing the pair rows gives the account total with no repetition.
//   Total Units, Orders, Returns, Total Sales — per SKU. Amazon reports them per SKU, so a SKU advertised
//     by two campaigns repeats them on both rows. They are summed once per SKU, never once per row.
//   Final — Orders − Returns, unclamped (a return can belong to an earlier order; see negativeFinalNote).
//   ACOS / TACOS — the CEO-approved rules in acosTacosRules.ts (9 Dec 2026), from aggregated sums:
//     ACOS  = Σ Spend (ex-GST) ÷ Σ actual Ad Sales          (overallAcos; N/A when Σ Ad Sales is 0)
//     TACOS = Σ Spend (ex-GST) ÷ Σ actual Total Sales       (overallTacos; N/A when Σ Total Sales is 0)
//   Never an average of row percentages, and never a price-based estimate at total level.

import { overallAcos, overallTacos, type Ratio } from "./acosTacosRules.ts";

export interface GrandPairInput {
  sku: string;
  /** This campaign x SKU pair's own ad spend EXCLUDING GST. */
  spend: number;
  /** This campaign x SKU pair's own Spend+Tax (display only). */
  spendTax: number;
  /** This campaign x SKU pair's own Advertised SKU Units. */
  advUnits: number;
  /** This campaign x SKU pair's own actual ad-attributed sales (₹). */
  adRevenue: number;
}

export interface GrandSkuInput {
  sku: string;
  /** SKU-grain "Total Units (#)" — counted once per SKU. */
  totalUnits: number;
  /** SKU-grain Orders (units) — counted once per SKU. */
  orderUnits: number;
  /** SKU-grain Returns — counted once per SKU. */
  returns: number;
  /** SKU-grain actual order revenue (₹) in the window — counted once per SKU. */
  totalRevenue: number;
}

export interface GrandTotals {
  spend: number;
  spendTax: number;
  advUnits: number;
  adRevenue: number;
  totalUnits: number;
  orderUnits: number;
  returns: number;
  final: number;
  totalRevenue: number;
  /** Spend+Tax ÷ Advertised SKU Units (display column, unchanged); null when there are no units. */
  cpc: number | null;
  acos: Ratio;
  tacos: Ratio;
}

/**
 * Account grand totals. `pairs` must hold every campaign x SKU row that is shown on the sheet;
 * `skus` must hold the SKU-grain figures for the SKUs that are shown (one entry per SKU).
 */
export function computeGrandTotals(pairs: GrandPairInput[], skus: GrandSkuInput[]): GrandTotals {
  let spend = 0, spendTax = 0, advUnits = 0, adRevenue = 0;
  for (const p of pairs) {
    spend += p.spend;
    spendTax += p.spendTax;
    advUnits += p.advUnits;
    adRevenue += p.adRevenue;
  }
  let totalUnits = 0, orderUnits = 0, returns = 0, totalRevenue = 0;
  for (const s of skus) {
    totalUnits += s.totalUnits;
    orderUnits += s.orderUnits;
    returns += s.returns;
    totalRevenue += s.totalRevenue;
  }
  return {
    spend,
    spendTax,
    advUnits,
    adRevenue,
    totalUnits,
    orderUnits,
    returns,
    final: orderUnits - returns,
    totalRevenue,
    cpc: advUnits > 0 ? spendTax / advUnits : null,
    acos: overallAcos(spend, adRevenue),
    tacos: overallTacos(spend, totalRevenue),
  };
}
