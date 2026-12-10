// The ONE ACOS / TACOS / CPC rule set for every B-ARM report: Daily Ad Spend, Weekly Sales
// (Amazon / Flipkart / Meesho / Shopify), Historical 7/30 (same four), the dashboard downloads, the
// manual Send button, the scheduled mails and the Edge Function bundle. They all import these
// functions, so an emailed Excel, a downloaded Excel and a mail body can never compute a ratio
// differently.
//
// User spec, 9 Dec 2026 (supersedes the earlier "(Est.)" / "N/A" labels):
//
//   Spend with Tax      = raw ad spend EXCLUDING GST × 1.18 (GST-inclusive business metric, 10 Dec 2026).
//                         Used by every ACOS, TACOS, CPC and ROAS; the raw ex-GST spend is stored unchanged.
//
//   ACOS  = Spend ÷ Ad Sales × 100, where Ad Sales is, in priority order:
//           1. actual ad revenue from the ad platform                         basis "Actual"
//           2. Ad Order Quantity × SKU Selling Price                          basis "AdOrdersXPrice"
//           3. Ad orders 0 but spend > 0: Selling Price (one sale)            basis "PriceFallback"
//           No spend: 0%                                                      basis "NoSpend"
//
//   TACOS = Spend ÷ Total Sales × 100, where Total Sales is, in priority order:
//           1. actual order revenue (already includes Qty × Price for any
//              order line that had no revenue — see the loaders)              basis "Actual"
//           2. Order Quantity × Selling Price                                 basis "QtyXPrice"
//           3. Orders 0 but spend > 0: Selling Price                          basis "PriceFallback"
//           No spend: 0%                                                      basis "NoSpend"
//
//   A fallback that needs a price, when no valid price exists, gives NO value (basis "MissingPrice"):
//   the cell is left blank and the data issue is listed on the report's internal audit sheet. A price
//   is never invented.
//
//   The PriceFallback denominator is used for that ratio only. It is never added to Ad Sales or Total
//   Sales columns, nor to platform totals.
//
//   Platform / total rows: Σ Spend ÷ Σ (Ad Sales) and Σ Spend ÷ Σ (Total Sales) from summed figures —
//   never an average of SKU percentages, and never including PriceFallback denominators.
//
//   CPC   = Spend incl. GST ÷ Ad Order Quantity; Spend incl. GST when Ad Orders = 0.
//
// User-facing cells and mail text never show "Est.", "Estimated" or "N/A". Ratio cells are numbers
// formatted 0.00%. The basis travels with each Ratio so the audit sheet can show how it was obtained.
//
// Pure — no XLSX / Supabase imports — so the Edge bundle and the unit tests share it.

export type RatioBasis =
  | "Actual"
  | "AdOrdersXPrice"
  | "QtyXPrice"
  | "PriceFallback"
  | "NoSpend"
  | "MissingPrice"
  | "NoDenominator";
/** @deprecated kept so older imports still type-check; same as RatioBasis. */
export type AcosBasis = RatioBasis;

/** A ratio (fraction, 0.25 = 25%) and how it was obtained. value is null only for MissingPrice / NoDenominator. */
export interface Ratio {
  value: number | null;
  basis: RatioBasis;
  /** The ₹ figure divided by (0 for NoSpend / MissingPrice). */
  denominator?: number;
}

/** Text shown for a ratio that cannot be computed (missing price): an empty cell. Never "N/A". */
export const BLANK = "" as const;
/** @deprecated "N/A" is no longer shown anywhere; old call sites now render an empty cell. */
export const NA = BLANK;

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** India GST on advertising spend (B-ARM decision, 10 Dec 2026). Same value as DEFAULT_GST_MULTIPLIER. */
export const GST_MULTIPLIER = 1.18;

/**
 * GST-inclusive business spend = raw ex-GST ad spend × 1.18. Every ACOS, TACOS, CPC and ROAS in B-ARM
 * takes the RAW ex-GST spend and applies this exactly once, inside the functions below. Callers must
 * never pass an already-taxed figure (that would apply GST twice). Raw ex-GST spend stays in the database.
 */
export const spendWithTax = (spendExGst: unknown): number => n(spendExGst) * GST_MULTIPLIER;

export interface AcosInput {
  /** Ad spend EXCLUDING GST. */
  spend: number;
  /** Actual ad-attributed revenue from the ad platform (₹). 0 / undefined = none on file. */
  adRevenue?: number | null;
  /** Ad-attributed order quantity. */
  adOrders?: number | null;
  /** Marketplace-specific selling price of the SKU. */
  sellingPrice?: number | null;
}

