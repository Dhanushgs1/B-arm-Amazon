// Returns rule for the B-ARM Weekly and Historical reports (all channels, de-duplicated, 9 Dec 2026).
// HISTORY: until 9 Dec 2026 this was the "Seller Returns Rule" below; it dropped genuine FBA returns.
//
// Per SKU, for the report window: AM returns + FBA returns + SellerFlex returns (every distinct return).
// (Old rule, removed 9 Dec 2026: AM returns only when the SKU had any, else FBA + SellerFlex.)
//
// SellerFlex rows are deduplicated on (order, shipment, mSKU) before this function is called (see
// dedupeSellerFlexReturns), so a re-uploaded return counts once. Final is Orders − Returns, computed once
// by the caller. SellerFlex is never subtracted a second time.
//
// Each counted return line is still capped at the units ordered on its order line (capReturnsAtOrderedQuantity),
// the rule from 27 Oct 2026. Kept separate so the reconciliation can show what the cap alone changes.
//
// Kept free of XLSX / Supabase imports so the regression tests can exercise the same code the workbook uses.

import { capReturnsAtOrderedQuantity, type ReturnLine, type CappedReturn } from "@/lib/historicalReportRules";

export interface SellerReturnsInput {
  /** Amazon Merchant return rows (one per return record), already filtered to the window. */
  am: ReturnLine[];
  /** FBA return rows, already filtered to the window. */
  fba: ReturnLine[];
  /** SellerFlex return rows, already deduplicated on (order, shipment, mSKU). */
  sf: ReturnLine[];
  /** Ordered units per "orderId|sku", used by the 27 Oct cap. */
  orderedByLine: Map<string, number>;
}

export interface SellerReturnsResult {
  /** Counted returns per SKU for the window. */
  bySku: Map<string, number>;
  /** SKUs that counted AM returns (rule 1). */
  amSkus: Set<string>;
  /** SKUs that fell back to FBA + SellerFlex (rule 2). */
  fallbackSkus: Set<string>;
  /** Lines reduced by the ordered-quantity cap. */
  capped: CappedReturn[];
}

export function sellerReturnsBySku(input: SellerReturnsInput): SellerReturnsResult {
  // ALL-CHANNEL RULE (user decision 9 Dec 2026, replaces the old "AM only when present" Seller Returns
  // Rule): every distinct return counts — AM + FBA + SellerFlex. Each source is de-duplicated before
  // this call (SellerFlex on order+shipment+mSKU; AM/FBA rows are one per return record), and the
  // ordered-quantity cap below merges lines of the same order + SKU across sources, so one returned
  // unit reported by two sources can never count twice. The name is kept so callers need no change.
  const amSkus = new Set(input.am.filter((l) => l.sku).map((l) => l.sku));
  const fallbackSkus = new Set<string>();
  const chosen: ReturnLine[] = [];
  for (const l of [...input.am, ...input.fba, ...input.sf]) {
    if (!l.sku) continue;
    if (!amSkus.has(l.sku)) fallbackSkus.add(l.sku);
    chosen.push(l);
  }
  const { bySku, capped } = capReturnsAtOrderedQuantity(chosen, input.orderedByLine);
  return { bySku, amSkus, fallbackSkus, capped };
}
