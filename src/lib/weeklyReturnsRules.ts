// Amazon returns per SKU per period for the Weekly Sales report (amazonSkuPeriodData.ts) — routed
// through the SAME function the Historical 7/30 report uses (sellerReturnsBySku in
// historicalReturnsRules.ts): AM + FBA + SellerFlex, every distinct return, each order line capped at
// the units ordered on it (capReturnsAtOrderedQuantity). So for identical ranges the Weekly and the
// Historical count the same returns (user decision, 9 Dec 2026).
//
// "Customer Returns" (genuine only, courier RTO / undelivered excluded) stays a separate figure; it is
// capped per order line the same way and never more than the capped All Returns of the SKU.
//
// Pure — no XLSX / Supabase imports — so the unit tests exercise exactly this code.

import { sellerReturnsBySku } from "@/lib/historicalReturnsRules";
import { capReturnsAtOrderedQuantity, type ReturnLine } from "@/lib/historicalReportRules";

export interface WeeklyReturnRow extends ReturnLine {
  /** IST calendar day of the return (YYYY-MM-DD). */
  day: string;
  source: "am" | "fba" | "sf";
  /** Genuine customer return (not courier RTO / undelivered). */
  genuine: boolean;
}

export interface PeriodRange {
  label: string;
  start: string;
  end: string;
}

/** sku → period label → { allReturns (capped, all channels), returns (genuine, ≤ allReturns) }. */
export function weeklyReturnsBySkuPeriod(
  rows: WeeklyReturnRow[],
  periods: PeriodRange[],
  orderedByLine: Map<string, number>,
): Map<string, Map<string, { allReturns: number; returns: number }>> {
  const out = new Map<string, Map<string, { allReturns: number; returns: number }>>();
  for (const pd of periods) {
    const inPd = rows.filter((r) => r.sku && r.day >= pd.start && r.day <= pd.end);
    if (!inPd.length) continue;
    const pick = (s: WeeklyReturnRow["source"]) => inPd.filter((r) => r.source === s);
    const { bySku } = sellerReturnsBySku({ am: pick("am"), fba: pick("fba"), sf: pick("sf"), orderedByLine });
    // Genuine returns get the same per-order-line cap, so one unit reported by AM and FBA counts once.
    const { bySku: genuineBySku } = capReturnsAtOrderedQuantity(inPd.filter((r) => r.genuine), orderedByLine);
    const skus = new Set([...bySku.keys(), ...genuineBySku.keys()]);
    skus.forEach((sku) => {
      const all = bySku.get(sku) || 0;
      let m = out.get(sku);
      if (!m) { m = new Map(); out.set(sku, m); }
      m.set(pd.label, { allReturns: all, returns: Math.min(all, genuineBySku.get(sku) || 0) });
    });
  }
  return out;
}