/** Per-row ACOS (SKU / product / campaign). */
export function acos(i: AcosInput): Ratio {
  const spend = spendWithTax(i.spend);
  const rev = n(i.adRevenue);
  if (rev > 0) return { value: spend / rev, basis: "Actual", denominator: rev };
  if (spend <= 0) return { value: 0, basis: "NoSpend", denominator: 0 };
  const price = n(i.sellingPrice);
  if (price <= 0) return { value: null, basis: "MissingPrice", denominator: 0 };
  const orders = n(i.adOrders);
  if (orders > 0) return { value: spend / (orders * price), basis: "AdOrdersXPrice", denominator: orders * price };
  return { value: spend / price, basis: "PriceFallback", denominator: price };
}

export interface TacosInput {
  /** Ad spend EXCLUDING GST. */
  spend: number;
  /** Total sales revenue (actual, with Qty × Price already filled in for lines without revenue). */
  totalRevenue?: number | null;
  /** Order quantity of the window (used only when totalRevenue is 0). */
  orders?: number | null;
  /** Marketplace-specific selling price (used only when totalRevenue is 0). */
  sellingPrice?: number | null;
}

/**
 * Per-row TACOS. Accepts the object form, or the older (spend, totalRevenue[, orders, price]) form.
 */
export function tacos(i: TacosInput): Ratio;
export function tacos(spend: number, totalRevenue: number | null | undefined, orders?: number | null, sellingPrice?: number | null): Ratio;
export function tacos(a: TacosInput | number, b?: number | null, c?: number | null, d?: number | null): Ratio {
  const i: TacosInput = typeof a === "number" ? { spend: a, totalRevenue: b, orders: c, sellingPrice: d } : a;
  const spend = spendWithTax(i.spend);
  const rev = n(i.totalRevenue);
  if (rev > 0) return { value: spend / rev, basis: "Actual", denominator: rev };
  if (spend <= 0) return { value: 0, basis: "NoSpend", denominator: 0 };
  const price = n(i.sellingPrice);
  if (price <= 0) return { value: null, basis: "MissingPrice", denominator: 0 };
  const orders = n(i.orders);
  if (orders > 0) return { value: spend / (orders * price), basis: "QtyXPrice", denominator: orders * price };
  return { value: spend / price, basis: "PriceFallback", denominator: price };
}

/** Ad Sales figure for the Ad Sales column: actual, else ad orders × price. Never the PriceFallback. */
export function adSalesValue(adRevenue: number | null | undefined, adOrders: number | null | undefined, sellingPrice: number | null | undefined): number {
  const rev = n(adRevenue);
  if (rev > 0) return rev;
  const o = n(adOrders);
  const p = n(sellingPrice);
  return o > 0 && p > 0 ? o * p : 0;
}

/**
 * Overall (total-row / platform) ACOS from aggregated sums. totalAdSales = Σ actual ad revenue + Σ
 * (ad orders × price) for rows without actual revenue — never PriceFallback denominators. The third
 * parameter is accepted for older call sites (it is simply added to the ad sales).
 */
export function overallAcos(totalSpend: number, totalAdSales: number, extraDerivedAdSales = 0): Ratio {
  const spend = spendWithTax(totalSpend);
  const sales = n(totalAdSales) + n(extraDerivedAdSales);
  if (sales > 0) return { value: spend / sales, basis: "Actual", denominator: sales };
  if (spend <= 0) return { value: 0, basis: "NoSpend", denominator: 0 };
  return { value: null, basis: "NoDenominator", denominator: 0 };
}

/** Overall TACOS from aggregated sums (Σ total sales, never PriceFallback denominators). */
export function overallTacos(totalSpend: number, totalRevenue: number): Ratio {
  const spend = spendWithTax(totalSpend);
  const sales = n(totalRevenue);
  if (sales > 0) return { value: spend / sales, basis: "Actual", denominator: sales };
  if (spend <= 0) return { value: 0, basis: "NoSpend", denominator: 0 };
  return { value: null, basis: "NoDenominator", denominator: 0 };
}

/**
 * ROAS = Ad Sales ÷ Spend with Tax (GST-inclusive business ROAS, not the Amazon Ads console figure).
 * Returns null when there is no spend (nothing to divide by); 0 when spend exists but no ad sales.
 */
export function roas(adSales: number | null | undefined, spendExGst: number | null | undefined): number | null {
  const s = spendWithTax(spendExGst);
  if (s <= 0) return null;
  return n(adSales) / s;
}

/** CPC = Spend incl. GST ÷ Ad Order Quantity; Spend incl. GST when there are no ad orders. */
export function cpc(spendInclGst: number, adOrders: number | null | undefined): number {
  const s = n(spendInclGst);
  const o = n(adOrders);
  return o > 0 ? s / o : s;
}

/** Rounds a fraction to 4 dp (0.1234 = 12.34%), the precision every sheet stores. */
export const round4 = (v: number): number => Math.round(v * 10000) / 10000;

/** Text for mails: "25.00%"; an uncomputable ratio (missing price) reads "—". Never "Est." / "N/A". */
export function ratioText(r: Ratio, digits = 2): string {
  if (r.value === null) return "—";
  return `${(r.value * 100).toFixed(digits)}%`;
}

