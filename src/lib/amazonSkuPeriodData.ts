import { fetchAllRows } from "@/lib/historicalAnalysisReportExport";
import { lineRevenue, averageUnitPriceBySku, valueReturn, estimatePrice, netSales, addDaysIso, RETURNS_LOOKBACK_DAYS } from "@/lib/amazonSalesRules";
import { buildReturnRecords, resolveReturns } from "@/lib/amazonReturnsLoader";
import { istDayWindowUtc, istDateOnly, isStandardOrderId, isCancelledOrder, fetchAllRowsKeyset } from "@/lib/amazonReportShared";
import { spCampaignDays, isSplitCoveredCampaignRow } from "@/lib/amazonSpendRules";
import { isSpCardRow, isCampaignCardRow, allocateCampaignSpend } from "@/lib/amazonAdSourceRules";
import { fetchMisAmazonOrders, fetchMisAmazonReturns, fetchMisFbaReturns, fetchMisSellerFlexReturns, fetchAllMisReportDataInfo } from "@/lib/misAdapters";
import { staleSourceWarnings } from "@/lib/reportCoverage";
import { categorizeTitle, resolveProductName } from "@/lib/categoryMap";
import { fetchProductMasterMap, buildProductMasterResolver } from "@/lib/productMasterUpload";
import { fetchMasterSkuidMap, buildMasterSkuidResolver, fetchMasterSkuidAmazonCatalog } from "@/lib/masterProductSkuid";
import { fetchProductMarketingMap, buildProductMarketingResolver } from "@/lib/productMarketingUpload";
import { erpFeedLagWarning, expectedErpThrough } from "@/lib/erpFeedRules";
import { istToday } from "@/lib/amazonOrderTimeRules";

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
  /** NET sales = Gross Sales − Return Value (amazonSalesRules.ts). */
  totalSales: number;
  /** Gross Sales before returns. Amazon: Amazon's item-price (actual) + the flagged estimate below. */
  grossSales?: number;
  /** Amazon only: the part of grossSales that is Amazon's own item-price, and the part ESTIMATED at
   *  listing price for counted lines Amazon exported with no price (units shown in estimatedUnits). */
  grossActual?: number;
  estimatedGross?: number;
  estimatedUnits?: number;
  /** Amazon only: Return Value and where it comes from — Amazon's refund, the original order price, or an estimate. */
  returnValue?: number;
  returnValueRefund?: number;
  returnValueOrderPrice?: number;
  returnValueEstimated?: number;
  /** Flipkart only: actual Buyer Invoice Amount of this period's order lines that have been invoiced
   *  (flipkart_monthly_mis_input), their units, and the units / listing-price value of lines with no
   *  invoice data yet. */
  invoicedSales?: number;
  invoicedUnits?: number;
  uninvoicedUnits?: number;
  uninvoicedValue?: number;
}

/** Per-period totals over the visible rows. The gross / return-value split is Amazon-only (optional so the
 *  other channels' loaders keep the same shape). */
export interface PeriodTotal {
  label: string; start: string; end: string;
  orders: number; allReturns: number; customerReturns: number; totalOrders: number; totalSales: number;
  grossSales?: number; grossActual?: number; estimatedGross?: number; estimatedUnits?: number;
  returnValue?: number; returnValueRefund?: number; returnValueOrderPrice?: number; returnValueEstimated?: number;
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
  // Returns are read from RETURNS_LOOKBACK_DAYS before the range too, so the 'never more returned than ordered' cap
  // counts earlier returns of an order line first and gives the same answer whatever range a report covers.
  const returnsFrom = addDaysIso(rangeStart, -RETURNS_LOOKBACK_DAYS);
  const fbaReturnsWindow = istDayWindowUtc(returnsFrom, rangeEnd);

