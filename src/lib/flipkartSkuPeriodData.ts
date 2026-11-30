import { fetchAllRows } from "@/lib/amazonReportShared";
import { EXCLUDED_CATEGORIES, type PeriodWindow, type ProductRow } from "@/lib/amazonSkuPeriodData";
import { fetchMisFkOrders, fetchMisFkReturns } from "@/lib/misAdapters";
import { dedupeFkOrderLines, isFkCancelled, fkOrderIdOf } from "@/lib/flipkartOrderRules";
import { dedupeFkReturns } from "@/lib/flipkartReturnRules";
import { categorizeTitle, resolveProductName } from "@/lib/categoryMap";
import { fetchMasterSkuidMap, buildMasterSkuidResolver } from "@/lib/masterProductSkuid";
import { fetchProductMarketingMap, buildProductMarketingResolver } from "@/lib/productMarketingUpload";
import type { WeeklySkuPeriodData } from "@/lib/weeklySalesExport";

// Flipkart's counterpart of loadAmazonSkuPeriodData / loadMeeshoSkuPeriodData / loadBarmSkuPeriodData
// — the same per-SKU per-period shape, so the Weekly / Monthly Sales Report (channelSalesReportExport.ts)
// reads Flipkart exactly like the other three marketplaces. Same rules as the Flipkart Weekly Sales
// Report and Overview:
//
//   Orders (units)   = fk_orders units, one copy per order line at its latest status, cancelled excluded.
//   All Returns      = fk_returns units by Return Requested Date, one copy per return.
//   Customer Returns = the returns whose Return Type is customer_return (courier returns excluded).
//   Total Orders     = Units − All Returns (not floored, like Amazon).
//   Price            = the current listing price (barm_flipkart_listings) — the order report has no money.
//   Gross Sales      = Price × Units;  Total Sales (net) = Price × Total Orders.
//   Distinct orders  = Flipkart order IDs.

