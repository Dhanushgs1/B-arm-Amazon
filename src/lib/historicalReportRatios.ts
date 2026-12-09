// Per-platform glue between the Historical 7/30 Days reports (flipkartHistoricalReportExport.ts,
// channelHistoricalReportExport.ts) and the ONE ACOS / TACOS rule set (acosTacosRules.ts). Every
// ratio here is computed by acosTacosRules — this file only decides, per platform, which figures
// are real and which are estimates, so the reports and the unit tests share one definition.
//
// Spend is always ad spend EXCLUDING GST. Spend+Tax is display-only and never divides anything.
// Pure — no XLSX / Supabase imports — so node --test can import it directly.

import { acos, tacos, overallAcos, overallTacos, ratioJson, type AcosBasis, type Ratio, type RatioJson } from "./acosTacosRules.ts";

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** TACOS over a revenue figure that is itself an estimate (e.g. price × units): same value, labelled Estimated. */
export function estimatedTacos(spend: number, estimatedRevenue: number): Ratio {
  const r = tacos(spend, estimatedRevenue);
  return r.value === null ? r : { value: r.value, basis: "Estimated" };
}

// ── Flipkart ──────────────────────────────────────────────────────────────────────────────
// Ad revenue: the ads (FSN) export's "Total Revenue (Rs.)" — actual.
// Total sales: Flipkart's order report has no prices, and no order-revenue table covers the window
// (MIS / earn-more stop earlier), so total sales = listing Price × net units (Orders − Returns,
// floored at 0) — an ESTIMATE, and TACOS over it is labelled Estimated.

export interface FlipkartWindowInput {
  /** Ad spend ex-GST. */
  spend: number;
  /** FSN export Total Revenue (₹), actual. */
  adRevenue: number;
  /** Listing price (or realised ASP fallback); 0 = unknown. */
  price: number;
  /** Net units for TACOS (Orders − Returns). */
  netUnits: number;
  /** Order data stops before the window end (freshness rule above): TACOS is N/A. */
  salesIncomplete?: boolean;
}
export interface FlipkartWindowRatios {
  acos: Ratio;
  tacos: Ratio;
  /** Estimated total sales = price × max(0, net units); 0 when the price is unknown. */
  totalSalesEst: number;
}
// Freshness rule (9 Dec 2026): when the order data stops before the window ends, Total Sales covers fewer
// days than Spend, so TACOS would read too high. It is shown as N/A instead (the report notes say which
// days are missing) — never a silently inflated percentage. ACOS is unaffected: its ad revenue comes
// from the same ad export as the spend.
const NA_R: Ratio = { value: null, basis: "N/A" };
export function flipkartWindowRatios(i: FlipkartWindowInput): FlipkartWindowRatios {
  const price = n(i.price);
  const totalSalesEst = price > 0 ? price * Math.max(0, n(i.netUnits)) : 0;
  return {
    acos: acos({ spend: i.spend, adRevenue: i.adRevenue, sellingPrice: price }),
    tacos: i.salesIncomplete ? NA_R : estimatedTacos(i.spend, totalSalesEst),
    totalSalesEst,
  };
}

// ── Meesho ────────────────────────────────────────────────────────────────────────────────
// Ad revenue: the Meesho ad export has Spend and "Orders by ad" but no ₹ revenue, so ACOS is
// always an estimate: Spend ÷ (ad orders × price), or Spend ÷ price when there are no ad orders.
// Total sales: Σ Quantity × Supplier Listed Price of the window's non-cancelled order lines —
// real order values (gross, before returns), so TACOS is Actual.

export interface MeeshoWindowInput {
  spend: number;
  adOrders: number;
  price: number;
  /** Actual order value of the window (₹). */
  totalRevenue: number;
  /** Order data stops before the window end (freshness rule above): TACOS is N/A. */
  salesIncomplete?: boolean;
}
export interface MeeshoWindowRatios {
  acos: Ratio;
  tacos: Ratio;
  /** Estimated ad sales = ad orders × price (0 when no ad orders or no price). */
  adSalesEst: number;
}
export function meeshoWindowRatios(i: MeeshoWindowInput): MeeshoWindowRatios {
  const price = n(i.price);
  const orders = n(i.adOrders);
  return {
    acos: acos({ spend: i.spend, adRevenue: 0, sellingPrice: price, adOrders: orders }),
    tacos: i.salesIncomplete ? NA_R : tacos(i.spend, i.totalRevenue),
    adSalesEst: price > 0 && orders > 0 ? orders * price : 0,
  };
}

