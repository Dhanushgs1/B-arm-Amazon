// Seller Flex source info for the FC Forecast tab (2026-12-15): freshness and excluded count of amazon_seller_flex_return.
// The forecast itself reads the same table through SQL fc_sales_lines (migration 20261215140000); this file only feeds
// the "Seller Flex source" line on the page, using the same dedupe rule (dedupeSellerFlexReturns).

import { supabasePublic } from "@/lib/amazonReportUpload";
import { dedupeSellerFlexReturns, type SfReturnRecord } from "@/lib/fcReturnsDates";

export const SF_RETURNS_TABLE = "amazon_seller_flex_return";

export type SfReturnsInfo = { latest: string | null; rows: number; pairs: number; excluded: number };

export async function fetchSfReturnsInfo(): Promise<SfReturnsInfo> {
  const all: SfReturnRecord[] = [];
  for (let from = 0; ; from += 1000) {
    const r = await supabasePublic.from(SF_RETURNS_TABLE).select('"Shipment ID","mSKU","Units","Pick -up date"').range(from, from + 999);
    if (r.error) throw new Error(r.error.message);
    const data = (r.data ?? []) as unknown as Record<string, unknown>[];
    all.push(...data.map((x) => ({ shipmentId: x["Shipment ID"], msku: x["mSKU"], units: x["Units"], pickup: x["Pick -up date"] })));
    if (data.length < 1000) break;
  }
  const d = dedupeSellerFlexReturns(all);
  const latest = d.lines.map((l) => l.date).sort().at(-1) ?? null;
  return { latest, rows: all.length, pairs: d.pairs, excluded: d.excluded };
}