  // How far each return source reaches, checked in parallel with the main fetch below.
  const coveragePromise = fetchAllMisReportDataInfo();
  // Fetch every relevant row once across the whole span of the periods, split by date in memory
  // below — same "fetch once, filter per window" approach historicalAnalysisReportExport.ts uses for its 30/7-day windows.
  const [orderRows, amReturnRows, fbaReturnRows, sfReturnRows, priceListingRows, ledgerRows, adRows, campaignAdRows, productMaster, masterSkuid, masterSkuidCatalog, productMarketing] = await Promise.all([
    fetchMisAmazonOrders((q) => q.gte("purchase_datetime", ordersWindow.gte).lt("purchase_datetime", ordersWindow.lt)),
    fetchMisAmazonReturns((q) => q.gte("return_request_date", returnsFrom).lte("return_request_date", rangeEnd)),
    fetchMisFbaReturns((q) =>
      q.gte("return_date", fbaReturnsWindow.gte).lt("return_date", fbaReturnsWindow.lt)
    ),
    // SellerFlex (self-fulfilled) returns — a separate export from AM/FBA returns, with no order
    // overlap between them. Previously never fetched here, so SF-heavy SKUs (Insemination kit,
    // Ovulation thermometer) under-reported All Returns and over-reported Total Orders.
    fetchMisSellerFlexReturns((q) => q.gte("pickup_date", returnsFrom).lte("pickup_date", rangeEnd)),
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
    includeAds
      ? fetchAllRows("barm_amazon_sp_advertised_product", (q) =>
          q.gte("report_date", rangeStart).lte("report_date", rangeEnd)
        ).then((rows) => rows.filter(isSpCardRow)).catch(() => [])
      : Promise.resolve([]),
    // Sponsored Brands / Display spend from their own cards plus the campaign-to-SKU mapping — the
    // SKU attribution the SP card can't carry (it has no Brand/Display rows). Optional like the SP rows.
    includeAds
      ? Promise.all([
          fetchAllRows("barm_amazon_sb_campaign", (q) => q.gte("report_date", rangeStart).lte("report_date", rangeEnd)),
          fetchAllRows("barm_amazon_sd_campaign", (q) => q.gte("report_date", rangeStart).lte("report_date", rangeEnd)),
          fetchAllRows("barm_amazon_campaign_sku_map", (q) => q, ["campaign_name", "sku"]),
        ]).then(([sb, sd, map]) => ({ rows: [...sb, ...sd].filter(isCampaignCardRow), map })).catch(() => ({ rows: [], map: [] }))
      : Promise.resolve({ rows: [], map: [] }),
    fetchProductMasterMap(),
    fetchMasterSkuidMap(),
    fetchMasterSkuidAmazonCatalog(),
    fetchProductMarketingMap(),
  ]);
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
  // fetchMisAmazonOrders already adds the verified daily-upload orders the ERP feed is missing
  // (raw.source = "daily_upload"), so every Amazon report reads the same orders.
  const filledByDay = new Map<string, number>();
  orderRows.forEach((r) => {
    if ((r.raw as Record<string, unknown> | undefined)?.source !== "daily_upload" || !r.purchase_date) return;
    filledByDay.set(r.purchase_date, (filledByDay.get(r.purchase_date) || 0) + 1);
  });
  const orderDates = orderRows.map((r) => r.purchase_date).filter((d): d is string => !!d).sort();
  const dataThrough = orderDates.length ? orderDates[orderDates.length - 1] : null;
  const staleDays = dataThrough
    ? Math.max(0, Math.round((Date.parse(`${rangeEnd}T00:00:00Z`) - Date.parse(`${dataThrough}T00:00:00Z`)) / 86_400_000))
    : 0;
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
    "All Returns and Customer Returns are understated for those days, so Total Orders and Total Sales are overstated.",
    fmtDot
  );
  {
    const erpDays = orderRows.filter((r) => (r.raw as Record<string, unknown> | undefined)?.source !== "daily_upload").map((r) => r.purchase_date).filter((d): d is string => !!d).sort();
    const today = istToday();
    const lag = rangeEnd >= expectedErpThrough(today) ? erpFeedLagWarning("amazon_orders", erpDays[erpDays.length - 1] ?? null, today) : null;
    if (lag) returnCoverageWarnings.push(lag);
  }
  if (filledByDay.size) {
    returnCoverageWarnings.push(
      `ℹ ${[...filledByDay.values()].reduce((t, n) => t + n, 0)} order line(s) missing from the MIS (ERP) amazon_orders feed were taken from the verified daily "AM ord" upload (barm_daily_am_orders): ${[...filledByDay.entries()].sort().map(([d, n]) => `${fmtDot(d)} ${n}`).join(", ")}. An order already in the ERP feed is never added again; once the ERP feed receives these orders the upload copies stop counting.`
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
  type RawStat = {
    orders: number; allReturns: number; returns: number;
    grossActual: number; estimatedGross: number; estimatedUnits: number;
    returnValueRefund: number; returnValueOrderPrice: number; returnValueEstimated: number;
  };
  const statsBySkuPeriod = new Map<string, Map<string, RawStat>>();
  const ensurePeriodStat = (sku: string, label: string) => {
    let m = statsBySkuPeriod.get(sku);
    if (!m) { m = new Map(); statsBySkuPeriod.set(sku, m); }
    let st = m.get(label);
    if (!st) {
      st = { orders: 0, allReturns: 0, returns: 0, grossActual: 0, estimatedGross: 0, estimatedUnits: 0, returnValueRefund: 0, returnValueOrderPrice: 0, returnValueEstimated: 0 };
      m.set(label, st);
    }
    return st;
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

  const priceLines: { orderId: string; sku: string; quantity: number; itemPrice: number; label: string }[] = [];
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
    if (isCancelledOrder(r)) {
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
    // item_price in Amazon's Orders export is the LINE TOTAL (already quantity-multiplied), so it is
    // added as it is. A counted line Amazon exported with NO price (item_price 0 - e.g. Shipped lines
    // whose price Amazon leaves blank) is ESTIMATED at quantity x listing price and kept in its own
    // column, so reports can show Amazon's actual figure and the flagged estimate separately.
    const rev = lineRevenue(qty, Number(r.item_price) || 0, catalogPriceBySku.get(r.sku) || 0);
    s.grossActual += rev.actual;
    s.estimatedGross += rev.estimated;
    s.estimatedUnits += rev.estimatedUnits;
    priceLines.push({ orderId: String(r.amazon_order_id || ""), sku: r.sku, quantity: qty, itemPrice: Number(r.item_price) || 0, label: pd.label });
    if (r.amazon_order_id) countOrder(r.sku, pd.label, String(r.amazon_order_id));
  });

  // ── Ad spend/clicks per SKU per period (Sponsored Products) ──
  const adsBySkuPeriod = new Map<string, { spend: number; adSales: number; clicks: number; impressions: number }>();
  // Plain sum of every SP-card row's raw spend (no orphan-campaign divisor). Rows the daily combined
  // upload wrote (incl. its per-SKU Brand/Display split) are left out — that upload feeds the 7-Day
  // Ad Spend Report alone (amazonAdSourceRules.ts, 27 Oct 2026).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adRows.forEach((r: any) => {
    const sku = r.advertised_sku;
    if (!sku || !r.report_date) return;
    const pd = periodForDate(String(r.report_date).slice(0, 10));
    if (!pd) return;
    const key = `${sku}|${pd.label}`;
    const cur = adsBySkuPeriod.get(key) || { spend: 0, adSales: 0, clicks: 0, impressions: 0 };
    cur.spend += Number(r.spend) || 0;
    cur.adSales += Number(r.sales_7d) || 0;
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
    const cur = adsBySkuPeriod.get(key) || { spend: 0, adSales: 0, clicks: 0, impressions: 0 };
    cur.spend += a.spend;
    adsBySkuPeriod.set(key, cur);
  });
  const adsOf = (sku: string, label: string) => adsBySkuPeriod.get(`${sku}|${label}`);
  const hasAdData = adRows.length > 0 || campaignAllocations.length > 0;
  // Return rows name the product too - a SKU with returns but no orders in the window otherwise
  // showed as its raw SKU and could be filed under "Other", which the report hides.
  const returnNameBySku = new Map<string, string>();
  // Every return of the three sources through ONE shared pass (amazonReturnsLoader.ts): genuine duplicates
  // removed, units capped at what was ordered, additive AM + FBA + SellerFlex - identical in every report.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  amReturnRows.forEach((r: any) => { if (r.merchant_sku && r.item_name && !returnNameBySku.has(r.merchant_sku)) returnNameBySku.set(r.merchant_sku, r.item_name); });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fbaReturnRows.forEach((r: any) => { if (r.sku && r.product_name && !returnNameBySku.has(r.sku)) returnNameBySku.set(r.sku, r.product_name); });
  const resolved = await resolveReturns(
    buildReturnRecords({ am: amReturnRows, fba: fbaReturnRows, sf: sfReturnRows }, (day) => day <= rangeEnd),
    priceLines,
    (day) => !!periodForDate(day),
  );
  const returnRecords = resolved.records;
  // Only duplicates among the REPORTED days are listed (earlier days are read just for the cap).
  const removedDuplicateReturns = resolved.removed.filter((d) => !!periodForDate(d.record.day));
  const countedUnits = resolved.counted;
  const cappedReturns = resolved.capped;
  const olderOrdersNote = resolved.note;
  const orderUnitPrice = resolved.orderUnitPrice;
  // Estimate price for a return with no evidence of its own: the SKU's average actual price in that
  // period, else in any period of this report, else the listing price.
  const avgAnyPeriod = averageUnitPriceBySku(priceLines.filter((l) => l.label));
  const avgByPeriod = new Map<string, Map<string, number>>();
  periods.forEach((pd) => avgByPeriod.set(pd.label, averageUnitPriceBySku(priceLines.filter((l) => l.label === pd.label))));
  returnRecords.forEach((r, i) => {
    const pd = periodForDate(r.day);
    if (!pd) return;
    const n = countedUnits[i];
    const st = ensurePeriodStat(r.sku, pd.label);
    st.allReturns += n;
    if (r.customer) st.returns += n;
    const est = estimatePrice({ averageActual: avgByPeriod.get(pd.label)?.get(r.sku) ?? avgAnyPeriod.get(r.sku), listing: catalogPriceBySku.get(r.sku) });
    const v = valueReturn(r, n, (o, k) => orderUnitPrice.get(`${o}|${k}`), est);
    if (v.basis === "refund") st.returnValueRefund += v.value;
    else if (v.basis === "order_price") st.returnValueOrderPrice += v.value;
    else st.returnValueEstimated += v.value;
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
      // Gross Sales = Amazon's item-price (actual) + the flagged listing-price estimate.
      // Return Value = refund + original order price + estimate. Net Sales = Gross Sales - Return Value.
      // Total Orders = Orders - All Returns, left UNCLAMPED (a return recorded with no matching order in
      // this period belongs to an earlier period's order and legitimately goes negative).
      const grossSales = raw.grossActual + raw.estimatedGross;
      const returnValue = raw.returnValueRefund + raw.returnValueOrderPrice + raw.returnValueEstimated;
      const totalOrders = raw.orders - raw.allReturns;
      const price = raw.orders > 0 ? grossSales / raw.orders : (avgAnyPeriod.get(sku) || catalogPriceBySku.get(sku) || 0);
      const totalSales = netSales(grossSales, returnValue);
      p.periods[pd.label] = {
        orders: raw.orders, allReturns: raw.allReturns, returns: raw.returns, totalOrders, price, totalSales, grossSales,
        grossActual: raw.grossActual, estimatedGross: raw.estimatedGross, estimatedUnits: raw.estimatedUnits,
        returnValue, returnValueRefund: raw.returnValueRefund, returnValueOrderPrice: raw.returnValueOrderPrice, returnValueEstimated: raw.returnValueEstimated,
      };
      p.grandTotalSales += totalSales;
    });
  });

  // A period with zero orders computes price as 0 above — backfill it from whichever other
  // period actually sold this SKU, falling back to the uploaded catalog snapshot. Display-only:
  // does not touch totalSales/growth, which correctly stay 0 for a period with no orders.
  products.forEach((p) => {
    const knownPrice = periods.map((pd) => p.periods[pd.label]?.price || 0).find((v) => v > 0) || catalogPriceBySku.get(p.sku) || 0;
    if (!knownPrice) return;
    periods.forEach((pd) => {
      const stat = p.periods[pd.label];
      if (stat && stat.price === 0) stat.price = knownPrice;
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
  const periodTotals = periods.map((pd): PeriodTotal => {
    const t = { label: pd.label, start: pd.start, end: pd.end, orders: 0, allReturns: 0, customerReturns: 0, totalOrders: 0, totalSales: 0, grossSales: 0, grossActual: 0, estimatedGross: 0, estimatedUnits: 0, returnValue: 0, returnValueRefund: 0, returnValueOrderPrice: 0, returnValueEstimated: 0 };
    visibleRows.forEach((p) => {
      const s = p.periods[pd.label];
      if (!s) return;
      t.orders += s.orders;
      t.allReturns += s.allReturns;
      t.customerReturns += s.returns;
      t.totalOrders += s.totalOrders;
      t.totalSales += s.totalSales;
      t.grossSales += s.grossSales || 0;
      t.grossActual += s.grossActual || 0;
      t.estimatedGross += s.estimatedGross || 0;
      t.estimatedUnits += s.estimatedUnits || 0;
      t.returnValue += s.returnValue || 0;
      t.returnValueRefund += s.returnValueRefund || 0;
      t.returnValueOrderPrice += s.returnValueOrderPrice || 0;
      t.returnValueEstimated += s.returnValueEstimated || 0;
    });
    return t;
  });

  // Plain-language notes every report shows, so an estimate is never mistaken for an Amazon figure.
  const salesNotes: string[] = [];
  periodTotals.forEach((t0) => {
    const t = { ...t0, estimatedUnits: t0.estimatedUnits ?? 0, estimatedGross: t0.estimatedGross ?? 0, grossActual: t0.grossActual ?? 0, returnValue: t0.returnValue ?? 0, returnValueRefund: t0.returnValueRefund ?? 0, returnValueOrderPrice: t0.returnValueOrderPrice ?? 0, returnValueEstimated: t0.returnValueEstimated ?? 0 };
    if (t.estimatedUnits > 0) salesNotes.push(`ESTIMATE - ${t.label}: ${t.estimatedUnits} counted unit(s) were exported by Amazon with no item-price; they are priced at the listing price (Rs ${Math.round(t.estimatedGross).toLocaleString("en-IN")}), included in Gross Sales and shown separately. Amazon's own item-price total is Rs ${Math.round(t.grossActual).toLocaleString("en-IN")}.`);
    if (t.returnValue > 0) salesNotes.push(`Return Value - ${t.label}: Rs ${Math.round(t.returnValue).toLocaleString("en-IN")} = Amazon's actual refund Rs ${Math.round(t.returnValueRefund).toLocaleString("en-IN")} + original order price Rs ${Math.round(t.returnValueOrderPrice).toLocaleString("en-IN")} + ESTIMATED at the SKU's average price Rs ${Math.round(t.returnValueEstimated).toLocaleString("en-IN")}.`);
  });
  visibleRows.forEach((p) => periods.forEach((pd) => {
    const st = p.periods[pd.label];
    if (st && (st.estimatedUnits || 0) > 0) salesNotes.push(`  estimated price - ${pd.label} ${p.sku}: ${st.estimatedUnits} unit(s), Rs ${Math.round(st.estimatedGross || 0).toLocaleString("en-IN")} at listing price (Amazon exported no item-price)`);
  }));
  if (olderOrdersNote) salesNotes.push(olderOrdersNote);
  // Long lists are cut so one Notes cell never exceeds Excel's 32,767-character limit.
  const listUpTo = (items: string[], n = 12) => items.slice(0, n).join("; ") + (items.length > n ? `; ... and ${items.length - n} more` : "");
  if (removedDuplicateReturns.length) salesNotes.push(`${removedDuplicateReturns.length} genuinely duplicated return record(s) were removed (${listUpTo(removedDuplicateReturns.map((d) => `${d.record.source} ${d.record.orderId} ${d.record.sku}: ${d.reason}`))}).`);
  if (cappedReturns.length) salesNotes.push(`Returns capped at the units ordered (${cappedReturns.length} order line(s)): ${listUpTo(cappedReturns.map((c) => `${c.sku} ${c.orderId} returned ${c.returned}, ordered ${c.ordered}`))}.`);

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
    dataPulledAt, dataThrough, staleDays, returnCoverageWarnings, salesNotes, removedDuplicateReturns, cappedReturns,
    products, rows, visibleRows, rowsByCategory, catBySku, categoryAgg, periodTotals,
    stockOf, adsOf, hasAdData, orderCountOf, orderIdsBySkuPeriod, cancelledOrdersByPeriod,
    /** IST days that have at least one order (for the report's data-completeness check). */
    orderDays: [...new Set(orderDates)],
  };
}
