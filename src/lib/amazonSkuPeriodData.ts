import { fetchAllRows, isGenuineAmReturn, isGenuineFbaReturn } from "@/lib/historicalAnalysisReportExport";
import { istDayWindowUtc, istDateOnly, isStandardOrderId, fetchAllRowsKeyset } from "@/lib/amazonReportShared";
import { erpThroughDate, adWindowEnd, clipAdRows, missingAdDays, adWindowWarnings } from "@/lib/erpAdWindowRules";
import { dedupeSellerFlexReturns, spCampaignDays, isSplitCoveredCampaignRow } from "@/lib/amazonSpendRules";
import { amazonAdRowsForReports, allocateCampaignSpend } from "@/lib/amazonAdSourceRules";
import { fetchMisAmazonOrders, fetchMisAmazonReturns, fetchMisFbaReturns, fetchMisSellerFlexReturns, fetchAllMisReportDataInfo } from "@/lib/misAdapters";
import { staleSourceWarnings } from "@/lib/reportCoverage";
import { categorizeTitle, resolveProductName } from "@/lib/categoryMap";
import { fetchProductMasterMap, buildProductMasterResolver } from "@/lib/productMasterUpload";
import { fetchMasterSkuidMap, buildMasterSkuidResolver, fetchMasterSkuidAmazonCatalog } from "@/lib/masterProductSkuid";
import { fetchProductMarketingMap, buildProductMarketingResolver } from "@/lib/productMarketingUpload";
import { returnsOnlyPrice, returnUnitValue, periodFigures, orderLineGross } from "@/lib/amazonReturnRules";
import { erpFeedLagWarning, expectedErpThrough } from "@/lib/erpFeedRules";
import { istToday } from "@/lib/amazonOrderTimeRules";
import { weeklyReturnsBySkuPeriod, type WeeklyReturnRow } from "@/lib/weeklyReturnsRules";
import { medianUnitSalePriceBySku, reportPrice } from "@/lib/historicalReportRules";

// Per-SKU, per-period Amazon sales figures from the app's synced MIS tables (orders, AM/FBA/
// SellerFlex returns) — never live SellerMate. Shared by the Weekly Sales Report (two periods:
// last week / this week, weeklySalesExport.ts) and the Amazon Daily/Weekly/Monthly Sales report
// (any number of periods from buildPeriods, amazonSalesExport.ts), so both compute Orders, All
// Returns, Customer Returns, Total Orders, Price and Total Sales identically. Periods must be
// consecutive and non-overlapping; every row is fetched once over [first start, last end] and
// bucketed by IST calendar day in memory.

export interface PeriodWindow {
  label: string;
  start: string;
  end: string;
}

export interface PeriodStats {
  orders: number; // units ordered
  allReturns: number; // every return reported, including courier RTO/undeliverable
  returns: number; // genuine customer returns only
  totalOrders: number;
  price: number;
  totalSales: number;
  /** Only for channels whose weekly report shows a separate gross column (Meesho). */
  grossSales?: number;
  /** Flipkart only: actual Buyer Invoice Amount of this period's order lines that have been invoiced
   *  (flipkart_monthly_mis_input), their units, and the units / listing-price value of lines with no
   *  invoice data yet. */
  invoicedSales?: number;
  invoicedUnits?: number;
  uninvoicedUnits?: number;
  uninvoicedValue?: number;
}

export interface ProductRow {
  sku: string;
  name: string;
  periods: Record<string, PeriodStats>;
  grandTotalSales: number;
  // False for a row seeded purely from the product catalog with zero orders in every period —
  // kept out of Growth Summary/decliner analysis (nothing to analyze) but still shown on the
  // Amazon Sales sheet, at the bottom, so the seller can see what isn't selling.
  hasActivity: boolean;
}

const ZERO_PERIOD_STATS: PeriodStats = { orders: 0, allReturns: 0, returns: 0, totalOrders: 0, price: 0, totalSales: 0 };

