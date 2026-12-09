// Per-platform glue between the Historical 7/30 Days reports (flipkartHistoricalReportExport.ts,
// channelHistoricalReportExport.ts) and the ONE ACOS / TACOS rule set (acosTacosRules.ts, user spec
// 9 Dec 2026). Every ratio here is computed by acosTacosRules — this file only decides, per platform,
// which figures feed it, so the reports and the unit tests share one definition.
//
// Spend is always ad spend EXCLUDING GST. Spend incl. GST is display + CPC only.
// No ratio is ever labelled "Est." or shown as "N/A": see acosTacosRules.ts for the fallbacks.
// Pure — no XLSX / Supabase imports — so node --test can import it directly.

import { acos, tacos, overallAcos, overallTacos, adSalesValue, ratioJson, type RatioBasis, type Ratio, type RatioJson } from "./acosTacosRules.ts";

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

// ── Flipkart ──────────────────────────────────────────────────────────────────────────────
// Ad revenue: the ads (FSN) export's "Total Revenue (Rs.)" — actual.
// Total sales: Flipkart's ERP order report (fk_orders) carries no prices, so Total Sales =
// Order Quantity × Selling Price (gross: every non-cancelled ordered unit, returns NOT deducted — the
// same gross definition as Amazon/Meesho). Net sales = (Orders − Returns) × price, shown separately.

export interface FlipkartWindowInput {
  /** Ad spend ex-GST. */
  spend: number;
  /** FSN export Total Revenue (₹), actual. */
  adRevenue: number;
  /** Ad-attributed units (FSN export). */
  adUnits?: number;
  /** Listing price (or realised ASP fallback); 0 = unknown. */
  price: number;
  /** Ordered units (non-cancelled) in the window. */
  orderUnits?: number;
  /** Returned units in the window. */
  returns?: number;
  /** @deprecated net units — accepted from older callers, used only when orderUnits is missing. */
  netUnits?: number;
}
export interface FlipkartWindowRatios {
  acos: Ratio;
  tacos: Ratio;
  /** Gross total sales = price × ordered units (0 when the price is unknown). */
  totalSales: number;
  /** Net sales = price × (ordered − returned) units. */
  netSales: number;
  /** Ad Sales column: actual ad revenue, else ad units × price. */
  adSales: number;
  /** @deprecated alias of totalSales for older callers. */
  totalSalesEst: number;
}
export function flipkartWindowRatios(i: FlipkartWindowInput): FlipkartWindowRatios {
  const price = n(i.price);
  const units = i.orderUnits !== undefined ? n(i.orderUnits) : n(i.netUnits);
  const totalSales = price > 0 ? price * Math.max(0, units) : 0;
  // Seller's Flipkart rule (29 Sep 2026, same as the Flipkart Weekly report): Net = Price × max(0, Orders − Returns).
  const netSales = price > 0 ? price * Math.max(0, units - n(i.returns)) : 0;
  return {
    acos: acos({ spend: i.spend, adRevenue: i.adRevenue, adOrders: i.adUnits, sellingPrice: price }),
    tacos: tacos({ spend: i.spend, totalRevenue: totalSales, orders: units, sellingPrice: price }),
    totalSales,
    netSales,
    adSales: adSalesValue(i.adRevenue, i.adUnits, price),
    totalSalesEst: totalSales,
  };
}

// ── Meesho ────────────────────────────────────────────────────────────────────────────────
// Ad revenue: the Meesho ad export has Spend and "Orders by ad" but no ₹ revenue, so Ad Sales =
// ad orders × price (derived), and Spend ÷ price when there are no ad orders.
// Total sales: Σ Quantity × Supplier Listed Price of the window's non-cancelled ERP order lines (gross).

export interface MeeshoWindowInput {
  spend: number;
  adOrders: number;
  price: number;
  /** Actual order value of the window (₹). */
  totalRevenue: number;
  /** Ordered units of the window (for the Qty × Price fallback when revenue is 0). */
  orderUnits?: number;
}
export interface MeeshoWindowRatios {
  acos: Ratio;
  tacos: Ratio;
  /** Ad Sales = ad orders × price (0 when no ad orders or no price). */
  adSales: number;
  /** @deprecated alias of adSales. */
  adSalesEst: number;
}
export function meeshoWindowRatios(i: MeeshoWindowInput): MeeshoWindowRatios {
  const price = n(i.price);
  const orders = n(i.adOrders);
  const adSales = adSalesValue(0, orders, price);
  return {
    acos: acos({ spend: i.spend, adRevenue: 0, sellingPrice: price, adOrders: orders }),
    tacos: tacos({ spend: i.spend, totalRevenue: i.totalRevenue, orders: i.orderUnits, sellingPrice: price }),
    adSales,
    adSalesEst: adSales,
  };
}

// ── Totals (GRAND TOTAL rows + mail summary) ───────────────────────────────────────────────

export interface HistoricalTotalsInput {
  spend: number;
  spendTax: number;
  /** Σ ad sales: actual ad revenue + derived (ad orders × price). Never PriceFallback denominators. */
  adRevenue: number;
  /** @deprecated Σ derived ad sales from older callers; added to adRevenue. */
  estAdRevenue?: number;
  /** Σ total sales revenue (gross). */
  totalRevenue: number;
  /** @deprecated ignored (no "Estimated" label any more). */
  totalRevenueEstimated?: boolean;
  /** No ad spend data for this platform at all (Shopify): both ratios 0%. */
  noAds?: boolean;
  /** @deprecated ignored: TACOS is always computed for the selected range; the report warns instead. */
  salesIncomplete?: boolean;
}
export interface HistoricalTotals {
  spend: number;
  spendTax: number;
  /** Σ ad sales (actual + derived). */
  adRevenue: number;
  /** Always 0 now (kept for saved-payload compatibility). */
  estAdRevenue: number;
  totalRevenue: number;
  totalRevenueBasis: "Actual";
  acos: RatioJson;
  tacos: RatioJson;
}
const r2 = (v: number) => Math.round(v * 100) / 100;

/** Overall ratios from sums: ACOS = Σspend ÷ Σad sales, TACOS = Σspend ÷ Σtotal sales. Never averages. */
export function historicalTotals(i: HistoricalTotalsInput): { acos: Ratio; tacos: Ratio; json: HistoricalTotals } {
  const spend = i.noAds ? 0 : n(i.spend);
  const adSales = n(i.adRevenue) + n(i.estAdRevenue);
  const acosR = overallAcos(spend, adSales);
  const tacosR = overallTacos(spend, n(i.totalRevenue));
  return {
    acos: acosR,
    tacos: tacosR,
    json: {
      spend: r2(spend),
      spendTax: r2(n(i.spendTax)),
      adRevenue: r2(adSales),
      estAdRevenue: 0,
      totalRevenue: r2(n(i.totalRevenue)),
      totalRevenueBasis: "Actual",
      acos: ratioJson(acosR),
      tacos: ratioJson(tacosR),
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
  /** Fraction (0.25 = 25%); never null in this list (uncomputable rows are left out). */
  acos: number;
  acosBasis: RatioBasis;
}
/** Highest ACOS first, over rows with spendTax above minSpendTax; uncomputable ratios are skipped. */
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
