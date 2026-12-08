import { supabasePublic } from "@/lib/amazonReportUpload";
import { combineAmazonOrders } from "@/lib/amazonOverviewOrderRules";
import { dailyFallbackStart } from "@/lib/dailyOrderFallbackRules";

// Amazon Overview totals read straight from the uploaded Supabase tables (not from SellerMate's
// live API), so the cards match what was uploaded and can say how far the data goes.
//   - Sales and units: barm_amazon_am_orders, non-cancelled lines; for the days after its last load, the daily
//     "AM ord" upload (barm_daily_am_orders) — see amazonOverviewOrderRules.ts (2026-12-08: the Orders card was last
//     loaded 26 Oct, so the Overview read ₹0 after 25 Oct). Non-standard "S02-" order ids
//     are excluded: they carry zero price and quantities in the hundreds (confirmed 1–25 Oct).
//   - Ad spend: barm_daily_am_ads.
//   - Ad sales: barm_daily_am_ads sales_7d + barm_amazon_sb_campaign sales + barm_amazon_sd_campaign
//     sales_14d (matches the Seller Central-side figure within about 0.3% for 1–29 Oct).
// PostgREST returns at most 1000 rows per request, so every table is read in pages.

const PAGE = 1000;

async function fetchAllRows<T>(
  table: string,
  columns: string,
  dateColumn: string,
  start: string,
  end: string,
  order?: string[],
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = supabasePublic.from(table).select(columns).gte(dateColumn, start).lte(dateColumn, end);
    // A stable order (date, then id) so paging never skips or repeats a row when a table has no default order.
    for (const o of order ?? []) q = q.order(o);
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    const rows = (data ?? []) as unknown as T[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

async function latestDate(table: string, column: string): Promise<string | null> {
  const { data, error } = await supabasePublic.from(table).select(column).order(column, { ascending: false }).limit(1);
  if (error) throw new Error(`${table}: ${error.message}`);
  const row = data?.[0] as unknown as Record<string, string> | undefined;
  return row?.[column] ?? null;
}

export interface UploadedAmazonTotals {
  totalSales: number;
  totalUnits: number;
  /** Non-cancelled order lines (Seller Central's "Total order items"). */
  totalOrderItems: number;
  totalAdSpend: number;
  totalAdSales: number;
  organicSales: number;
  /** Last day with uploaded order lines. */
  ordersThrough: string | null;
  /** First day read from the daily upload because the Orders table stops earlier; null = no fill needed. */
  ordersFilledFrom: string | null;
  /** Last day with uploaded ad rows (daily ads). */
  adsThrough: string | null;
}

const STANDARD_ORDER_ID = /^\d{3}-/;

export async function fetchUploadedAmazonTotals(start: string, end: string): Promise<UploadedAmazonTotals> {
  const [orderRows, adRows, sbRows, sdRows, ordersTableThrough, adsThrough] = await Promise.all([
    fetchAllRows<{ amazon_order_id: string; order_status: string; quantity: number; item_price: number | string }>(
      "barm_amazon_am_orders",
      "amazon_order_id,order_status,quantity,item_price",
      "purchase_date",
      start,
      end,
    ),
    fetchAllRows<{ spend: number | string; sales_7d: number | string }>("barm_daily_am_ads", "spend,sales_7d", "report_date", start, end),
    fetchAllRows<{ sales: number | string }>("barm_amazon_sb_campaign", "sales", "report_date", start, end),
    fetchAllRows<{ sales_14d: number | string }>("barm_amazon_sd_campaign", "sales_14d", "report_date", start, end),
    latestDate("barm_amazon_am_orders", "purchase_date"),
    latestDate("barm_daily_am_ads", "report_date"),
  ]);

  // Days after the Orders table's last day come from the daily upload (never both for one day).
  const fillFrom = dailyFallbackStart(ordersTableThrough, start, end);
  const [dailyRows, dailyThrough] = fillFrom
    ? await Promise.all([
        fetchAllRows<{ order_id: string; order_status: string; quantity: number; item_price: number | string }>(
          "barm_daily_am_orders", "order_id,order_status,quantity,item_price", "report_date", fillFrom, end, ["report_date", "id"]),
        latestDate("barm_daily_am_orders", "report_date"),
      ])
    : [[], null];
  const ordersThrough = fillFrom && dailyThrough && (!ordersTableThrough || dailyThrough > ordersTableThrough) ? dailyThrough : ordersTableThrough;

  const orders = combineAmazonOrders(
    orderRows.map((r) => ({ order_id: r.amazon_order_id, status: r.order_status, qty: r.quantity, price: Number(r.item_price) })),
    dailyRows.map((r) => ({ order_id: r.order_id, status: r.order_status, qty: r.quantity, price: Number(r.item_price) })),
  );
  const totalSales = orders.sales;
  const totalUnits = orders.units;
  const totalOrderItems = orders.items;

  const totalAdSpend = adRows.reduce((sum, r) => sum + (Number(r.spend) || 0), 0);
  const totalAdSales =
    adRows.reduce((sum, r) => sum + (Number(r.sales_7d) || 0), 0) +
    sbRows.reduce((sum, r) => sum + (Number(r.sales) || 0), 0) +
    sdRows.reduce((sum, r) => sum + (Number(r.sales_14d) || 0), 0);

  return {
    totalSales,
    totalUnits,
    totalOrderItems,
    totalAdSpend,
    totalAdSales,
    organicSales: Math.max(0, totalSales - totalAdSales),
    ordersThrough,
    ordersFilledFrom: orders.fillItems > 0 ? fillFrom : null,
    adsThrough,
  };
}
