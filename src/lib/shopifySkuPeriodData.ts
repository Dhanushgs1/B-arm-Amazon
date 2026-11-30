import type { PeriodWindow, ProductRow } from "@/lib/amazonSkuPeriodData";
import { categorizeTitle } from "@/lib/categoryMap";
import { shopifyLinesFromOrders, shopifyOrderNumberGaps } from "@/lib/barmWebsiteSourceRules";
import type { WeeklySkuPeriodData } from "@/lib/weeklySalesExport";

// Website (Shopify only — user, 30 Nov 2026: "website ku only shopify, woocommerce vena") for the
// Weekly / Monthly Sales Report. Orders come LIVE from Shopify's webhooks, read through the same
// read-only database function and rules as the Shopify tab and the Overall page (shopifyOrders.ts,
// barm_shopify_orders_summary): order day in India time, test orders removed, cancelled orders left
// out, Sales = order total incl. tax and shipping. WooCommerce (barm_online_orders) is not read.
//
//   Units        = quantity − refunded quantity, per product (keyed by product name · variant, as the
//                  Shopify tab does — placeholder SKUs such as "B-DUMMY" are shared by several products).
//   Total Sales  = each order's total shared across its products by line value, so the products add up
//                  to exactly the Shopify tab's Sales.
//   Returns      = not tracked in the Shopify feed, so Net = Gross.
//   Orders       = distinct Shopify orders.

