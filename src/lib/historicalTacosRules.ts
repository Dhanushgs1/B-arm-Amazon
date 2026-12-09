// Row selection and CPC rules for the Historical report's "ACOS & TACOS" sheet (renamed from "TACOS",
// 9 Dec 2026). Pure (no XLSX or Supabase imports) so the regression tests can exercise the same
// functions the workbook uses.
//
// A SKU appears on the sheet when it has spend, orders or returns in the 30-day window. A SKU with none
// of those is a zero-spend catalogue row and is left out.
//
// CPC follows the approved B-ARM rule (acosTacosRules.cpc): Spend incl. GST ÷ Ad Order Quantity, and
// Spend incl. GST when there are no ad orders. TACOS / ACOS follow acosTacosRules.ts. No cell shows "N/A".

import { tacos, cpc, type Ratio } from "./acosTacosRules.ts";

export interface ActivityWindow {
  spendTax: number;
  orderUnits: number;
  returns: number;
}

/** True when the SKU had any spend, orders or returns in the window. */
export function hasWindowActivity(w: ActivityWindow): boolean {
  return w.spendTax > 0 || w.orderUnits > 0 || w.returns > 0;
}

/** Whether a SKU row appears on the ACOS & TACOS sheet. The UNMAPPED placeholder never does. */
export function tacosSheetRowIncluded(w: ActivityWindow, isUnmapped: boolean): boolean {
  return !isUnmapped && hasWindowActivity(w);
}

/** CPC = Spend incl. GST ÷ ad orders, Spend incl. GST when there are none. */
export function cpcPerAdOrder(spendTax: number, adOrders: number): number {
  return cpc(spendTax, adOrders);
}

/** SKU TACOS (shared rule, with the Qty × Price / price fallbacks). */
export function skuTacos(spend: number, totalRevenue: number, orders = 0, price = 0): Ratio {
  return tacos({ spend, totalRevenue, orders, sellingPrice: price });
}

/** Excel formula for the CPC cell: mirrors cpcPerAdOrder. */
export function cpcFormula(spendCell: string, adOrdersCell: string): string {
  return `IF(${adOrdersCell}>0,${spendCell}/${adOrdersCell},${spendCell})`;
}
