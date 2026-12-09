// Row selection and undefined-ratio rules for the Historical report's TACOS sheet. Pure (no XLSX or Supabase
// imports) so the regression tests can exercise the same functions the workbook uses.
//
// A SKU appears on the TACOS sheet when it has spend, orders or returns in the 30-day window. A SKU with none of
// those is a zero-spend catalogue row and is left out. A SKU whose spend has no net orders stays listed: its
// CPC reads "N/A" and never zero or a number that divides by 1.
//
// TACOS itself follows the CEO-approved rule (acosTacosRules.ts, 9 Dec 2026): Spend (ex-GST) ÷ the SKU's actual
// total sales revenue in the window, N/A when that revenue is 0. It is NOT CPC ÷ Price any more, and the sheet
// carries no live Excel formula for it, so the cached value and a formula can never disagree.

import { tacos, type Ratio } from "./acosTacosRules.ts";

export const NOT_APPLICABLE = "N/A";

export interface ActivityWindow {
  spendTax: number;
  orderUnits: number;
  returns: number;
}

/** True when the SKU had any spend, orders or returns in the window. */
export function hasWindowActivity(w: ActivityWindow): boolean {
  return w.spendTax > 0 || w.orderUnits > 0 || w.returns > 0;
}

/** Whether a SKU row appears on the TACOS sheet. The UNMAPPED placeholder never does. */
export function tacosSheetRowIncluded(w: ActivityWindow, isUnmapped: boolean): boolean {
  return !isUnmapped && hasWindowActivity(w);
}

/** CPC per net order (Spend+Tax ÷ Final orders), or N/A when there are no net orders. Display only. */
export function cpcPerNetOrder(spendTax: number, finalOrders: number): number | typeof NOT_APPLICABLE {
  return finalOrders > 0 ? spendTax / finalOrders : NOT_APPLICABLE;
}

/** SKU TACOS: pre-tax ad spend ÷ the SKU's actual total sales revenue (shared rule). */
export function skuTacos(spend: number, totalRevenue: number): Ratio {
  return tacos(spend, totalRevenue);
}

/**
 * Excel formula for the TACOS sheet's CPC cell (display metric). Mirrors cpcPerNetOrder, so the live sheet
 * shows the same N/A as the cached value when Final orders is zero or negative.
 */
export function cpcFormula(spendCell: string, finalCell: string): string {
  return `IF(${finalCell}>0,${spendCell}/${finalCell},"${NOT_APPLICABLE}")`;
}