// ── Totals (GRAND TOTAL rows + mail summary) ───────────────────────────────────────────────

export interface HistoricalTotalsInput {
  spend: number;
  spendTax: number;
  /** Σ actual ad revenue (0 where the platform reports none). */
  adRevenue: number;
  /** Σ estimated ad revenue — only for platforms without ₹ ad revenue (Meesho: ad orders × price). */
  estAdRevenue?: number;
  /** Σ total sales revenue. */
  totalRevenue: number;
  /** True when totalRevenue is an estimate (Flipkart price × units). */
  totalRevenueEstimated?: boolean;
  /** No ad spend data for this platform at all (Shopify): both ratios N/A. */
  noAds?: boolean;
  /** Order data stops before the window end (freshness rule above): TACOS is N/A. */
  salesIncomplete?: boolean;
}
export interface HistoricalTotals {
  spend: number;
  spendTax: number;
  adRevenue: number;
  estAdRevenue: number;
  totalRevenue: number;
  totalRevenueBasis: "Actual" | "Estimated";
  acos: RatioJson;
  tacos: RatioJson;
  /** Set when TACOS is N/A because the order data stops before the window end. */
  salesIncomplete?: boolean;
}
const NA_JSON: RatioJson = { value: null, basis: "N/A" };
const r2 = (v: number) => Math.round(v * 100) / 100;

/** Overall ratios from sums: ACOS = Σspend ÷ Σad revenue, TACOS = Σspend ÷ Σtotal revenue. Never averages. */
export function historicalTotals(i: HistoricalTotalsInput): { acos: Ratio; tacos: Ratio; json: HistoricalTotals } {
  const spend = n(i.spend);
  const acosR: Ratio = i.noAds ? { value: null, basis: "N/A" } : overallAcos(spend, n(i.adRevenue), n(i.estAdRevenue));
  let tacosR: Ratio = i.noAds || i.salesIncomplete ? { value: null, basis: "N/A" } : overallTacos(spend, n(i.totalRevenue));
  if (tacosR.value !== null && i.totalRevenueEstimated) tacosR = { value: tacosR.value, basis: "Estimated" };
  return {
    acos: acosR,
    tacos: tacosR,
    json: {
      spend: r2(spend),
      spendTax: r2(n(i.spendTax)),
      adRevenue: r2(n(i.adRevenue)),
      estAdRevenue: r2(n(i.estAdRevenue)),
      totalRevenue: r2(n(i.totalRevenue)),
      totalRevenueBasis: i.totalRevenueEstimated ? "Estimated" : "Actual",
      acos: i.noAds ? NA_JSON : ratioJson(acosR),
      tacos: i.noAds ? NA_JSON : ratioJson(tacosR),
      ...(i.salesIncomplete ? { salesIncomplete: true } : {}),
    },
  };
}

// ── Worst-ACOS list for the mail ───────────────────────────────────────────────────────────

export interface WorstAcosCandidate {
  sku: string;
  name: string;
  spend: number;
  spendTax: number;
  acos: Ratio;
}
export interface WorstAcosEntry {
  sku: string;
  name: string;
  /** Ad spend ex-GST. */
  spend: number;
  /** Spend incl. GST (display). */
  spendTax: number;
  /** Fraction (0.25 = 25%); never null in this list (N/A rows are left out). */
  acos: number;
  acosBasis: AcosBasis;
}
/** Highest ACOS first, over rows with spendTax above minSpendTax; N/A ratios are skipped. */
export function worstAcos(rows: WorstAcosCandidate[], minSpendTax = 500, limit = 5): WorstAcosEntry[] {
  return rows
    .filter((r) => r.spendTax > minSpendTax && r.acos.value !== null)
    .map((r) => ({
      sku: r.sku,
      name: r.name,
      spend: r2(r.spend),
      spendTax: r2(r.spendTax),
      acos: Math.round((r.acos.value as number) * 10000) / 10000,
      acosBasis: r.acos.basis,
    }))
    .sort((a, b) => b.acos - a.acos)
    .slice(0, limit);
}
