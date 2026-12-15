import { erpThroughDate, adWindowEnd, clipAdRows, missingAdDays, adWindowWarnings } from "@/lib/erpAdWindowRules";
import { fetchAllRows } from "@/lib/amazonReportShared";
import { EXCLUDED_CATEGORIES, type PeriodWindow, type ProductRow } from "@/lib/amazonSkuPeriodData";
import { fetchMeeshoOrderRows, fetchMeeshoReturnRows } from "@/lib/meeshoBarmOrd";
import { isMeeshoCancelled } from "@/lib/meeshoOrderRules";
import { buildMeeshoPriceIndex } from "@/lib/meeshoPriceRules";
import { erpFeedLagWarning, expectedErpThrough } from "@/lib/erpFeedRules";
import { istToday } from "@/lib/amazonOrderTimeRules";
import { categorizeTitle, resolveProductName } from "@/lib/categoryMap";
import { fetchProductMasterMap, buildProductMasterResolver } from "@/lib/productMasterUpload";
import { fetchMasterSkuidMap, buildMasterSkuidResolver } from "@/lib/masterProductSkuid";
import { fetchProductMarketingMap, buildProductMarketingResolver } from "@/lib/productMarketingUpload";
import type { WeeklySkuPeriodData } from "@/lib/weeklySalesExport";

// Meesho's counterpart of loadAmazonSkuPeriodData — the same per-SKU per-period shape, so the
// Meesho Weekly Sales Report runs through weeklySalesExport.ts's exact sheets and formulas (the
// seller asked for Meesho to be calculated the same way as the Amazon weekly report, 29 Sep 2026).
//
//   Orders           = units in meesho_barm_ord, every status except CANCELLED, by Order Date.
//   All Returns      = units in meesho_barm_return_intransit / _ofd / _delivered, each Suborder
//                      Number once, by Return Created Date (customer returns and courier RTO).
//   Customer Returns = the "Customer Return" rows of All Returns (courier RTO excluded), like Amazon.
//   Total Orders     = Orders − All Returns, floored at 0 per SKU.
//   Gross Sales      = Σ Quantity × Supplier Listed Price (Incl. GST + Commission) over that
//                      period's non-cancelled order rows (PeriodStats.grossSales).
//   Price            = Gross Sales ÷ Orders (average listed price per unit).
//   Total Sales      = NET = Price × Total Orders — what Growth % and every decision use.
// Distinct orders are counted by the order number before the "_n" line suffix of Sub Order No.
// Meesho has no stock data here, so stockOf is always undefined (the Low Stock reason never fires).