function fmtDot(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

export const EXCLUDED_CATEGORIES = new Set(["Discontinued", "Other"]);

export async function loadAmazonSkuPeriodData(opts: {
  periods: PeriodWindow[];
  // Sponsored Products spend/clicks per SKU per period (adsOf/hasAdData) — only the weekly
  // report's insights use it, so callers that don't can skip the fetch.
  includeAds?: boolean;
  // Stock on hand (the inventory ledger, ~73k rows) — only the reports' "Low stock" reason uses it,
  // so the Overall summary skips it; stock then reads as unknown, never as 0.
  includeStock?: boolean;
  // Overall page only: days after the last MIS amazon_orders day are read from the daily "Last 7
  // days" upload (barm_daily_am_orders) instead of showing ₹0 — see dailyOrderFallbackRules.ts.
  /** @deprecated No effect: every report now gets the daily-upload fill per order, inside
   *  fetchMisAmazonOrders (misAdapters.ts). Kept so existing callers still compile. */
  fillFromDailyUpload?: boolean;
  /** Weekly / Historical (user rule 9 Dec 2026): ERP amazon_orders ONLY, never filled from the daily upload. */
  erpOnly?: boolean;
  /** Weekly / Historical (user rule 15 Dec 2026): the ERP order days decide the range, so ad rows after the last ERP
   *  order day are dropped and ad days missing inside it are flagged (erpAdWindowRules.ts). */
  alignAdsToErp?: boolean;
}) {
  const { periods, includeAds = true, includeStock = true } = opts;
  if (periods.length === 0) throw new Error("loadAmazonSkuPeriodData: no periods");
  const rangeStart = periods[0].start;
  const rangeEnd = periods[periods.length - 1].end;
  // Stamped once at the moment this build reads its source tables, written to
  // the report's Notes sheet — the same field historicalAnalysisReportExport.ts
  // carries, so the two reports' generation times can be compared directly
  // instead of assuming any per-SKU drift between them is a bug.
  const dataPulledAt = new Date().toISOString();
  const periodForDate = (dayIso: string): PeriodWindow | undefined =>
    periods.find((p) => dayIso >= p.start && dayIso <= p.end);

  // Both windows' order/return timestamps are bucketed by IST calendar day
  // (istDayWindowUtc), not the raw UTC instant — matching
  // historicalAnalysisReportExport.ts's own convention (see amazonReportShared.ts's
  // comment: truncating the UTC instant directly puts any row from ~18:30 UTC
  // onward on the wrong, earlier calendar day). The two reports used to disagree
  // by a handful of units on exactly the SKUs with orders/returns near midnight
  // IST, because this file bucketed by the raw UTC purchase_date/return_date
  // while the Historical report already shifted into IST.
  const ordersWindow = istDayWindowUtc(rangeStart, rangeEnd);
  const fbaReturnsWindow = istDayWindowUtc(rangeStart, rangeEnd);

  // How far each return source reaches, checked in parallel with the main fetch below.
  const coveragePromise = fetchAllMisReportDataInfo();
  // Fetch every relevant row once across the whole span of the periods, split by date in memory
  // below — same "fetch once, filter per window" approach historicalAnalysisReportExport.ts uses for its 30/7-day windows.
  const [orderRows, amReturnRows, fbaReturnRows, sfReturnRows, priceListingRows, ledgerRows, adSource, productMaster, masterSkuid, masterSkuidCatalog, productMarketing] = await Promise.all([
    fetchMisAmazonOrders((q) => q.gte("purchase_datetime", ordersWindow.gte).lt("purchase_datetime", ordersWindow.lt), { erpOnly: !!opts.erpOnly }),
    fetchMisAmazonReturns((q) => q.gte("return_request_date", rangeStart).lte("return_request_date", rangeEnd)),
    fetchMisFbaReturns((q) =>
      q.gte("return_date", fbaReturnsWindow.gte).lt("return_date", fbaReturnsWindow.lt)
    ),
    // SellerFlex (self-fulfilled) returns — a separate export from AM/FBA returns, with no order
    // overlap between them. Previously never fetched here, so SF-heavy SKUs (Insemination kit,
    // Ovulation thermometer) under-reported All Returns and over-reported Total Orders.
    fetchMisSellerFlexReturns((q) => q.gte("pickup_date", rangeStart).lte("pickup_date", rangeEnd)),
    fetchAllRows("barm_amazon_price_listing", (q) => q),
    // The ledger is a point-in-time snapshot of stock on hand, not a per-day history — it holds
    // whichever date the last upload covered, which is normally AFTER the report window. Filtering
    // it to `ledger_date <= rangeEnd` matched nothing, so every FBA SKU read as 0 units and
    // every decliner was labelled "Low stock — check replenishment" (A019-14 was flagged at 0 units
    // while actually holding 277). Take the whole snapshot and pick its latest date below.
    includeStock ? fetchAllRowsKeyset("barm_amazon_inventory_ledger", "msku,location,ledger_date,ending_balance", (q) => q.eq("disposition", "SELLABLE")) : Promise.resolve([]),
    // Sponsored-Products performance per advertised SKU per day — lets the category insights below
    // attribute a decline to ad pull-back rather than guessing. Optional: an account with no ads
    // uploaded simply yields no rows, and the campaign reason never fires.
    // Amazon ad rows from the SAME source as the platform totals (amazonAdRowsForReports): per day, the
    // daily combined upload (barm_daily_am_ads, deduplicated) when it has rows for that day, otherwise the
    // Upload-page cards (SP, SB, SD). One source per day, so no day is counted twice, and a day the cards
    // lack (e.g. after the SP/SB/SD cards stop) is still covered by the upload. SB/SD campaign rows get the
    // campaign-to-SKU map for the SKU split below.
    includeAds
      ? Promise.all([
          fetchAllRows("barm_amazon_sp_advertised_product", (q) => q.gte("report_date", rangeStart).lte("report_date", rangeEnd)),
          fetchAllRows("barm_amazon_sb_campaign", (q) => q.gte("report_date", rangeStart).lte("report_date", rangeEnd)),
          fetchAllRows("barm_amazon_sd_campaign", (q) => q.gte("report_date", rangeStart).lte("report_date", rangeEnd)),
          fetchAllRows("barm_amazon_campaign_sku_map", (q) => q, ["campaign_name", "sku"]),
          fetchAllRows("barm_daily_am_ads", (q) => q.gte("report_date", rangeStart).lte("report_date", rangeEnd)),
        ]).then(([sp, sb, sd, map, daily]) => {
          const src = amazonAdRowsForReports(sp, sb, sd, daily);
          return { adRows: src.spRows, campaignAdRows: { rows: [...src.sbRows, ...src.sdRows], map } };
        }).catch(() => ({ adRows: [], campaignAdRows: { rows: [], map: [] } }))
      : Promise.resolve({ adRows: [], campaignAdRows: { rows: [], map: [] } }),
    fetchProductMasterMap(),
    fetchMasterSkuidMap(),
    fetchMasterSkuidAmazonCatalog(),
    fetchProductMarketingMap(),
  ]);
  let { adRows, campaignAdRows } = adSource;
  const { resolveName: resolveBarmName, resolveCategory: resolveBarmCategory } = buildProductMasterResolver(productMaster);
  const { resolveName: resolveSkuidName, resolveCategory: resolveSkuidCategory } = buildMasterSkuidResolver(masterSkuid);
  const { resolveName: resolveMarketingName, resolveCategory: resolveMarketingCategory } = buildProductMarketingResolver(productMarketing);
  // master_product_marketing is the marketing team's freshest, most current master — checked
  // first; master_product_skuid and barm_product_master only fill in a SKU it doesn't have.
  const resolveMasterName = (sku: string, fallback: string) =>
    resolveMarketingName(sku, resolveSkuidName(sku, resolveBarmName(sku, fallback)));
  const resolveMasterCategory = (sku: string, fallback: string) =>
    resolveMarketingCategory(sku, resolveSkuidCategory(sku, resolveBarmCategory(sku, fallback)));

  // How far the uploaded/MIS-synced orders actually reach. If they stop
  // before the end of "this week", the current week is measured over fewer
  // days than the one it's compared against, and every Growth % reads
  // catastrophically negative for no reason other than missing data — see
  // the identical check in flipkartWeeklySalesExport.ts, which this mirrors.
  // fetchMisAmazonOrders adds verified daily-upload orders the ERP feed is missing (raw.source =
  // "daily_upload") — except with erpOnly (Weekly / Historical), which read the ERP feed only.
  const orderDates = orderRows.map((r) => r.purchase_date).filter((d): d is string => !!d).sort();
  const dataThrough = orderDates.length ? orderDates[orderDates.length - 1] : null;
  const staleDays = dataThrough
    ? Math.max(0, Math.round((Date.parse(`${rangeEnd}T00:00:00Z`) - Date.parse(`${dataThrough}T00:00:00Z`)) / 86_400_000))
    : 0;
  const adAlignWarnings: string[] = [];
  if (opts.alignAdsToErp && includeAds) {
    const adEnd = adWindowEnd(rangeEnd, erpThroughDate(orderDates));
    const dateOf = (r: { report_date?: unknown }) => r.report_date;
    const adMaxDay = [...adRows, ...campaignAdRows.rows].map((r) => String(dateOf(r) ?? "").slice(0, 10)).filter(Boolean).sort().pop() ?? null;
    adRows = clipAdRows(adRows, dateOf, rangeStart, adEnd);
    campaignAdRows = { ...campaignAdRows, rows: clipAdRows(campaignAdRows.rows, dateOf, rangeStart, adEnd) };
    adAlignWarnings.push(...adWindowWarnings({
      platform: "Amazon", selectedEnd: rangeEnd, erpThrough: erpThroughDate(orderDates), adMaxDay,
      missing: missingAdDays([...adRows, ...campaignAdRows.rows].map(dateOf), rangeStart, adEnd),
    }));
  }
  // Same idea per return source: AM returns stopped syncing on 3 Sep 2026 while orders ran on, and
  // the report showed 0 AM returns for the later days as if none happened.
  const coverage = await coveragePromise;
  const returnCoverageWarnings = staleSourceWarnings(
    [
      { label: "AM returns (amazon_returns)", maxDate: coverage.am_returns?.maxDate ?? null, error: coverage.am_returns?.error },
      { label: "FBA returns (amazon_fba_returns)", maxDate: coverage.fba_returns?.maxDate ?? null, error: coverage.fba_returns?.error },
      { label: "SellerFlex returns (amazon_seller_flex_return)", maxDate: coverage.sf_return?.maxDate ?? null, error: coverage.sf_return?.error },
    ],
    rangeEnd,
    "All Returns and Customer Returns are understated for those days, so Total Orders and Net Sales are overstated.",
    fmtDot
  );
  {
    const erpDays = orderRows.filter((r) => (r.raw as Record<string, unknown> | undefined)?.source !== "daily_upload").map((r) => r.purchase_date).filter((d): d is string => !!d).sort();
    const today = istToday();
    const lag = rangeEnd >= expectedErpThrough(today) ? erpFeedLagWarning("amazon_orders", erpDays[erpDays.length - 1] ?? null, today) : null;
    if (lag) returnCoverageWarnings.push(lag);
  }
  returnCoverageWarnings.unshift(...adAlignWarnings);
  // ERP-only reports (Weekly): the selected range is never extended or changed, so say plainly when it
  // runs past the ERP order data.
  if (opts.erpOnly && staleDays > 0 && dataThrough) {
    returnCoverageWarnings.unshift(
      `⚠ Data availability: the ERP order table (amazon_orders) only reaches ${fmtDot(dataThrough)}, but the selected range runs to ${fmtDot(rangeEnd)}. The range is kept as selected — the last ${staleDays} day(s) have no ERP orders yet, so their orders and sales read 0 in this report.`
    );
  }


  // Uploaded Price/Listing snapshot, keyed by SKU. Two uses: filling in a shelf price for a period
  // where a SKU had zero orders, and standing in for an order row whose own price came through as 0.
  const catalogPriceBySku = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  priceListingRows.forEach((r: any) => {
    if (!r.seller_sku) return;
    const price = Number(r.price) || 0;
    if (price > 0 && !catalogPriceBySku.has(r.seller_sku)) catalogPriceBySku.set(r.seller_sku, price);
  });

  // ── Per-SKU per-period aggregation ──
  const nameBySku = new Map<string, string>();
  const statsBySkuPeriod = new Map<string, Map<string, { orders: number; allReturns: number; returns: number; totalSales: number }>>();
  const ensurePeriodStat = (sku: string, label: string) => {
    let m = statsBySkuPeriod.get(sku);
    if (!m) { m = new Map(); statsBySkuPeriod.set(sku, m); }
    let s = m.get(label);
    if (!s) { s = { orders: 0, allReturns: 0, returns: 0, totalSales: 0 }; m.set(label, s); }
    return s;
  };

  // Distinct order count per SKU per period, kept separate from unit count — one order can carry
  // several units, so "orders down 30%" and "units down 30%" are different statements and the
  // category insights below report both.
  const orderIdsBySkuPeriod = new Map<string, Set<string>>();
  const countOrder = (sku: string, label: string, orderId: string) => {
    const key = `${sku}|${label}`;
    let set = orderIdsBySkuPeriod.get(key);
    if (!set) { set = new Set(); orderIdsBySkuPeriod.set(key, set); }
    set.add(orderId);
  };
  const orderCountOf = (sku: string, label: string) => orderIdsBySkuPeriod.get(`${sku}|${label}`)?.size || 0;
  // Order ids with a cancelled line, per period (the Overall page counts the ones with no live line).
  const cancelledOrdersByPeriod = new Map<string, Set<string>>();

  // Selling price for a counted line with no item-price yet (Pending), user rule 9 Dec 2026: Order Qty ×
  // SKU Selling Price, where the price is the SAME basis the Historical report uses (historicalReportRules
  // reportPrice): the median actual unit sale price of the SKU's counted lines, else the listing price.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const salePriceBySku = medianUnitSalePriceBySku((orderRows as any[])
    .filter((r) => r.sku && !String(r.order_status || "").toLowerCase().startsWith("cancelled") && isStandardOrderId(r.amazon_order_id))
    .map((r) => ({ sku: r.sku, quantity: Number(r.quantity) || 0, itemPrice: Number(r.item_price) || 0 })));
  const sellingPriceOf = (sku: string) => reportPrice(salePriceBySku.get(sku), catalogPriceBySku.get(sku) || 0).price;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => {
    if (!r.sku || !r.purchase_datetime) return;
    // IST calendar day, not the raw UTC purchase_date column — see the fetch
    // above's comment. Bucketing by purchase_date here (this file's old
    // behaviour) put any order from ~18:30 UTC onward a day earlier than the
    // Historical Analysis Report placed the exact same order.
    const pd = periodForDate(istDateOnly(r.purchase_datetime));
    if (!pd) return;
    if (r.product_name && !nameBySku.has(r.sku)) nameBySku.set(r.sku, r.product_name);
    // A cancelled order never became revenue. Amazon still exports a row for it, usually with no
    // quantity but occasionally carrying a price — counting those added phantom sales.
    if (String(r.order_status || "").toLowerCase().startsWith("cancelled")) {
      if (r.amazon_order_id && isStandardOrderId(r.amazon_order_id)) {
        const set = cancelledOrdersByPeriod.get(pd.label) ?? new Set<string>();
        set.add(String(r.amazon_order_id));
        cancelledOrdersByPeriod.set(pd.label, set);
      }
      return;
    }
    // Non-standard order IDs ("S02-..." instead of "NNN-NNNNNNN-NNNNNNN") aren't
    // real sales — historicalAnalysisReportExport.ts already excludes these,
    // verified against the seller's own workbook (every S02- row is absent from
    // their Orders sheet). Without this exclusion here too, a single SKU with a
    // couple of large S02- rows could read many times its real order count —
    // e.g. one live SKU read 214 units here against 8 on the Historical report,
    // entirely from two 103-unit S02- rows.
    if (!isStandardOrderId(r.amazon_order_id)) return;
    const qty = r.quantity || 0;
    const s = ensurePeriodStat(r.sku, pd.label);
    s.orders += qty;
    // item_price in Amazon's Orders export is the LINE TOTAL (already quantity-multiplied) —
    // a qty-2 line of a ₹399 product carries item_price 798, not 399. Multiplying by qty again
    // inflated every multi-unit order (verified against barm_amazon_am_orders: 0 of 282
    // multi-qty rows match a per-unit reading, 227 match line-total).
    // A SHIPPED line Amazon reports at ₹0 is a genuine zero-value shipment (e.g. a free replacement): of
    // the 53 shipped ₹0 lines in Oct 2026, 48 were invoiced at ₹0 in Amazon's tax report (MTR). It adds
    // its units but no sales — the listing price used to be substituted, overstating gross sales.
    // A PENDING line at ₹0 is not priced yet (Amazon prices an order once it is confirmed), so it keeps
    // the listing-price estimate until a newer upload brings the real price.
    s.totalSales += orderLineGross({ itemPrice: Number(r.item_price) || 0, quantity: qty, orderStatus: String(r.order_status || ""), listingPrice: sellingPriceOf(r.sku) });
    if (r.amazon_order_id) countOrder(r.sku, pd.label, String(r.amazon_order_id));
  });

  // ── Ad spend/clicks per SKU per period (Sponsored Products) ──
  const adsBySkuPeriod = new Map<string, { spend: number; adSales: number; adOrders: number; clicks: number; impressions: number }>();
  // Plain sum of each SP row's raw spend (no orphan-campaign divisor). The rows come from
  // amazonAdRowsForReports: per day, the daily combined upload (with its per-SKU split) when the upload
  // has that day, else the SP card — the same source the platform totals and Ad Spend Report use.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adRows.forEach((r: any) => {
    const sku = r.advertised_sku;
    if (!sku || !r.report_date) return;
    const pd = periodForDate(String(r.report_date).slice(0, 10));
    if (!pd) return;
    const key = `${sku}|${pd.label}`;
    const cur = adsBySkuPeriod.get(key) || { spend: 0, adSales: 0, adOrders: 0, clicks: 0, impressions: 0 };
    cur.spend += Number(r.spend) || 0;
    cur.adSales += Number(r.sales_7d) || 0;
    // Ad orders = SP units_7d (the Historical rule: Brand/Display carry no SKU-level units).
    cur.adOrders += Number(r.units_7d) || 0;
    cur.clicks += Number(r.clicks) || 0;
    cur.impressions += Number(r.impressions) || 0;
    adsBySkuPeriod.set(key, cur);
  });
  // Brand/Display spend per SKU from the SB/SD cards, spread by the campaign-to-SKU mapping (spend
  // only — those cards carry no per-SKU sales, clicks or impressions). A campaign-day already split per
  // SKU in the SP rows is skipped so it never counts twice; unmapped spend reaches no SKU, as in the
  // other reports. This replaces the per-SKU Brand/Display split the daily combined upload used to
  // put in the SP table, which this loader no longer reads (27 Oct 2026).
  const splitDays = spCampaignDays(adRows);
  const { allocations: campaignAllocations } = allocateCampaignSpend(
    campaignAdRows.rows.filter((r) => !isSplitCoveredCampaignRow(r, splitDays)),
    campaignAdRows.map,
  );
  campaignAllocations.forEach((a) => {
    const pd = periodForDate(a.report_date);
    if (!pd) return;
    const key = `${a.sku}|${pd.label}`;
    const cur = adsBySkuPeriod.get(key) || { spend: 0, adSales: 0, adOrders: 0, clicks: 0, impressions: 0 };
    cur.spend += a.spend;
    adsBySkuPeriod.set(key, cur);
  });
  // Brand/Display ad SALES per SKU (weekly SKU Ad Sales): each campaign-day sales figure (SB `sales`,
  // SD `sales_14d`, else `sales`) is split over the mapped SKUs with the SAME weights as its spend, the
  // Historical 7/30 rule (9 Dec 2026). Campaign-days the SP rows already split are skipped, so no sale is
  // counted twice; an unmapped campaign's sales reach no SKU (no mapping to carry them).
  const campaignWeights = new Map<string, { sku: string; weight: number }[]>();
  for (const m of campaignAdRows.map) {
    const c = String(m.campaign_name ?? "");
    const sku = String(m.sku ?? "").trim();
    if (!c || !sku) continue;
    const w = Number(m.weight);
    const list = campaignWeights.get(c) || [];
    list.push({ sku, weight: Number.isFinite(w) && w > 0 ? w : 1 });
    campaignWeights.set(c, list);
  }
  for (const r of campaignAdRows.rows.filter((r) => !isSplitCoveredCampaignRow(r, splitDays))) {
    const sales = Number(r.sales_14d ?? r.sales) || 0;
    const pd = periodForDate(String(r.report_date ?? "").slice(0, 10));
    const list = campaignWeights.get(String(r.campaign_name ?? ""));
    const total = list ? list.reduce((t, e) => t + e.weight, 0) : 0;
    if (sales <= 0 || !pd || !list || total <= 0) continue;
    for (const e of list) {
      const key = `${e.sku}|${pd.label}`;
      const cur = adsBySkuPeriod.get(key) || { spend: 0, adSales: 0, adOrders: 0, clicks: 0, impressions: 0 };
      cur.adSales += (sales * e.weight) / total;
      adsBySkuPeriod.set(key, cur);
    }
  }
  // adOrders is optional in the shared shape: Meesho's per-SKU ads carry no ad-order count.
  const adsOf = (sku: string, label: string): { spend: number; adSales: number; adOrders?: number; clicks: number; impressions: number } | undefined =>
    adsBySkuPeriod.get(`${sku}|${label}`);
  const hasAdData = adRows.length > 0 || campaignAllocations.length > 0;
  // Return rows name the product too — a SKU with returns but no orders in the window otherwise
  // showed as its raw SKU and could be filed under "Other", which the report hides (amazonReturnRules.ts).
  const returnNameBySku = new Map<string, string>();
  const amReturnsBySku = new Map<string, { order_amount?: unknown; order_quantity?: unknown }[]>();
  // Returns (user decision 9 Dec 2026): AM + FBA + SellerFlex, every distinct return, each order line
  // capped at its ordered quantity — the SAME sellerReturnsBySku the Historical 7/30 report uses
  // (weeklyReturnsRules.ts), so Weekly and Historical return counts match for identical ranges.
  // Customer Returns (genuine only) stays a separate column.
  const returnLines: WeeklyReturnRow[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  amReturnRows.forEach((r: any) => {
    if (!r.merchant_sku || !r.return_request_date) return;
    const day = String(r.return_request_date).slice(0, 10);
    if (!periodForDate(day)) return;
    if (r.item_name && !returnNameBySku.has(r.merchant_sku)) returnNameBySku.set(r.merchant_sku, r.item_name);
    const list = amReturnsBySku.get(r.merchant_sku) || [];
    list.push(r);
    amReturnsBySku.set(r.merchant_sku, list);
    returnLines.push({ day, source: "am", orderId: r.order_id || "", sku: r.merchant_sku, qty: r.return_quantity || 0, orderedQty: r.order_quantity || 0, genuine: isGenuineAmReturn(r) });
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fbaReturnRows.forEach((r: any) => {
    if (!r.sku || !r.return_date) return;
    // IST calendar day, same reasoning as the orders block above (return_date is a timestamptz).
    const day = istDateOnly(r.return_date);
    if (!periodForDate(day)) return;
    if (r.product_name && !returnNameBySku.has(r.sku)) returnNameBySku.set(r.sku, r.product_name);
    returnLines.push({ day, source: "fba", orderId: r.order_id || "", sku: r.sku, qty: r.quantity || 0, genuine: isGenuineFbaReturn(r) });
  });
  // The MIS amazon_seller_flex_return table holds each return several times over (one copy per
  // re-upload), so each (order, shipment, mSKU) counts once — see dedupeSellerFlexReturns.
  // pickup_date is already an IST calendar date. SF's "Return Type" uses the AM returns' split.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dedupeSellerFlexReturns(sfReturnRows as any[]).forEach((r: any) => {
    if (!r.msku || !r.pickup_date || !periodForDate(r.pickup_date)) return;
    returnLines.push({ day: r.pickup_date, source: "sf", orderId: r.customer_order_id || "", sku: r.msku, qty: r.units || 0, genuine: isGenuineAmReturn(r) });
  });
  // Ordered quantity per order line (largest seen), from the fetched orders — as the Historical does;
  // a return of an order placed before the range has no entry and is not capped.
  const orderedByLine = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => {
    if (!r.amazon_order_id || !r.sku) return;
    const k = `${r.amazon_order_id}|${r.sku}`;
    orderedByLine.set(k, Math.max(orderedByLine.get(k) || 0, r.quantity || 0));
  });
  weeklyReturnsBySkuPeriod(returnLines, periods, orderedByLine).forEach((byPeriod, sku) => {
    byPeriod.forEach((v, label) => {
      const s = ensurePeriodStat(sku, label);
      s.allReturns += v.allReturns;
      s.returns += v.returns;
    });
  });

  // ── Stock-on-hand (best-effort — only used for the Growth Summary's "Low stock" reason) ──
  const fbmQtyBySku = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  priceListingRows.forEach((r: any) => {
    if (!r.seller_sku) return;
    const isFba = typeof r.fulfillment_channel === "string" && r.fulfillment_channel.toUpperCase().startsWith("AMAZON");
    if (!isFba) fbmQtyBySku.set(r.seller_sku, (fbmQtyBySku.get(r.seller_sku) || 0) + (Number(r.quantity) || 0));
  });
  const fbaTotalBySku = new Map<string, number>();
  // SKUs the ledger actually covers, balance or not. A SKU missing from the snapshot has UNKNOWN
  // stock, which is not the same as zero — without this distinction every untracked SKU (131 of
  // the 225 that sold in a recent week) would be reported as "0 units on hand".
  const ledgerTrackedSkus = new Set<string>();
  {
    const latestByKey = new Map<string, { ledger_date: string; msku: string; ending_balance: number }>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ledgerRows.forEach((r: any) => {
      if (!r.msku) return;
      ledgerTrackedSkus.add(r.msku);
      const key = `${r.msku}|${r.location}`;
      const cur = latestByKey.get(key);
      if (!cur || r.ledger_date > cur.ledger_date) latestByKey.set(key, r);
    });
    latestByKey.forEach((r) => {
      const bal = r.ending_balance || 0;
      if (bal <= 0) return;
      fbaTotalBySku.set(r.msku, (fbaTotalBySku.get(r.msku) || 0) + bal);
    });
  }
  const fbmTrackedSkus = new Set(fbmQtyBySku.keys());
  // undefined = no stock signal for this SKU, so callers must not claim anything about its stock.
  const stockOf = (sku: string): number | undefined => {
    if (!ledgerTrackedSkus.has(sku) && !fbmTrackedSkus.has(sku)) return undefined;
    return (fbaTotalBySku.get(sku) || 0) + (fbmQtyBySku.get(sku) || 0);
  };

  // ── Build product rows ──
  const products = new Map<string, ProductRow>();
  const ensureProduct = (sku: string): ProductRow => {
    let p = products.get(sku);
    if (!p) {
      const rawName = nameBySku.get(sku) || returnNameBySku.get(sku) || sku;
      // Product Master's approved name wins over both the order-report name and the older
      // hand-maintained SKU_NAME_MAP in categoryMap.ts — same seller-curated priority as the
      // Amazon Sales report. A SKU the master doesn't have yet keeps whatever name resolveProductName
      // (or the raw order-report name) already produced.
      const name = resolveMasterName(sku, resolveProductName(rawName, sku) || rawName);
      p = { sku, name, periods: {}, grandTotalSales: 0, hasActivity: true };
      products.set(sku, p);
    }
    return p;
  };
  statsBySkuPeriod.forEach((periodMap, sku) => {
    const p = ensureProduct(sku);
    periods.forEach((pd) => {
      const raw = periodMap.get(pd.label);
      if (!raw) return;
      // Total Orders = Orders - All Returns. Previously this subtracted a
      // deduped AM-else-FBA+SF figure instead of raw.allReturns, on the theory
      // that AM and FBA/SF sometimes record the SAME physical return twice —
      // but that logic silently dropped genuinely distinct courier RTO returns
      // (recorded only in the FBA/SF export) any time the SKU/period also had
      // an ordinary AM-recorded customer return, e.g. A019-13: Orders 4, AM
      // returns 3 (all genuine), FBA/SF returns a further 2 courier RTOs — the
      // dedup used only the AM figure (3) instead of All Returns (5). Flagged
      // by the seller reconciling this report against their own workbook, which
      // reduces Total Orders by every return reported. Left unclamped: a return
      // recorded with no matching order THIS window (the order belongs to an
      // earlier period) legitimately goes negative.
      //
      // A period with returns but NO orders takes a fallback price (the SKU's price in another period
      // of this report, else the return's own Order Amount ÷ quantity, else the listing price), so
      // those returns reduce Total Sales exactly as they reduce Total Orders. Before, Price was 0 and
      // the returns came off Total Orders only — see amazonReturnRules.ts.
      const otherPeriodPrice = periods
        .map((o) => periodMap.get(o.label))
        .map((o) => (o && o.orders > 0 ? o.totalSales / o.orders : 0))
        .find((v) => v > 0);
      const fallbackPrice = returnsOnlyPrice({
        otherPeriodPrice,
        returnUnitValue: returnUnitValue(amReturnsBySku.get(sku) || []),
        listingPrice: catalogPriceBySku.get(sku),
      });
      const { totalOrders, price, totalSales } = periodFigures(raw, fallbackPrice);
      // grossSales: the order value before returns (only the Weekly / Monthly Sales Report reads it).
      p.periods[pd.label] = { orders: raw.orders, allReturns: raw.allReturns, returns: raw.returns, totalOrders, price, totalSales, grossSales: raw.totalSales };
      p.grandTotalSales += totalSales;
    });
  });

  // A period with zero orders computes price as 0 above — backfill it from whichever other
  // period actually sold this SKU, falling back to the uploaded catalog snapshot. Display-only:
  // does not touch totalSales/growth, which correctly stay 0 for a period with no orders. Only
  // periods with NO orders: a period whose orders were all genuinely ₹0 keeps price 0, because the
  // Overview's gross is price × units (channelSummary.ts) and must stay the real ₹0.
  products.forEach((p) => {
    const knownPrice = periods.map((pd) => p.periods[pd.label]?.price || 0).find((v) => v > 0) || catalogPriceBySku.get(p.sku) || 0;
    if (!knownPrice) return;
    periods.forEach((pd) => {
      const stat = p.periods[pd.label];
      if (stat && stat.price === 0 && stat.orders === 0) stat.price = knownPrice;
    });
  });

  // Seed a zero-order row for every known Amazon SKU that had no order/return activity at all
  // in any period, so the seller can see what ISN'T selling and not just what is — placed at the
  // bottom of the sheet (see rowsByCategory below) and excluded from Growth Summary/decliner
  // analysis (nothing to analyze about a SKU with no activity), but still present on Amazon Sales.
  masterSkuidCatalog.forEach((entry) => {
    if (products.has(entry.sku)) return;
    const price = catalogPriceBySku.get(entry.sku) || 0;
    products.set(entry.sku, {
      sku: entry.sku,
      name: resolveMasterName(entry.sku, entry.name),
      periods: Object.fromEntries(periods.map((pd) => [pd.label, { ...ZERO_PERIOD_STATS, price }])),
      grandTotalSales: 0,
      hasActivity: false,
    });
  });

  const rows = [...products.values()].sort((a, b) => b.grandTotalSales - a.grandTotalSales);

  // ── Category/Department aggregation — same per-product per-period data, grouped by department. ──
  const categoryAgg = new Map<string, { periods: Record<string, { sales: number; units: number }>; grandSales: number; grandUnits: number }>();
  const catBySku = new Map<string, string>();
  rows.forEach((p) => {
    // Product Master's own Category column wins when the SKU is in it, same seller-curated
    // priority as the name resolution above; categoryMap.ts's SKU_CATEGORY_MAP / title
    // fuzzy-match only fills in SKUs the master doesn't have a category for yet.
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

  // Per-week totals over exactly the rows the Amazon Sales sheet shows — returned to callers so the
  // weekly email's KPIs are this workbook's own figures, never a separately computed approximation.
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
  [...categoryAgg.entries()]
    .sort((a, b) => b[1].grandSales - a[1].grandSales)
    .forEach(([name], i) => categoryRank.set(name, i));
  // Every SKU with real activity first (grouped by department, best-selling department and then
  // best-selling product within it — unchanged from before), THEN every zero-order catalog-seeded
  // SKU at the very bottom of the sheet (grouped by department, then alphabetically) — so a reader
  // scanning top-down sees real performance first and "not selling at all" as a distinct trailing
  // block, not interleaved with it.
  const rowsByCategory = [...visibleRows].sort((a, b) => {
    if (a.hasActivity !== b.hasActivity) return a.hasActivity ? -1 : 1;
    const ra = categoryRank.get(catBySku.get(a.sku) || "") ?? 999;
    const rb = categoryRank.get(catBySku.get(b.sku) || "") ?? 999;
    if (ra !== rb) return ra - rb;
    if (!a.hasActivity) return a.name.localeCompare(b.name);
    return b.grandTotalSales - a.grandTotalSales;
  });
  return {
    dataPulledAt, dataThrough, staleDays, returnCoverageWarnings,
    products, rows, visibleRows, rowsByCategory, catBySku, categoryAgg, periodTotals,
    stockOf, adsOf, hasAdData, orderCountOf, orderIdsBySkuPeriod, cancelledOrdersByPeriod,
    /** IST days that have at least one order (for the report's data-completeness check). */
    orderDays: [...new Set(orderDates)],
  };
}