function fmtDot(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

export async function loadFlipkartSkuPeriodData(opts: { periods: PeriodWindow[] }): Promise<WeeklySkuPeriodData> {
  const { periods } = opts;
  if (periods.length === 0) throw new Error("loadFlipkartSkuPeriodData: no periods");
  const rangeStart = periods[0].start;
  const rangeEnd = periods[periods.length - 1].end;
  const dataPulledAt = new Date().toISOString();
  const periodForDate = (dayIso: string | null | undefined): PeriodWindow | undefined =>
    dayIso ? periods.find((p) => dayIso.slice(0, 10) >= p.start && dayIso.slice(0, 10) <= p.end) : undefined;

  const [orderRowsAll, returnRowsAll, listingRows, masterSkuid, productMarketing] = await Promise.all([
    fetchMisFkOrders((q) => q.gte("order_date", rangeStart).lte("order_date", rangeEnd)),
    fetchMisFkReturns((q) => q.gte("return_requested_date", rangeStart).lte("return_requested_date", rangeEnd)).catch(() => []),
    fetchAllRows("barm_flipkart_listings", (q) => q).catch(() => []),
    fetchMasterSkuidMap(),
    fetchProductMarketingMap(),
  ]);
  const { resolveName: resolveSkuidName } = buildMasterSkuidResolver(masterSkuid);
  const { resolveName: resolveMarketingName } = buildProductMarketingResolver(productMarketing);
  const resolveMasterName = (sku: string, fallback: string) => resolveMarketingName(sku, resolveSkuidName(sku, fallback));

  const { rows: orderRows, stats } = dedupeFkOrderLines(orderRowsAll);
  const { rows: returnRows, duplicates: returnDuplicates } = dedupeFkReturns(returnRowsAll);

  const orderDates = orderRows.map((r) => String(r.order_date || "").slice(0, 10)).filter(Boolean).sort();
  const dataThrough = orderDates.length ? orderDates[orderDates.length - 1] : null;
  const staleDays = dataThrough
    ? Math.max(0, Math.round((Date.parse(`${rangeEnd}T00:00:00Z`) - Date.parse(`${dataThrough}T00:00:00Z`)) / 86_400_000))
    : 0;

  const priceBySku = new Map<string, number>();
  const nameBySku = new Map<string, string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (listingRows as any[]).forEach((r) => {
    const sku = String(r.seller_sku_id || "").trim();
    if (!sku) return;
    const price = Number(r.selling_price) || 0;
    if (price > 0 && !priceBySku.has(sku)) priceBySku.set(sku, price);
    if (r.product_title && !nameBySku.has(sku)) nameBySku.set(sku, String(r.product_title));
  });

  const stats2 = new Map<string, Map<string, { orders: number; allReturns: number; returns: number }>>();
  const ensure = (sku: string, label: string) => {
    let m = stats2.get(sku);
    if (!m) { m = new Map(); stats2.set(sku, m); }
    let s = m.get(label);
    if (!s) { s = { orders: 0, allReturns: 0, returns: 0 }; m.set(label, s); }
    return s;
  };
  const orderIdsBySkuPeriod = new Map<string, Set<string>>();
  orderRows.forEach((r) => {
    const sku = String(r.sku || "").trim();
    const pd = periodForDate(r.order_date);
    if (!sku || !pd || isFkCancelled(r.order_item_status)) return;
    if (r.product_title && !nameBySku.has(sku)) nameBySku.set(sku, String(r.product_title));
    ensure(sku, pd.label).orders += Number(r.quantity) || 0;
    const key = `${sku}|${pd.label}`;
    let ids = orderIdsBySkuPeriod.get(key);
    if (!ids) { ids = new Set(); orderIdsBySkuPeriod.set(key, ids); }
    ids.add(fkOrderIdOf(r));
  });
  returnRows.forEach((r) => {
    const sku = String(r.sku || "").trim();
    const pd = periodForDate(r.return_requested_date);
    if (!sku || !pd) return;
    if (r.product_title && !nameBySku.has(sku)) nameBySku.set(sku, String(r.product_title));
    const qty = Number(r.quantity) || 0;
    const s = ensure(sku, pd.label);
    s.allReturns += qty;
    if (String(r.return_type || "").trim().toLowerCase() === "customer_return") s.returns += qty;
  });

  const products: ProductRow[] = [];
  const catBySku = new Map<string, string>();
  stats2.forEach((periodMap, sku) => {
    const rawName = nameBySku.get(sku) || sku;
    const p: ProductRow = { sku, name: resolveMasterName(sku, resolveProductName(rawName, sku) || rawName), periods: {}, grandTotalSales: 0, hasActivity: true };
    const price = priceBySku.get(sku) || 0;
    periods.forEach((pd) => {
      const raw = periodMap.get(pd.label);
      if (!raw) return;
      const totalOrders = raw.orders - raw.allReturns;
      const totalSales = price * totalOrders;
      p.periods[pd.label] = { orders: raw.orders, allReturns: raw.allReturns, returns: raw.returns, totalOrders, price, totalSales, grossSales: price * raw.orders };
      p.grandTotalSales += totalSales;
    });
    catBySku.set(sku, categorizeTitle(p.name, undefined, sku));
    products.push(p);
  });

  const rows = products.sort((a, b) => b.grandTotalSales - a.grandTotalSales);
  const visibleRows = rows.filter((p) => !EXCLUDED_CATEGORIES.has(catBySku.get(p.sku) || "Other"));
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
      t.orders += s.orders; t.allReturns += s.allReturns; t.customerReturns += s.returns; t.totalOrders += s.totalOrders; t.totalSales += s.totalSales;
    });
    return t;
  });
  const categoryRank = new Map<string, number>();
  [...categoryAgg.entries()].sort((a, b) => b[1].grandSales - a[1].grandSales).forEach(([n], i) => categoryRank.set(n, i));
  const rowsByCategory = [...visibleRows].sort((a, b) => {
    const ra = categoryRank.get(catBySku.get(a.sku) || "") ?? 999, rb = categoryRank.get(catBySku.get(b.sku) || "") ?? 999;
    return ra !== rb ? ra - rb : b.grandTotalSales - a.grandTotalSales;
  });

  const unpriced = visibleRows.filter((p) => !priceBySku.has(p.sku) && periods.some((pd) => (p.periods[pd.label]?.orders || 0) > 0));
  const filledDays = [...new Set(orderRowsAll.filter((r) => (r.raw as Record<string, unknown> | undefined)?.source === "daily_upload").map((r) => String(r.order_date).slice(0, 10)))].sort();
  const returnCoverageWarnings = [
    ...(filledDays.length ? [`ℹ Flipkart orders for ${filledDays.map(fmtDot).join(", ")} are missing from the ERP feed (fk_orders), so they were taken from the daily Flipkart upload (barm_daily_fk_orders). On days both sources cover, the upload has about 1% fewer non-cancelled lines than the ERP feed, so these days may read slightly low.`] : []),
    `Flipkart de-duplication: ${stats.input} order rows read, ${stats.output} order lines kept (${stats.olderSnapshots} older copies, ${stats.exactRepeats} repeats, ${stats.skeletons} rows without an order item ID); ${returnDuplicates} repeated return rows dropped.`,
    ...(unpriced.length
      ? [`⚠ ${unpriced.length} Flipkart SKU(s) with orders have no listing price in barm_flipkart_listings, so their sales read ₹0: ${unpriced.slice(0, 15).map((p) => p.sku).join(", ")}${unpriced.length > 15 ? " …" : ""}.`]
      : []),
    ...(staleDays > 0 && dataThrough ? [`⚠ Flipkart orders only reach ${fmtDot(dataThrough)}, but the report runs to ${fmtDot(rangeEnd)}.`] : []),
  ];

  return {
    dataPulledAt, dataThrough, staleDays, returnCoverageWarnings,
    visibleRows, rowsByCategory, catBySku, categoryAgg, periodTotals,
    stockOf: () => undefined, adsOf: () => undefined, hasAdData: false,
    orderCountOf: (sku: string, label: string) => orderIdsBySkuPeriod.get(`${sku}|${label}`)?.size || 0,
    orderIdsBySkuPeriod,
  };
}