function fmtDot(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

export async function loadMeeshoSkuPeriodData(opts: { periods: PeriodWindow[]; /** Weekly / Historical: meesho_barm_ord only (user rule 9 Dec 2026). */ erpOnly?: boolean; /** Weekly / Historical (user rule 15 Dec 2026): ad rows after the last ERP order day are dropped; missing ad days inside it are flagged. */ alignAdsToErp?: boolean }): Promise<WeeklySkuPeriodData & { cancelledOrdersByPeriod: Map<string, Set<string>>; orderDays: string[]; priceOf: (sku: string, start: string, end: string) => { price: number; source: string }; adSkus: string[] }> {
  const { periods } = opts;
  if (periods.length === 0) throw new Error("loadMeeshoSkuPeriodData: no periods");
  const rangeStart = periods[0].start;
  const rangeEnd = periods[periods.length - 1].end;
  const dataPulledAt = new Date().toISOString();
  const periodForDate = (dayIso: string | null): PeriodWindow | undefined =>
    dayIso ? periods.find((p) => dayIso >= p.start && dayIso <= p.end) : undefined;

  // eslint-disable-next-line prefer-const
  let [orderRows, returnRows, adRows, productMaster, masterSkuid, productMarketing] = await Promise.all([
    fetchMeeshoOrderRows({ erpOnly: !!opts.erpOnly }),
    fetchMeeshoReturnRows(),
    fetchAllRows("barm_daily_ms_barm_ads", (q) => q.gte("report_date", rangeStart).lte("report_date", rangeEnd)).catch(() => []),
    fetchProductMasterMap(),
    fetchMasterSkuidMap(),
    fetchProductMarketingMap(),
  ]);
  const { resolveName: resolveBarmName, resolveCategory: resolveBarmCategory } = buildProductMasterResolver(productMaster);
  const { resolveName: resolveSkuidName, resolveCategory: resolveSkuidCategory } = buildMasterSkuidResolver(masterSkuid);
  const { resolveName: resolveMarketingName, resolveCategory: resolveMarketingCategory } = buildProductMarketingResolver(productMarketing);
  const resolveMasterName = (sku: string, fallback: string) =>
    resolveMarketingName(sku, resolveSkuidName(sku, resolveBarmName(sku, fallback)));
  const resolveMasterCategory = (sku: string, fallback: string) =>
    resolveMarketingCategory(sku, resolveSkuidCategory(sku, resolveBarmCategory(sku, fallback)));

  const orderDates = orderRows.map((r) => r.order_date).filter((d): d is string => !!d).sort();
  const dataThrough = orderDates.length ? orderDates[orderDates.length - 1] : null;
  const staleDays = dataThrough
    ? Math.max(0, Math.round((Date.parse(`${rangeEnd}T00:00:00Z`) - Date.parse(`${dataThrough}T00:00:00Z`)) / 86_400_000))
    : 0;
  const adAlignWarnings: string[] = [];
  if (opts.alignAdsToErp) {
    const erpThrough = erpThroughDate(orderDates);
    const adEnd = adWindowEnd(rangeEnd, erpThrough);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adDate = (r: any) => r.report_date;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adMaxDay = (adRows as any[]).map((r) => String(adDate(r) ?? "").slice(0, 10)).filter(Boolean).sort().pop() ?? null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    adRows = clipAdRows(adRows as any[], adDate, rangeStart, adEnd);
    adAlignWarnings.push(...adWindowWarnings({
      platform: "Meesho", selectedEnd: rangeEnd, erpThrough, adMaxDay,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      missing: missingAdDays((adRows as any[]).map(adDate), rangeStart, adEnd),
    }));
  }
  const returnDates = returnRows.map((r) => r.return_created_date).filter((d): d is string => !!d).sort();
  const returnsThrough = returnDates.length ? returnDates[returnDates.length - 1] : null;
  const returnCoverageWarnings: string[] =
    returnsThrough && returnsThrough < rangeEnd
      ? [
          `⚠ Meesho returns (meesho_barm_return_* tables) only reach ${fmtDot(returnsThrough)}, but the report runs to ${fmtDot(rangeEnd)}. All Returns and Customer Returns are understated for those days, so Total Orders and Total Sales are overstated.`,
        ]
      : [];

  returnCoverageWarnings.unshift(...adAlignWarnings);
  {
    const erpDays = orderRows.filter((r) => r.source === "erp").map((r) => r.order_date).filter((d): d is string => !!d).sort();
    const today = istToday();
    const lag = rangeEnd >= expectedErpThrough(today) ? erpFeedLagWarning("meesho_barm_ord", erpDays[erpDays.length - 1] ?? null, today) : null;
    if (lag) returnCoverageWarnings.push(lag);
  }

  const nameBySku = new Map<string, string>();
  const statsBySkuPeriod = new Map<string, Map<string, { orders: number; allReturns: number; returns: number; totalSales: number }>>();
  const ensurePeriodStat = (sku: string, label: string) => {
    let m = statsBySkuPeriod.get(sku);
    if (!m) { m = new Map(); statsBySkuPeriod.set(sku, m); }
    let s = m.get(label);
    if (!s) { s = { orders: 0, allReturns: 0, returns: 0, totalSales: 0 }; m.set(label, s); }
    return s;
  };
  const orderIdsBySkuPeriod = new Map<string, Set<string>>();
  const orderCountOf = (sku: string, label: string) => orderIdsBySkuPeriod.get(`${sku}|${label}`)?.size || 0;
  // Orders with a cancelled line, per period (the Overall page counts the ones with no live line).
  const cancelledOrdersByPeriod = new Map<string, Set<string>>();

  // Shared Meesho price rule (meeshoPriceRules.ts) over every order on file.
  const priceOf = buildMeeshoPriceIndex(orderRows.map((r) => ({ sku: r.sku, order_date: r.order_date, quantity: r.quantity, supplier_listed_price: r.supplier_listed_price, cancelled: isMeeshoCancelled(r.order_status) })));
  // Latest listed price per SKU, for an order line that carries no listed price of its own.
  const latestPriceBySku = new Map<string, { date: string; price: number }>();
  orderRows.forEach((r) => {
    if (!r.sku) return;
    if (r.product_name && !nameBySku.has(r.sku)) nameBySku.set(r.sku, r.product_name);
    const price = Number(r.supplier_listed_price) || 0;
    const date = r.order_date || "";
    const prev = latestPriceBySku.get(r.sku);
    if (price > 0 && (!prev || date > prev.date)) latestPriceBySku.set(r.sku, { date, price });
  });

  orderRows.forEach((r) => {
    const pd = periodForDate(r.order_date);
    if (!r.sku || !pd) return;
    if (isMeeshoCancelled(r.order_status)) {
      // Order number = Sub Order No without its "_n" line suffix — the same key as orderIdsBySkuPeriod
      // below. The suffix pattern used to read /_d+$/ (no backslash), so "123_1" never matched a live
      // order "123" and every cancelled line counted as a cancelled order on the Overall page.
      const set = cancelledOrdersByPeriod.get(pd.label) ?? new Set<string>();
      set.add(r.sub_order_no.replace(/_\d+$/, ""));
      cancelledOrdersByPeriod.set(pd.label, set);
      return;
    }
    const qty = Number(r.quantity) || 0;
    const s = ensurePeriodStat(r.sku, pd.label);
    s.orders += qty;
    s.totalSales += qty * (Number(r.supplier_listed_price) || latestPriceBySku.get(r.sku)?.price || 0);
    const key = `${r.sku}|${pd.label}`;
    let ids = orderIdsBySkuPeriod.get(key);
    if (!ids) { ids = new Set(); orderIdsBySkuPeriod.set(key, ids); }
    ids.add(r.sub_order_no.replace(/_\d+$/, ""));
  });

  returnRows.forEach((r) => {
    const pd = periodForDate(r.return_created_date);
    if (!r.sku || !pd) return;
    if (r.product_name && !nameBySku.has(r.sku)) nameBySku.set(r.sku, r.product_name);
    const s = ensurePeriodStat(r.sku, pd.label);
    s.allReturns += r.quantity;
    if (r.type_of_return.trim().toLowerCase() === "customer return") s.returns += r.quantity;
  });

  const adsBySkuPeriod = new Map<string, { spend: number; adSales: number; clicks: number; impressions: number; adUnits: number }>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (adRows as any[]).forEach((r) => {
    const sku = String(r.sku || "").trim();
    const pd = periodForDate(r.report_date ? String(r.report_date).slice(0, 10) : null);
    if (!sku || !pd) return;
    const key = `${sku}|${pd.label}`;
    const cur = adsBySkuPeriod.get(key) || { spend: 0, adSales: 0, clicks: 0, impressions: 0, adUnits: 0 };
    cur.spend += Number(r.spend) || 0;
    cur.clicks += Number(r.clicks) || 0;
    cur.impressions += Number(r.views) || 0;
    // Orders the ad report credits to the ad (Historical 7/30 report's CPC/ACOS only).
    cur.adUnits += Number(r.orders_by_ad) || 0;
    adsBySkuPeriod.set(key, cur);
  });
  const adsOf = (sku: string, label: string) => adsBySkuPeriod.get(`${sku}|${label}`);
  const hasAdData = adRows.length > 0;
  const stockOf = (_sku: string): number | undefined => undefined;

  const products = new Map<string, ProductRow>();
  statsBySkuPeriod.forEach((periodMap, sku) => {
    const rawName = nameBySku.get(sku) || sku;
    const p: ProductRow = {
      sku,
      name: resolveMasterName(sku, resolveProductName(rawName, sku) || rawName),
      periods: {},
      grandTotalSales: 0,
      hasActivity: true,
    };
    periods.forEach((pd) => {
      const raw = periodMap.get(pd.label);
      if (!raw) return;
      // Net Sales = Price × Total Orders, Total Orders floored at 0 (the seller's rule, 29 Sep
      // 2026); gross (Quantity × Supplier Listed Price, before returns) is kept alongside.
      const totalOrders = Math.max(0, raw.orders - raw.allReturns);
      const price = raw.orders > 0 ? raw.totalSales / raw.orders : 0;
      const totalSales = price * totalOrders;
      p.periods[pd.label] = { orders: raw.orders, allReturns: raw.allReturns, returns: raw.returns, totalOrders, price, totalSales, grossSales: raw.totalSales };
      p.grandTotalSales += totalSales;
    });
    // A period with no sale takes the shared Meesho price rule's fallback (meeshoPriceRules.ts: the
    // latest earlier order's listed price) — the same price the Daily Ad Spend and Historical reports use.
    periods.forEach((pd) => {
      const stat = p.periods[pd.label];
      if (stat && stat.price === 0) stat.price = priceOf(sku, pd.start, pd.end).price;
    });
    products.set(sku, p);
  });

  const rows = [...products.values()].sort((a, b) => b.grandTotalSales - a.grandTotalSales);
  const categoryAgg = new Map<string, { periods: Record<string, { sales: number; units: number }>; grandSales: number; grandUnits: number }>();
  const catBySku = new Map<string, string>();
  rows.forEach((p) => {
    const cat = resolveMasterCategory(p.sku, categorizeTitle(p.name, undefined, p.sku));
    catBySku.set(p.sku, cat);
    let c = categoryAgg.get(cat);
    if (!c) { c = { periods: {}, grandSales: 0, grandUnits: 0 }; categoryAgg.set(cat, c); }
    periods.forEach((pd) => {
      const stat = p.periods[pd.label];
      if (!stat) return;
      const cur = c!.periods[pd.label] || { sales: 0, units: 0 };
      cur.sales += stat.totalSales;
      cur.units += stat.orders;
      c!.periods[pd.label] = cur;
      c!.grandSales += stat.totalSales;
      c!.grandUnits += stat.orders;
    });
  });

  const visibleRows = rows.filter((p) => !EXCLUDED_CATEGORIES.has(catBySku.get(p.sku) || "Other"));
  const periodTotals = periods.map((pd) => {
    const t = { label: pd.label, start: pd.start, end: pd.end, orders: 0, allReturns: 0, customerReturns: 0, totalOrders: 0, totalSales: 0 };
    visibleRows.forEach((p) => {
      const s = p.periods[pd.label];
      if (!s) return;
      t.orders += s.orders;
      t.allReturns += s.allReturns;
      t.customerReturns += s.returns;
      t.totalOrders += s.totalOrders;
      t.totalSales += s.totalSales;
    });
    return t;
  });

  const categoryRank = new Map<string, number>();
  [...categoryAgg.entries()].sort((a, b) => b[1].grandSales - a[1].grandSales).forEach(([name], i) => categoryRank.set(name, i));
  const rowsByCategory = [...visibleRows].sort((a, b) => {
    const ra = categoryRank.get(catBySku.get(a.sku) || "") ?? 999;
    const rb = categoryRank.get(catBySku.get(b.sku) || "") ?? 999;
    if (ra !== rb) return ra - rb;
    return b.grandTotalSales - a.grandTotalSales;
  });

  return {
    dataPulledAt, dataThrough, staleDays, returnCoverageWarnings,
    visibleRows, rowsByCategory, catBySku, categoryAgg, periodTotals,
    stockOf, adsOf, hasAdData, orderCountOf, priceOf, orderIdsBySkuPeriod, cancelledOrdersByPeriod,
    /** Every SKU with an ad row in any period — including SKUs with spend and no sale, which have no visible row. */
    adSkus: [...new Set([...adsBySkuPeriod.keys()].map((k) => k.slice(0, k.lastIndexOf("|"))))],
    /** Days that have at least one order (for the report's data-completeness check). */
    orderDays: [...new Set(orderDates)],
  };
}