function fmtDot(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

export async function loadShopifySkuPeriodData(opts: { periods: PeriodWindow[] }): Promise<WeeklySkuPeriodData> {
  const { periods } = opts;
  if (periods.length === 0) throw new Error("loadShopifySkuPeriodData: no periods");
  const rangeStart = periods[0].start;
  const rangeEnd = periods[periods.length - 1].end;
  const dataPulledAt = new Date().toISOString();
  const periodForDate = (d: string) => periods.find((p) => d >= p.start && d <= p.end);

  const { fetchShopifyOrders } = await import("@/lib/shopifyOrders");
  const allOrders = await fetchShopifyOrders();
  const inRange = allOrders.filter((o) => o.order_date >= rangeStart && o.order_date <= rangeEnd);
  const cancelledInRange = inRange.filter((o) => o.is_cancelled).length;
  const lines = shopifyLinesFromOrders(inRange);

  const latest = allOrders.reduce<string | null>((m, o) => (!m || o.order_date > m ? o.order_date : m), null);
  const dataThrough = latest;
  const staleDays = dataThrough
    ? Math.max(0, Math.round((Date.parse(`${rangeEnd}T00:00:00Z`) - Date.parse(`${dataThrough}T00:00:00Z`)) / 86_400_000))
    : 0;

  const stats = new Map<string, Map<string, { orders: number; totalSales: number }>>();
  const orderIdsBySkuPeriod = new Map<string, Set<string>>();
  lines.forEach((l) => {
    const pd = periodForDate(l.order_date);
    if (!pd) return;
    let m = stats.get(l.key);
    if (!m) { m = new Map(); stats.set(l.key, m); }
    const s = m.get(pd.label) || { orders: 0, totalSales: 0 };
    s.orders += l.quantity;
    s.totalSales += l.sales;
    m.set(pd.label, s);
    const k = `${l.key}|${pd.label}`;
    let ids = orderIdsBySkuPeriod.get(k);
    if (!ids) { ids = new Set(); orderIdsBySkuPeriod.set(k, ids); }
    ids.add(l.order_id);
  });

  const products: ProductRow[] = [];
  const catBySku = new Map<string, string>();
  stats.forEach((periodMap, key) => {
    const p: ProductRow = { sku: key, name: key, periods: {}, grandTotalSales: 0, hasActivity: true };
    periods.forEach((pd) => {
      const raw = periodMap.get(pd.label);
      if (!raw) return;
      const price = raw.orders > 0 ? raw.totalSales / raw.orders : 0;
      p.periods[pd.label] = { orders: raw.orders, allReturns: 0, returns: 0, totalOrders: raw.orders, price, totalSales: raw.totalSales, grossSales: raw.totalSales };
      p.grandTotalSales += raw.totalSales;
    });
    const cat = categorizeTitle(key, undefined, undefined);
    catBySku.set(key, cat === "Other" ? "Uncategorised" : cat);
    products.push(p);
  });

  const visibleRows = products.filter((p) => catBySku.get(p.sku) !== "Discontinued").sort((a, b) => b.grandTotalSales - a.grandTotalSales);
  const categoryAgg = new Map<string, { periods: Record<string, { sales: number; units: number }>; grandSales: number; grandUnits: number }>();
  visibleRows.forEach((p) => {
    const cat = catBySku.get(p.sku)!;
    let c = categoryAgg.get(cat);
    if (!c) { c = { periods: {}, grandSales: 0, grandUnits: 0 }; categoryAgg.set(cat, c); }
    periods.forEach((pd) => {
      const s = p.periods[pd.label];
      if (!s) return;
      const cur = c!.periods[pd.label] || { sales: 0, units: 0 };
      cur.sales += s.totalSales; cur.units += s.orders;
      c!.periods[pd.label] = cur;
      c!.grandSales += s.totalSales; c!.grandUnits += s.orders;
    });
  });
  const periodTotals = periods.map((pd) => {
    const t = { label: pd.label, start: pd.start, end: pd.end, orders: 0, allReturns: 0, customerReturns: 0, totalOrders: 0, totalSales: 0 };
    visibleRows.forEach((p) => {
      const s = p.periods[pd.label];
      if (!s) return;
      t.orders += s.orders; t.totalOrders += s.totalOrders; t.totalSales += s.totalSales;
    });
    return t;
  });
  const categoryRank = new Map<string, number>();
  [...categoryAgg.entries()].sort((a, b) => b[1].grandSales - a[1].grandSales).forEach(([n], i) => categoryRank.set(n, i));
  const rowsByCategory = [...visibleRows].sort((a, b) => {
    const ra = categoryRank.get(catBySku.get(a.sku) || "") ?? 999, rb = categoryRank.get(catBySku.get(b.sku) || "") ?? 999;
    return ra !== rb ? ra - rb : b.grandTotalSales - a.grandTotalSales;
  });

  // Shopify order numbers missing from the live feed whose dates (between their neighbours) touch this
  // report's range — orders the feed never received, so their sales are not in this report.
  const gaps = shopifyOrderNumberGaps(allOrders).filter((g) => g.before >= rangeStart && g.after <= rangeEnd);
  const returnCoverageWarnings = [
    ...(gaps.length
      ? [`⚠ DATA NOT AVAILABLE — ${gaps.length} Shopify order number(s) are missing from the live feed for this period: ${gaps.slice(0, 40).map((g) => `#${g.number}`).join(", ")}${gaps.length > 40 ? " …" : ""}. Shopify numbers orders consecutively, so these are orders the webhook never received (placed before it went live on 23 Oct 2026 and not changed since). Their sales are NOT in this report — they are missing data, not zero sales.`]
      : []),
    `Website = Shopify only (live orders, read as the Shopify tab reads them). ${cancelledInRange} cancelled order(s) in this range are left out. Returns are not in the Shopify feed, so Net = Gross. WooCommerce (the old site) is not included.`,
    ...(staleDays > 0 && dataThrough ? [`⚠ Shopify orders only reach ${fmtDot(dataThrough)}, but the report runs to ${fmtDot(rangeEnd)}.`] : []),
  ];

  return {
    dataPulledAt, dataThrough, staleDays, returnCoverageWarnings,
    visibleRows, rowsByCategory, catBySku, categoryAgg, periodTotals,
    stockOf: () => undefined, adsOf: () => undefined, hasAdData: false,
    orderCountOf: (sku: string, label: string) => orderIdsBySkuPeriod.get(`${sku}|${label}`)?.size || 0,
    orderIdsBySkuPeriod,
  };
}
