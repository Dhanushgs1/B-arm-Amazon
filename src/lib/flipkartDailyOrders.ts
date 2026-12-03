// Flipkart orders for the DAILY reports of B-ARM (user, 2026-12-03): the Daily Digest reads
// barm_daily_fk_orders only — the daily "Last 7 days" upload — never fk_orders (the ERP feed, which
// reached only 26 Nov 2026 while the digest kept running). Weekly, Monthly and Historical reports keep
// fk_orders only (misAdapters.fetchMisFkOrders) and never call this.

import { fetchAllRows } from "@/lib/amazonReportShared";
import { dailyFkOrderRow } from "@/lib/flipkartDailyOrderRow";

/** Order lines of [start, end] from the daily upload table, in fk_orders shape. Ordered by the indexed
 *  report_date (the table is large; ordering by id times out — same as the Ad Spend Report's reader). */
export async function fetchDailyFkOrders(start: string, end: string) {
  const rows = await fetchAllRows("barm_daily_fk_orders", (q) => q.gte("report_date", start).lte("report_date", end), ["report_date", "id"]);
  return (rows as unknown[]).map(dailyFkOrderRow);
}
