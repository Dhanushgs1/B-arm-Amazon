// Campaign ranking rules for the Key Insights "Best performing" and "Campaigns to optimize" lists.
//
// ACOS follows the CEO-approved rule (acosTacosRules.ts, 9 Dec 2026): pre-tax Spend ÷ actual ad sales when
// there are ad sales; otherwise, with spend, an ESTIMATE = Spend ÷ Selling Price; N/A without a price or
// without spend. The old CPC ÷ Price formula is gone.
//
// Ranking criteria:
//   - Best performing: lowest ACOS among campaign x SKU rows with spend > 0 and an ACTUAL ACOS. An
//     estimated ACOS means the row recorded no ad sales at all, so it can never be "best".
//   - Campaigns to optimize: highest ACOS among rows with spend > 0 and a non-N/A ACOS (Actual or
//     Estimated — spend with no recorded sales is exactly what needs optimising).
//   - N/A rows (no spend, or no sales and no price) are excluded from both lists, never ranked at 0%.

import { acos, type Ratio } from "./acosTacosRules.ts";

export interface RankInput {
  /** Ad spend EXCLUDING GST. */
  spend: number;
  /** Actual ad-attributed sales (₹). */
  adRevenue: number;
  /** Selling price, used only for the estimated fallback. */
  price: number;
}

/** The row's ACOS under the shared rule. */
export function rankAcos(r: RankInput): Ratio {
  return acos({ spend: r.spend, adRevenue: r.adRevenue, sellingPrice: r.price });
}

/** True when a row has spend and a non-N/A ACOS. */
export function isRankable(r: RankInput): boolean {
  return Number.isFinite(r.spend) && r.spend > 0 && rankAcos(r).value !== null;
}

/** Rows with an ACTUAL ACOS ordered ascending (best first); ties keep their input order. */
export function bestPerforming<T extends RankInput>(items: T[], limit: number): T[] {
  return items
    .map((item) => ({ item, a: rankAcos(item) }))
    .filter((x) => x.item.spend > 0 && x.a.basis === "Actual" && x.a.value !== null)
    .sort((a, b) => (a.a.value as number) - (b.a.value as number))
    .slice(0, limit)
    .map((x) => x.item);
}

/** Rows with spend and an Actual or Estimated ACOS, ordered descending (highest first). */
export function worstPerforming<T extends RankInput>(items: T[], limit: number): T[] {
  return items
    .map((item) => ({ item, a: rankAcos(item) }))
    .filter((x) => x.item.spend > 0 && x.a.value !== null)
    .sort((a, b) => (b.a.value as number) - (a.a.value as number))
    .slice(0, limit)
    .map((x) => x.item);
}