// ── Excel cells ────────────────────────────────────────────────────────────────────────────
export const PCT_FMT = "0.00%";
/** @deprecated estimates are no longer marked; same as PCT_FMT. */
export const PCT_EST_FMT = PCT_FMT;

/** @deprecated no longer produced; kept so old type guards compile. */
export interface EstimatedRatioCell {
  __estimatedRatio: true;
  v: number;
}
export const isEstimatedRatioCell = (x: unknown): x is EstimatedRatioCell =>
  !!x && typeof x === "object" && (x as EstimatedRatioCell).__estimatedRatio === true;

/** The value to put in an AOA row: a number (fraction, format with PCT_FMT), or "" when uncomputable. */
export function ratioCell(r: Ratio): number | typeof BLANK {
  if (r.value === null) return BLANK;
  return round4(r.value);
}

/** Plain JSON form for saved summaries / mail payloads. */
export interface RatioJson {
  value: number | null;
  basis: RatioBasis;
}
export const ratioJson = (r: Ratio): RatioJson => ({ value: r.value === null ? null : round4(r.value), basis: r.basis });

/** @deprecated estimates are no longer marked: returns [] (kept so existing builders compile unchanged). */
export function extractEstimatedCells(aoa: unknown[][], rowOffset = 0): { r: number; c: number }[] {
  const out: { r: number; c: number }[] = [];
  aoa.forEach((row, r) => {
    if (!Array.isArray(row)) return;
    row.forEach((cell, c) => {
      if (isEstimatedRatioCell(cell)) {
        row[c] = cell.v;
        out.push({ r: r + rowOffset, c });
      }
    });
  });
  return out;
}
/** @deprecated no-op apart from the plain percent format. */
export function applyEstimatedFormats(
  ws: Record<string, unknown>,
  cells: { r: number; c: number }[],
  encodeCell: (a: { r: number; c: number }) => string,
): void {
  for (const p of cells) {
    const cell = ws[encodeCell(p)] as { v?: unknown; z?: string } | undefined;
    if (cell && typeof cell.v === "number") cell.z = PCT_FMT;
  }
}

// ── Internal audit trail ───────────────────────────────────────────────────────────────────
// Every report adds a "Calculation audit" sheet listing, per row, how ACOS and TACOS were obtained, so
// actual revenue, derived revenue (qty × price) and the selling-price fallback can be told apart, and a
// missing price is visible as a data issue. These words appear only on that sheet.

export function basisLabel(b: RatioBasis): string {
  switch (b) {
    case "Actual":
      return "Actual revenue";
    case "AdOrdersXPrice":
      return "Derived: ad orders × selling price";
    case "QtyXPrice":
      return "Derived: order qty × selling price";
    case "PriceFallback":
      return "Fallback: spend ÷ selling price";
    case "NoSpend":
      return "No ad spend (0%)";
    case "MissingPrice":
      return "DATA ISSUE: no valid selling price";
    case "NoDenominator":
      return "DATA ISSUE: spend with no sales on file";
  }
}

export interface AuditRow {
  platform: string;
  window: string;
  sku: string;
  name?: string;
  sellingPrice: number;
  spend: number;
  adSales: number;
  totalSales: number;
  acos: Ratio;
  tacos: Ratio;
}

export const AUDIT_SHEET_NAME = "Calculation audit";
export const AUDIT_HEADER = [
  "Platform", "Window", "SKU", "Product", "Selling Price", "Spend with Tax", "Ad Sales", "Total Sales",
  "ACOS", "ACOS basis", "ACOS denominator", "TACOS", "TACOS basis", "TACOS denominator",
];

/** AOA rows for the audit sheet (header first). Ratio cells stay numeric. */
export function auditAoa(rows: AuditRow[]): (string | number)[][] {
  const out: (string | number)[][] = [AUDIT_HEADER];
  for (const r of rows) {
    out.push([
      r.platform, r.window, r.sku, r.name ?? "", Math.round(n(r.sellingPrice) * 100) / 100,
      Math.round(spendWithTax(r.spend) * 100) / 100, Math.round(n(r.adSales) * 100) / 100, Math.round(n(r.totalSales) * 100) / 100,
      ratioCell(r.acos), basisLabel(r.acos.basis), Math.round(n(r.acos.denominator) * 100) / 100,
      ratioCell(r.tacos), basisLabel(r.tacos.basis), Math.round(n(r.tacos.denominator) * 100) / 100,
    ]);
  }
  return out;
}

/** Rows whose ratio could not be computed for lack of a price — for Notes / warnings. */
export function missingPriceRows(rows: AuditRow[]): AuditRow[] {
  return rows.filter((r) => r.acos.basis === "MissingPrice" || r.tacos.basis === "MissingPrice");
}
