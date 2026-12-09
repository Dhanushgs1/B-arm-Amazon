// The ONE ACOS / TACOS rule set for every B-ARM report (CEO-approved, 9 Dec 2026): Daily Ad Spend,
// Weekly Sales (Amazon / Flipkart / Meesho / Shopify) and Historical 7/30 (same four). Downloads,
// manual Send, scheduled mails and the Edge Function bundle all import these functions, so an
// emailed Excel and a downloaded Excel can never compute a ratio differently.
//
// Spend is ALWAYS ad spend excluding GST.
//
//   ACOS (Actual)     = Ad Spend ÷ Actual Ad Revenue                      when Ad Revenue > 0
//   ACOS (Estimated)  = Ad Spend ÷ Estimated Ad Revenue                   when Ad Revenue = 0, Spend > 0
//                       Estimated Ad Revenue = Selling Price, or — only where the platform reports an
//                       ad ORDER count but no ₹ ad revenue (Meesho "Orders by ad") — ad orders × price.
//   ACOS              = N/A  when Spend and Ad Revenue are both 0, or the estimate has no price.
//   Overall ACOS      = Σ Spend ÷ Σ Actual Ad Revenue (never an average of SKU percentages).
//   TACOS             = Ad Spend ÷ Actual Total Sales Revenue;  N/A when that revenue is 0.
//   Overall TACOS     = Σ Spend ÷ Σ Total Sales Revenue.
//
// No "Spend ÷ 1" anywhere: a ratio with nothing real to divide by is N/A.
// Pure — no XLSX / Supabase imports — so the Edge bundle and the unit tests share it.

export const NA = "N/A" as const;
export type AcosBasis = "Actual" | "Estimated" | "N/A";

/** A ratio (fraction, 0.25 = 25%) and how it was obtained. value is null exactly when basis is "N/A". */
export interface Ratio {
  value: number | null;
  basis: AcosBasis;
}

const NA_RATIO: Ratio = { value: null, basis: "N/A" };
const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

export interface AcosInput {
  /** Ad spend EXCLUDING GST. */
  spend: number;
  /** Actual ad-attributed revenue from the ad platform (₹). 0 / undefined = none on file. */
  adRevenue?: number | null;
  /** Selling price, used only for the estimated fallback. */
  sellingPrice?: number | null;
  /** Ad-attributed order count, for platforms that report orders but no ₹ revenue (Meesho). */
  adOrders?: number | null;
}

/** Per-row ACOS (SKU / product / campaign). */
export function acos(i: AcosInput): Ratio {
  const spend = n(i.spend);
  const rev = n(i.adRevenue);
  if (rev > 0) return { value: spend / rev, basis: "Actual" };
  if (spend <= 0) return NA_RATIO;
  const price = n(i.sellingPrice);
  if (price <= 0) return NA_RATIO;
  const orders = n(i.adOrders);
  const estRevenue = orders > 0 ? orders * price : price;
  return { value: spend / estRevenue, basis: "Estimated" };
}

/** Per-row TACOS. */
export function tacos(spend: number, totalRevenue: number | null | undefined): Ratio {
  const rev = n(totalRevenue);
  if (rev <= 0) return NA_RATIO;
  return { value: n(spend) / rev, basis: "Actual" };
}

/**
 * Overall (total-row / channel / report) ACOS from aggregated sums. actualAdRevenue is the sum of
 * real ad revenue only. For a platform with no ₹ ad revenue at all (Meesho) pass its summed
 * estimated ad revenue as estimatedAdRevenue: the result is then labelled Estimated.
 */
export function overallAcos(totalSpend: number, actualAdRevenue: number, estimatedAdRevenue = 0): Ratio {
  const spend = n(totalSpend);
  const actual = n(actualAdRevenue);
  if (actual > 0) return { value: spend / actual, basis: "Actual" };
  const est = n(estimatedAdRevenue);
  if (spend > 0 && est > 0) return { value: spend / est, basis: "Estimated" };
  return NA_RATIO;
}

/** Overall TACOS from aggregated sums. */
export function overallTacos(totalSpend: number, totalRevenue: number): Ratio {
  return tacos(totalSpend, totalRevenue);
}

/** Rounds a fraction to 4 dp (0.1234 = 12.34%), the precision every sheet stores. */
export const round4 = (v: number): number => Math.round(v * 10000) / 10000;

/** Text for mails / notes: "25.0%", "25.0% (Est.)", "N/A". */
export function ratioText(r: Ratio, digits = 1): string {
  if (r.value === null) return NA;
  const s = `${(r.value * 100).toFixed(digits)}%`;
  return r.basis === "Estimated" ? `${s} (Est.)` : s;
}

// ── Excel cells ────────────────────────────────────────────────────────────────────────────
// A ratio cell is a real number formatted as a percent, so Excel can sort and sum-check it. An
// estimated ratio carries its own number format, which prints "(Est.)" after the percent, so it
// stays numeric and still cannot be mistaken for an actual ACOS. N/A is the text "N/A".
export const PCT_FMT = "0.00%";
export const PCT_EST_FMT = '0.00%" (Est.)"';

/** Marker an AOA cell holds for an estimated ratio until the sheet is built (see finalizeRatioCells). */
export interface EstimatedRatioCell {
  __estimatedRatio: true;
  v: number;
}
export const isEstimatedRatioCell = (x: unknown): x is EstimatedRatioCell =>
  !!x && typeof x === "object" && (x as EstimatedRatioCell).__estimatedRatio === true;

/** The value to put in an AOA row: number (Actual), marker (Estimated) or "N/A". */
export function ratioCell(r: Ratio): number | EstimatedRatioCell | typeof NA {
  if (r.value === null) return NA;
  const v = round4(r.value);
  return r.basis === "Estimated" ? { __estimatedRatio: true, v } : v;
}

/** Plain JSON form for saved summaries / mail payloads. */
export interface RatioJson {
  value: number | null;
  basis: AcosBasis;
}
export const ratioJson = (r: Ratio): RatioJson => ({ value: r.value === null ? null : round4(r.value), basis: r.basis });

/**
 * Replaces every EstimatedRatioCell marker in an AOA (in place) by its number and returns the
 * marker positions. Call right before XLSX.utils.aoa_to_sheet; then call applyEstimatedFormats on
 * the sheet AFTER any column-wide number formats, so the "(Est.)" format wins.
 */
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

/** Minimal shape of a SheetJS worksheet + encode_cell, so this file needs no XLSX import. */
type CellMap = Record<string, { v?: unknown; z?: string; s?: Record<string, unknown> } | unknown>;
export function applyEstimatedFormats(
  ws: CellMap,
  cells: { r: number; c: number }[],
  encodeCell: (a: { r: number; c: number }) => string,
): void {
  for (const p of cells) {
    const cell = ws[encodeCell(p)] as { v?: unknown; z?: string; s?: Record<string, unknown> } | undefined;
    if (!cell || typeof cell.v !== "number") continue;
    cell.z = PCT_EST_FMT;
    // Italic so an estimate also stands out when the format string is not rendered (e.g. previews).
    const s = (cell.s ||= {}) as { font?: Record<string, unknown>; numFmt?: string };
    s.font = { ...(s.font || {}), italic: true };
    s.numFmt = PCT_EST_FMT;
  }
}
