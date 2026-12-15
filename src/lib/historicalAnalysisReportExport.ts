import { orderLineGross } from "@/lib/amazonReturnRules";
import * as XLSX from "xlsx-js-style";
import { fcToState, fcToAreaManual } from "@/lib/analysisReportExport";
import { refreshOrderStatuses, ledgerBalancesBySku, snapshotLedgerBalances, carryForwardLedgerBalances, isEmptyUnmappedRow, medianUnitSalePriceBySku, reportPrice, type PriceBasis, type LedgerBalanceMode, type LedgerBalanceRow, historyRowAsOrderLine, unresolvedPendingOrderLines, UNRESOLVED_SOURCE_DATA, type ReturnLine, type CappedReturn } from "@/lib/historicalReportRules";
import { computeGrandTotals, pairDerivedAdSales, netSalesValue, buildAcosTacosSheet, skuAcos, ACOS_TACOS_SHEET_NAME, ACOS_TACOS_COLS, AT, type GrandTotals, type AcosTacosWindow, type AcosTacosSkuInput } from "@/lib/historicalTotalsRules";
import { cpcFormula, tacosSheetRowIncluded } from "@/lib/historicalTacosRules";
import { acos as acosRatio, tacos as tacosRatio, ratioCell, ratioJson, ratioText, auditAoa, missingPriceRows, AUDIT_SHEET_NAME, PCT_FMT, type Ratio, type RatioJson } from "@/lib/acosTacosRules";
import { worstAcos } from "@/lib/historicalReportRatios";
import { sellerReturnsBySku } from "@/lib/historicalReturnsRules";
import { spCampaignDays, isSplitCoveredCampaignRow, dedupeSellerFlexReturns } from "@/lib/amazonSpendRules";
import { normalizeShipState, isNonStateLocation } from "@/lib/historicalStateRules";
import { bestPerforming, worstPerforming } from "@/lib/historicalRankingRules";
import { fetchAllRows, fetchAllRowsByDateChunks, fetchAllRowsKeyset, isCancelledOrder, isGenuineAmReturn, isGenuineFbaReturn, isStandardOrderId, istDayWindowUtc, istDateOnly } from "@/lib/amazonReportShared";
import { fetchMisAmazonOrders, fetchMisAmazonReturns, fetchMisFbaReturns, fetchMisSellerFlexReturns, fetchAllMisReportDataInfo } from "@/lib/misAdapters";
import { staleSourceWarnings } from "@/lib/reportCoverage";
import { erpThroughDate, adWindowEnd, clipAdRows, adWindowWarnings } from "@/lib/erpAdWindowRules";
import { fetchProductMasterMap, buildProductMasterResolver } from "@/lib/productMasterUpload";
import { fetchMasterSkuidMap, buildMasterSkuidResolver, fetchMasterSkuidAmazonCatalog, gstMultiplierFromTax } from "@/lib/masterProductSkuid";
import { fetchProductMarketingMap, buildProductMarketingResolver } from "@/lib/productMarketingUpload";
import { amazonAdRowsForReports, missingDays } from "@/lib/amazonAdSourceRules";

// Re-exported for existing importers (weeklySalesExport.ts) — the actual
// definitions live in amazonReportShared.ts so analysisReportExport.ts can use
// them too without an import cycle (this file still imports fcToState FROM
// analysisReportExport.ts).
export { fetchAllRows, isCancelledOrder, isGenuineAmReturn, isGenuineFbaReturn };

// ── Historical Analysis Report (Ad Performance) ─────────────────────────────
// Same Analysis-Report SHAPE as analysisReportExport.ts (Price, Spend+Tax,
// Units, Orders, Returns, CPC, ACOS, TACOS side by side for a 30-day window
// and a 7-day window), but sourced from the manually uploaded report tables
// (src/lib/amazonReportUpload.ts) instead of the live SellerMate API, for two
// reasons:
//
// 1. This report is genuinely per-SKU. The live API only exposes ad/retail
//    data per ASIN; the uploaded raw Amazon exports (SP advertised report,
//    Orders report, both returns reports) all carry the real SKU.
// 2. Sponsored Brands / Sponsored Display only export campaign-level spend
//    (no SKU column) — routed to a SKU via the seller-maintained Campaign ->
//    SKU map, so the lead column here is the CAMPAIGN name, not the product
//    name, matching how spend is actually attributed.
//
// Both windows always end on the same date (the report's `endDate`, default
// today): "Last 30 days" = that date and the 29 before it, "Last 7 days" =
// that date and the 6 before it — exactly the dashboard's own trailing-window
// convention (DashboardContext), just computed from uploaded data so it stays
// correct even when the live account's trailing window has since moved on.
//
// EVERY figure in this report comes from the uploaded tables — there is no live
// SellerMate call anywhere in this file. Price, FBA/MFN channel and FBA
// availability used to fall back to the live catalog/inventory feed when their
// file was missing, which quietly mixed TODAY's snapshot into a historical
// window: the sheet looked complete while describing the wrong point in time,
// and nothing on the face of it said which rows were affected. Now a missing
// upload shows as missing data and is named on the Notes sheet, so the reader
// can see exactly what is absent and upload it.

function dotDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}-${m}-${y}`;
}

function getDateWindow(toDate: string, days: number): { start: string; end: string } {
  const end = new Date(`${toDate}T00:00:00Z`);
  const start = new Date(end.getTime());
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const UNMAPPED = "__UNMAPPED__";
const UNMAPPED_LABEL = "⚠ Unmapped SB/SD campaigns — assign a SKU on the Upload page";

// ── Per-window numeric aggregate (recomputed once for the 30-day rows, once
// for the 7-day rows) ────────────────────────────────────────────────────────
//
// The Analysis report is keyed per CAMPAIGN x SKU, matching the seller's own
// pivot, so the numbers split across two grains:
//
//   per campaign x SKU — Spend+Tax and Advertised SKU Units. Only these differ
//     between two rows that share a SKU.
//   per SKU           — Total Units, Orders and Returns. Orders and returns are
//     never attributable to one campaign (Amazon reports them per SKU), so the
//     SKU's figure is repeated on each of its campaign rows, exactly as the
//     seller's workbook does. Summing an Orders column therefore double-counts
//     any SKU advertised by more than one campaign — that is why the sheet has
//     no Orders grand total.
interface PairAgg {
  spendTax: number;
  /** Pre-tax spend — kept alongside spendTax so a caller that needs the raw
   *  figure (e.g. the leaderboard sheet's live Spend+Tax formula, which shows
   *  a real Excel formula rather than a baked-in value) never has to reverse
   *  spendTax by some assumed rate, which would be wrong per-SKU now that the
   *  rate isn't a single flat constant. ACOS / TACOS use THIS figure (ad spend
   *  excluding GST — CEO-approved rule, acosTacosRules.ts). */
  spend: number;
  advUnits: number;
  /** Actual ad-attributed sales (₹) for this campaign x SKU — see addAd for the source per ad type. */
  adRevenue: number;
}
function emptyPairAgg(): PairAgg {
  return { spendTax: 0, spend: 0, advUnits: 0, adRevenue: 0 };
}
interface SkuAgg {
  /** "Total Units (#)" — this SKU's ad-attributed units across ALL campaigns. */
  advUnitsTotal: number;
  /** "Orders" — SUM of order quantity, excluding cancelled orders. */
  orderUnits: number;
  returns: number;
  /**
   * This SKU's Spend+Tax across ALL its campaigns. TACOS asks "is this SKU's
   * advertising paying for itself", which is a question about the SKU's whole
   * ad cost, so it cannot be answered from one campaign's slice of the spend.
   */
  spendTaxTotal: number;
  /** Pre-tax counterpart to spendTaxTotal — the TACOS numerator. */
  spendTotal: number;
  /** This SKU's ad sales across ALL its campaigns. */
  adRevenueTotal: number;
  /** "Total Sales" — Σ item-price of the SKU's counted order lines (same filters as Orders). TACOS denominator. */
  salesRevenue: number;
}
function emptySkuAgg(): SkuAgg {
  return { advUnitsTotal: 0, orderUnits: 0, returns: 0, spendTaxTotal: 0, spendTotal: 0, adRevenueTotal: 0, salesRevenue: 0 };
}

/** One Analysis-report row: a campaign x SKU pair plus its SKU-level figures. */
interface WindowAgg {
  spendTax: number;
  /** Pre-tax counterpart to spendTax — see PairAgg.spend. */
  spend: number;
  advUnits: number;
  /** ACTUAL ad sales of this row (pair grain on the Analysis sheet, SKU grain in the per-SKU roll-up). */
  adRevenue: number;
  /** Derived ad sales (ad orders × price) of the campaign rows with no actual ad revenue. */
  derivedAdSales: number;
  /** Ad Sales column = adRevenue + derivedAdSales (never a price fallback). */
  adSales: number;
  totalUnits: number;
  orderUnits: number;
  returns: number;
  /** SKU-grain Spend+Tax. See SkuAgg.spendTaxTotal. */
  skuSpendTax: number;
  /** SKU-grain pre-tax spend — the TACOS numerator. */
  skuSpend: number;
  /** SKU-grain GROSS order revenue — the TACOS denominator (returns not deducted). */
  salesRevenue: number;
}
function combineAgg(p: PairAgg | undefined, s: SkuAgg | undefined, price = 0): WindowAgg {
  const derived = pairDerivedAdSales(p?.adRevenue || 0, p?.advUnits || 0, price);
  return {
    spendTax: p?.spendTax || 0,
    spend: p?.spend || 0,
    advUnits: p?.advUnits || 0,
    adRevenue: p?.adRevenue || 0,
    derivedAdSales: derived,
    adSales: (p?.adRevenue || 0) + derived,
    totalUnits: s?.advUnitsTotal || 0,
    orderUnits: s?.orderUnits || 0,
    returns: s?.returns || 0,
    skuSpendTax: s?.spendTaxTotal || 0,
    skuSpend: s?.spendTotal || 0,
    salesRevenue: s?.salesRevenue || 0,
  };
}
/** CPC = Spend with GST ÷ Advertised SKU Units (ad orders); Spend with GST when there are none. */
function computeCpc(w: WindowAgg): number {
  return w.advUnits > 0 ? w.spendTax / w.advUnits : w.spendTax;
}
/**
 * ACOS of one Analysis row under the shared rule (acosTacosRules.ts, 9 Dec 2026): Spend (without GST) ÷
 * actual ad sales; else ÷ (ad orders × price); ad orders 0 with spend → Spend ÷ price; no spend → 0%.
 * No valid price where a fallback needs one → blank cell (flagged on the Calculation audit sheet).
 */
function computeAcos(w: WindowAgg, price: number): Ratio {
  return acosRatio({ spend: w.spend, adRevenue: w.adRevenue, adOrders: w.advUnits, sellingPrice: price });
}
/**
 * TACOS is measured at SKU grain, matching the seller's own workbook: the numerator is the SKU's TOTAL
 * spend (without GST) across every campaign advertising it, so the same value repeats on each of that
 * SKU's campaign rows. Denominator: the SKU's gross Total Sales; else orders × price; else price.
 */
function computeTacos(w: WindowAgg, price: number): Ratio {
  return tacosRatio({ spend: w.skuSpend, totalRevenue: w.salesRevenue, orders: w.orderUnits, sellingPrice: price });
}

// Excel sorts "B-OT-DT12" before "BMN132" because its collation ignores the
// hyphen; a plain JS string compare puts "B-" first and reorders the whole
// sheet against the seller's. Strip non-alphanumerics to match.
function excelSortKey(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// ── Per-SKU identity + snapshot metadata (NOT windowed — price/FBA stock are
// a point-in-time snapshot, shared by both the 30-day and 7-day blocks) ─────
interface SkuMeta {
  sku: string;
  name: string;
  campaignName: string;
  price: number;
  channel: string;
  isFba: boolean;
  fbaTotal: number;
  fbmQty: number;
  /** Stock by state — Key Insights only (joined against order ship_state). */
  stateBalances: Map<string, number>;
  /** Stock by the seller's FC area — FBA status sheet and the Analysis report's FBA columns. */
  areaBalances: Map<string, number>;
}
function emptyMeta(sku: string): SkuMeta {
  return { sku, name: sku, campaignName: "", price: 0, channel: "", isFba: false, fbaTotal: 0, fbmQty: 0, stateBalances: new Map(), areaBalances: new Map() };
}

interface BuildOpts {
  /** Shown on the Notes sheet only — no account credentials are needed, since
   *  every figure comes from the uploaded tables rather than the live API. */
  accountName: string | undefined;
  endDate: string; // 'YYYY-MM-DD' — both windows are trailing windows ending here
  /** How FBA balances are read from the ledger. Defaults to the production
   *  carry-forward rule; "snapshot" reads only the chosen snapshot date. */
  ledgerBalanceMode?: LedgerBalanceMode;
}

export async function buildHistoricalAnalysisReportWorkbook(opts: BuildOpts) {
  const { accountName, endDate, ledgerBalanceMode = "carry_forward" } = opts;
  // Stamped once, at the moment this build actually reads its source tables —
  // written to the Notes sheet below so a reader can tell this file and a
  // Weekly Sales Report apart when the two were generated minutes (or days)
  // apart and therefore don't see the same upload state, instead of assuming
  // any mismatch is a bug.
  const dataPulledAt = new Date().toISOString();

  const win30 = getDateWindow(endDate, 30);
  const win7 = getDateWindow(endDate, 7);
  // Orders/FBA-returns carry a timestamp — bucket by IST calendar day (see
  // istDayWindowUtc), not the raw UTC instant.
  const win30Ist = istDayWindowUtc(win30.start, endDate);
  const win7Ist = istDayWindowUtc(win7.start, endDate);

  // How far each return source reaches, checked in parallel with the main fetch below.
  const coveragePromise = fetchAllMisReportDataInfo();
  // Fetch every ad/order/return row ONCE for the 30-day window (a superset of
  // the 7-day window) — the 7-day block is then derived by filtering these
  // same rows in memory, avoiding a second round-trip to Supabase.
  const [
    spTableRows, sbTableRows, sdTableRows, misOrderRows, amReturnRows, fbaReturnRows, mapRows,
    priceListingRows, fbaInventoryRows, ledgerRows, ledgerRawRows, sfReturnRows,
    productMaster, masterSkuid, masterSkuidCatalog, productMarketing, cardOrderRows, statusHistoryRows,
    dailyAmAdsRows,
  ] = await Promise.all([
    // Chunked by week: one unchunked read over 30 days exceeds the anon role's 3-second statement timeout.
    fetchAllRowsByDateChunks("barm_amazon_sp_advertised_product", "report_date", win30.start, endDate),
    fetchAllRows("barm_amazon_sb_campaign", (q) => q.gte("report_date", win30.start).lte("report_date", endDate)),
    fetchAllRows("barm_amazon_sd_campaign", (q) => q.gte("report_date", win30.start).lte("report_date", endDate)),
    // ERP feed ONLY (user rule, 9 Dec 2026): never filled from barm_daily_am_orders. When the window runs
    // past the ERP data the Notes sheet carries a READ THIS FIRST warning instead (see ordersCoverageWarnings).
    fetchMisAmazonOrders((q) => q.gte("purchase_datetime", win30Ist.gte).lt("purchase_datetime", win30Ist.lt), { erpOnly: true }),
    fetchMisAmazonReturns((q) => q.gte("return_request_date", win30.start).lte("return_request_date", endDate)),
    fetchMisFbaReturns((q) => q.gte("return_date", win30Ist.gte).lt("return_date", win30Ist.lt)),
    // No "id" column on this table (it's a plain campaign->SKU weight map,
    // upserted rather than appended) — fetchAllRows defaults to ordering by
    // "id" for stable pagination, which errors here. Order by its natural
    // (campaign_name, sku) key instead.
    fetchAllRows("barm_amazon_campaign_sku_map", (q) => q, ["campaign_name", "sku"]),
    fetchAllRows("barm_amazon_price_listing", (q) => q),
    fetchAllRows("barm_amazon_fba_inventory", (q) => q),
    // Whole SELLABLE ledger, deliberately NOT filtered by date. The ledger is a
    // point-in-time stock snapshot, not a per-day history, so the uploaded file
    // is normally dated AFTER the report window (the seller exports it today).
    // Filtering to <= endDate matched nothing and made every FBA SKU read 0 —
    // the same trap weeklySalesExport.ts documents. The snapshot to use is
    // chosen below, preferring one at or before endDate.
    // Keyset paging (fetchAllRowsKeyset): OFFSET pages deep in this ~137k-row table hit the statement timeout.
    fetchAllRowsKeyset("barm_amazon_inventory_ledger", "*", (q) => q.eq("disposition", "SELLABLE")),
    // Raw "Inventory ledger" sheet — every disposition, deliberately NOT filtered
    // by date, for the exact same reason as the SELLABLE fetch just above: the
    // ledger is a point-in-time snapshot normally dated AFTER the report window,
    // so a `.gte(win30.start).lte(endDate)` filter here matched zero rows and the
    // sheet rendered as header-only. Narrowed to the chosen snapshot (ledgerAsOf,
    // computed below from the SELLABLE fetch) right before it's written to the sheet.
    fetchAllRowsKeyset("barm_amazon_inventory_ledger", "*"),
    fetchMisSellerFlexReturns((q) => q.gte("pickup_date", win30.start).lte("pickup_date", endDate)),
    fetchProductMasterMap(),
    fetchMasterSkuidMap(),
    fetchMasterSkuidAmazonCatalog(),
    fetchProductMarketingMap(),
    // Orders upload card — read only to refresh stale MIS statuses (see refreshOrderStatuses). Filtered and
    // ordered on the indexed purchase_date (UTC day), a day of margin each side: matching is by order + SKU,
    // so the window edges don't need to be exact. Optional — if it can't be read, the report still builds
    // from the synced statuses alone and the Notes sheet says so.
    fetchAllRows("barm_amazon_am_orders", (q) => q
      .gte("purchase_date", addDaysIso(win30.start, -2))
      .lte("purchase_date", addDaysIso(endDate, 1)), ["purchase_date", "id"])
      .catch((e: unknown) => { console.warn("[historical report] Orders card unavailable, using synced order statuses:", e); return null; }),
    // Status history every Orders card upload appends (never pruned) — keeps a status after a later
    // upload of a different date range removed its rows from barm_amazon_am_orders. Optional: absent until
    // the migration has been applied, and the report then uses the Orders card rows alone.
    fetchAllRows("barm_amazon_order_status_history", (q) => q
      .gte("purchase_date", addDaysIso(win30.start, -2))
      .lte("purchase_date", addDaysIso(endDate, 1)), ["purchase_date", "id"])
      .catch((e: unknown) => { console.warn("[historical report] Order status history unavailable:", e); return null; }),
    // The daily combined "Last 7 days" upload — the same Amazon ad rows the Daily Ad Spend report reads
    // (amazonAdRowsForReports), so both reports agree on every day they share (9 Dec 2026).
    fetchAllRowsByDateChunks("barm_daily_am_ads", "report_date", win30.start, endDate),
  ]);
  // MIS order lines keep the status they had when their batch was loaded; a later Amazon export on the
  // Orders card, or a status stored from an earlier card upload, overrides it only when Amazon's own
  // last-updated-date is newer (historicalReportRules.ts).
  const orderCardAvailable = cardOrderRows !== null;
  const statusHistoryAvailable = statusHistoryRows !== null;
  const { rows: orderRows, refreshed: refreshedOrderStatuses } = refreshOrderStatuses(misOrderRows, [
    ...(cardOrderRows ?? []),
    ...(statusHistoryRows ?? []).map(historyRowAsOrderLine),
  ]);
  // The refreshes that actually move a line into or out of Orders (cancelled lines are excluded).
  const cancelRefreshes = refreshedOrderStatuses.filter((r) => isCancelledOrder({ order_status: r.from }) !== isCancelledOrder({ order_status: r.to }));
  // Counted lines still Pending a week or more before the window end: the stored exports can't confirm
  // them. Listed on the Notes sheet; Orders and every other figure are unchanged.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unresolvedOrderLines = unresolvedPendingOrderLines(orderRows as any[], endDate,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (r: any) => (r.purchase_datetime ? istDateOnly(r.purchase_datetime) : null),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (r: any) => !!r.sku && !isCancelledOrder(r) && isStandardOrderId(r.amazon_order_id));
  // Upload-card rows only (amazonAdSourceRules.ts): rows the daily combined upload left in these tables
  // — the seller's per-SKU Brand/Display split, SD lines, SKU-less Brand/Display days — are left out,
  // so SB/SD spend comes from the SB/SD cards, spread by the campaign-to-SKU mapping below.
  // Amazon ad rows (9 Dec 2026): ONE source shared with the Daily Ad Spend report — per day, the daily
  // combined upload (exact re-uploads removed) with the SB/SD cards, as that report always read it; a day
  // the daily upload lacks falls back to the SP/SB/SD Upload-page cards. Before this the report read the
  // cards alone, which stop days before the window end (cards to 3 Dec vs daily to 7 Dec: ₹65,330 of
  // 7-day spend missing) — see amazonAdSourceRules.ts.
  // Date alignment (user rule, 15 Dec 2026): the ERP order days decide the range, so every ad row after the
  // last ERP order day is dropped before the ad source is built, and ad days missing inside the ERP period
  // are flagged. Selected range, formulas and sources are otherwise unchanged.
  const erpThrough = erpThroughDate(orderRows.map((r) => (r.purchase_datetime ? istDateOnly(r.purchase_datetime) : null)));
  const adEnd = adWindowEnd(endDate, erpThrough);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adDate = (r: any) => r.report_date;
  const adMaxDay = [...spTableRows, ...sbTableRows, ...sdTableRows, ...dailyAmAdsRows].map((r) => String(adDate(r) ?? "").slice(0, 10)).filter(Boolean).sort().pop() ?? null;
  const spTableClip = clipAdRows(spTableRows, adDate, win30.start, adEnd);
  const sbTableClip = clipAdRows(sbTableRows, adDate, win30.start, adEnd);
  const sdTableClip = clipAdRows(sdTableRows, adDate, win30.start, adEnd);
  const dailyAdClip = clipAdRows(dailyAmAdsRows, adDate, win30.start, adEnd);
  const adSource = amazonAdRowsForReports(spTableClip, sbTableClip, sdTableClip, dailyAdClip);
  const spRows = adSource.spRows;
  const sbRows = adSource.sbRows;
  const sdRows = adSource.sdRows;
  const adMissing30 = adEnd ? missingDays(win30.start, adEnd, [...adSource.dailyDays, ...adSource.cardDays]) : [];
  const adAlignWarnings = adWindowWarnings({ platform: "Amazon", selectedEnd: endDate, erpThrough, adMaxDay, missing: adMissing30 });
  const adMissing7 = adMissing30.filter((d) => d >= win7.start);

  // Campaign -> weighted SKU allocation. Sponsored Brands / Display exports have
  // no SKU column, so each such campaign's spend is split across the SKUs the
  // seller assigned it on the Upload page, in proportion to their weights.
  // Weights are relative: a campaign's shares are weight / sum(weights).
  const campaignSkuMap = new Map<string, { sku: string; weight: number }[]>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mapRows.forEach((r: any) => {
    const weight = Number(r.weight);
    const list = campaignSkuMap.get(r.campaign_name) || [];
    list.push({ sku: r.sku, weight: Number.isFinite(weight) && weight > 0 ? weight : 1 });
    campaignSkuMap.set(r.campaign_name, list);
  });
  /** Fractional shares for one campaign, or null when it has no mapping yet. */
  const campaignShares = (campaignName: string): { sku: string; share: number }[] | null => {
    const list = campaignSkuMap.get(campaignName);
    if (!list || !list.length) return null;
    const total = list.reduce((s, e) => s + e.weight, 0);
    if (total <= 0) return null;
    return list.map((e) => ({ sku: e.sku, share: e.weight / total }));
  };

  // ── Snapshot metadata (price/channel/FBA availability) — shared by both windows ──
  const priceBySku = new Map<string, { price: number; channel: string; isFba: boolean; fbmQty: number }>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  priceListingRows.forEach((r: any) => {
    if (!r.seller_sku) return;
    const isFbaSku = typeof r.fulfillment_channel === "string" && r.fulfillment_channel.toUpperCase().startsWith("AMAZON");
    const cur = priceBySku.get(r.seller_sku) || { price: 0, channel: "", isFba: false, fbmQty: 0 };
    cur.isFba = isFbaSku;
    cur.channel = isFbaSku ? "AMAZON_IN" : "DEFAULT";
    if (r.price > 0) cur.price = r.price;
    if (!isFbaSku) cur.fbmQty += Number(r.quantity) || 0;
    priceBySku.set(r.seller_sku, cur);
  });
  const hasUploadedPrice = priceBySku.size > 0;

  // Listing status ("Active"/"Inactive" on Amazon's own All-Listings export) —
  // used below to stop a delisted SKU's leftover FBA ledger balance alone from
  // pulling it into this report when it had no orders or ad spend in the
  // window. That was the source of SKUs appearing ONLY in this report and
  // never in the order-driven Weekly Sales Report: a discontinued listing can
  // carry stale FBA stock (and this report's stock rule treated any stock as
  // "active") for months after its last real order. Blank/missing status is
  // treated as unknown, not inactive, since older Price exports don't carry
  // the column at all — the rule below must never be the reason a genuinely
  // active SKU with real sales silently drops out.
  const listingStatusBySku = new Map<string, string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  priceListingRows.forEach((r: any) => {
    if (!r.seller_sku || !r.status) return;
    listingStatusBySku.set(r.seller_sku, String(r.status));
  });
  const isInactiveListing = (sku: string): boolean => {
    const s = listingStatusBySku.get(sku);
    return !!s && s.trim().toLowerCase() !== "active";
  };

  const inboundShippedBySku = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fbaInventoryRows.forEach((r: any) => {
    if (!r.sku) return;
    inboundShippedBySku.set(r.sku, (inboundShippedBySku.get(r.sku) || 0) + (r.afn_inbound_shipped_quantity || 0));
  });
  const hasUploadedFbaInv = inboundShippedBySku.size > 0;

  // Which snapshot date the stock figures actually describe. Ideally the latest
  // one at or before endDate — a true "as of the window" reading. When the
  // upload only covers later dates (the normal case, since the ledger is
  // exported today) fall back to the EARLIEST available snapshot: it is the
  // closest thing to the window that exists, it is uploaded and dated rather
  // than a live snapshot, and the Notes sheet states the date so the reader
  // knows the stock describes that day rather than the report period. Reporting
  // nothing here would be worse — the FBA status sheet would lose every state
  // column over a technicality about which day the file was pulled.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ledgerDates = [...new Set((ledgerRows as any[]).map((r) => r.ledger_date).filter(Boolean))].sort();
  const atOrBefore = ledgerDates.filter((d) => d <= endDate);
  // No snapshot on or before the window end (the common case — ledger exports are
  // dated when pulled, not backdated) falls back to the MOST RECENT snapshot
  // available at all, not the oldest — the freshest stock read is the closest
  // stand-in for "current" when nothing inside the window exists.
  const ledgerAsOf: string | null = atOrBefore.length ? atOrBefore[atOrBefore.length - 1] : (ledgerDates[ledgerDates.length - 1] ?? null);
  const ledgerIsAfterWindow = !!ledgerAsOf && ledgerAsOf > endDate;

  // Raw "Inventory ledger" sheet: every currently-uploaded row, every date it
  // covers — no single-snapshot narrowing. Deliberately just ledgerRawRows
  // itself (fetched with no date filter above); kept as its own name so the
  // book_append_sheet call below stays self-documenting about which set backs
  // the raw dump vs which backs the FBA status sheet's deduped stock numbers.
  const ledgerRawEffective = ledgerRawRows;

  // Default "carry_forward" keeps the production rule (see carryForwardLedgerBalances).
  // "snapshot" reads only the ledgerAsOf date (see snapshotLedgerBalances). Both use the same rows.
  const ledgerLatestByKey = ledgerBalanceMode === "snapshot"
    ? snapshotLedgerBalances(ledgerRows as LedgerBalanceRow[], ledgerAsOf)
    : carryForwardLedgerBalances(ledgerRows as LedgerBalanceRow[], ledgerAsOf);
  // Grouped by STATE (Key Insights joins it against order ship_state) and by the seller's FC AREA
  // (BANGALORE, HYDERABAD, JAIPUR, LUCKNOW, ... — the columns of their own FBA status pivot, used for the
  // FBA status sheet and the Analysis report's Available columns). A location whose latest balance is 0
  // is still registered (a real literal 0, the seller's own not-available signal), so "the ledger never
  // had a row for this SKU there" stays blank — see ledgerBalancesBySku.
  const { bySku: ledgerBySku, states: ledgerStates, areas: ledgerAreas } = ledgerBalancesBySku(ledgerLatestByKey, fcToState, fcToAreaManual);
  const hasUploadedLedger = ledgerBySku.size > 0;

  // No live-API fallback here by design — see this file's header comment. Every
  // figure comes from the uploaded exports, so a missing file shows as missing
  // data (and is named on the Notes sheet) rather than being quietly filled in
  // with today's live snapshot for a historical window.

  const metaMap = new Map<string, SkuMeta>();
  const ensureMeta = (sku: string): SkuMeta => {
    let m = metaMap.get(sku);
    if (!m) { m = emptyMeta(sku); metaMap.set(sku, m); }
    return m;
  };

  // Identity (campaign name / product name) — resolved from the full 30-day
  // rows so a SKU with only sparse recent activity still gets a name.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spRows.forEach((r: any) => {
    if (!r.advertised_sku) return;
    const m = ensureMeta(r.advertised_sku);
    if (r.campaign_name && !m.campaignName) m.campaignName = r.campaign_name;
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function applyCampaignIdentity(r: any) {
    const shares = campaignShares(r.campaign_name);
    if (!shares) {
      ensureMeta(UNMAPPED).name = UNMAPPED_LABEL;
      return;
    }
    shares.forEach(({ sku }) => {
      const m = ensureMeta(sku);
      if (!m.campaignName) m.campaignName = r.campaign_name;
    });
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sbRows.forEach((r: any) => applyCampaignIdentity(r));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sdRows.forEach((r: any) => applyCampaignIdentity(r));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => {
    if (!r.sku) return;
    const m = ensureMeta(r.sku);
    if (r.product_name && m.name === m.sku) m.name = r.product_name;
  });

  // The seller's own approved Product Master name wins over both the order-report name just
  // applied above and the raw SKU fallback in emptyMeta — same seller-curated priority as the
  // Amazon Sales report. A SKU the master doesn't have (not yet uploaded, or a campaign-only
  // SKU with no product row) keeps whatever name was already resolved above.
  const { resolveName: resolveBarmName } = buildProductMasterResolver(productMaster);
  const { resolveName: resolveSkuidName, resolveTax: resolveSkuidTax } = buildMasterSkuidResolver(masterSkuid);
  const { resolveName: resolveMarketingName } = buildProductMarketingResolver(productMarketing);
  // master_product_marketing is the marketing team's freshest, most current master — checked
  // first; master_product_skuid and barm_product_master only fill in a SKU it doesn't have.
  const resolveMasterName = (sku: string, fallback: string) =>
    resolveMarketingName(sku, resolveSkuidName(sku, resolveBarmName(sku, fallback)));
  metaMap.forEach((m, sku) => {
    if (sku === UNMAPPED) return;
    m.name = resolveMasterName(sku, m.name);
  });

  // FBA-MFN channel and the fallback listing price — from the uploaded Price
  // (All Listings) report. A SKU with neither a sale nor a listing price keeps
  // price 0, which zeroes ACOS and TACOS (both guard on price > 0); the Notes
  // sheet says so rather than substituting today's live catalog price.
  priceBySku.forEach((info, sku) => {
    const m = ensureMeta(sku);
    m.isFba = info.isFba;
    m.channel = info.channel;
    if (info.price > 0) m.price = info.price;
    m.fbmQty += info.fbmQty;
  });

  // Price basis (approved 28 Oct 2026): the median actual unit sale price from the
  // window's counted order lines replaces the listing price above, which is MRP-level;
  // a SKU with no priced sale keeps the listing price — see reportPrice.
  const salePriceBySku = medianUnitSalePriceBySku(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (orderRows as any[])
      .filter((r) => r.sku && !isCancelledOrder(r) && isStandardOrderId(r.amazon_order_id))
      .map((r) => ({ sku: r.sku, quantity: r.quantity || 0, itemPrice: r.item_price || 0 })),
  );
  // Last day any ad upload (SP/SB/SD card rows) covers within the window.
  const priceBasisBySku = new Map<string, PriceBasis>();
  new Set([...priceBySku.keys(), ...salePriceBySku.keys()]).forEach((sku) => {
    const m = ensureMeta(sku);
    const { price, basis } = reportPrice(salePriceBySku.get(sku), m.price);
    m.price = price;
    priceBasisBySku.set(sku, basis);
  });

  // FBA availability — from the uploaded Inventory Ledger, taken as of endDate
  // so the stock shown belongs to the report's window rather than to today.
  // Without the ledger there is no per-state stock at all: accountStates stays
  // empty, so the FBA status sheet loses its state columns and the Analysis
  // report's Available column reads 0. Previously this fell back to the live
  // per-location feed, which pulled TODAY's balances into a historical window —
  // the numbers looked complete while describing the wrong point in time.
  const accountStates = new Set<string>();
  const accountAreas = new Set<string>();
  ledgerBySku.forEach((info, sku) => {
    const m = ensureMeta(sku);
    m.isFba = true;
    m.fbaTotal += info.fbaTotal;
    info.stateBalances.forEach((v, st) => m.stateBalances.set(st, (m.stateBalances.get(st) || 0) + v));
    info.areaBalances.forEach((v, a) => m.areaBalances.set(a, (m.areaBalances.get(a) || 0) + v));
  });
  ledgerStates.forEach((st) => accountStates.add(st));
  ledgerAreas.forEach((a) => accountAreas.add(a));

  // ── Per-window numeric aggregation — same function run twice: once over
  // the full 30-day rows, once over the 7-day-filtered subset. ──
  const pairKey = (campaign: string, sku: string) => `${campaign}\u0000${sku}`;
  interface WindowMaps {
    pairs: Map<string, PairAgg>;
    skus: Map<string, SkuAgg>;
    /** campaign x SKU pairs seen in the ad data, in insertion order. */
    pairIds: Map<string, { campaign: string; sku: string }>;
    /** Order lines whose returns were capped at the ordered quantity. */
    cappedReturns: CappedReturn[];
    /** Sales reported by UNMAPPED SB/SD campaign-days — not attributed to any SKU (Notes sheet only). */
    unmappedAdSales: number;
    /** Counted order lines with blank item-price valued at quantity × the SKU's selling price. */
    pricedFromSkuPrice: { lines: number; units: number; value: number };
    /** Counted order lines with blank item-price AND no selling price on file: ₹0 in Total Sales (data issue). */
    unpricedNoPrice: { lines: number; units: number; skus: Set<string> };
  }
  // Ordered quantity per order line, from the 30-day orders (largest quantity seen for the line) —
  // used only to cap that line's returns; lines outside the window have no entry and are not capped.
  const orderedQtyByLine = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => {
    if (!r.amazon_order_id || !r.sku) return;
    const k = `${r.amazon_order_id}|${r.sku}`;
    orderedQtyByLine.set(k, Math.max(orderedQtyByLine.get(k) || 0, r.quantity || 0));
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function aggregateWindow(rowsSp: any[], rowsSb: any[], rowsSd: any[], rowsOrders: any[], rowsAmReturns: any[], rowsFbaReturns: any[], rowsSfReturns: any[]): WindowMaps {
    const pairs = new Map<string, PairAgg>();
    const skus = new Map<string, SkuAgg>();
    const pairIds = new Map<string, { campaign: string; sku: string }>();
    let unmappedAdSales = 0;
    const pricedFromSkuPrice = { lines: 0, units: 0, value: 0 };
    const unpricedNoPrice = { lines: 0, units: 0, skus: new Set<string>() };
    const ensurePair = (campaign: string, sku: string): PairAgg => {
      const k = pairKey(campaign, sku);
      let p = pairs.get(k);
      if (!p) { p = emptyPairAgg(); pairs.set(k, p); pairIds.set(k, { campaign, sku }); }
      return p;
    };
    const ensureSku = (sku: string): SkuAgg => {
      let s = skus.get(sku);
      if (!s) { s = emptySkuAgg(); skus.set(sku, s); }
      return s;
    };
    /** Ad spend + ad-attributed units land on BOTH grains at once. */
    const addAd = (campaign: string, sku: string, spend: number, units: number, adRevenue: number) => {
      const taxed = spend * gstMultiplierFromTax(resolveSkuidTax(sku));
      const p = ensurePair(campaign, sku);
      p.spendTax += taxed;
      p.spend += spend;
      p.advUnits += units;
      p.adRevenue += adRevenue;
      const s = ensureSku(sku);
      s.advUnitsTotal += units;
      s.adRevenueTotal += adRevenue;
      // Every rupee of spend — SP, SB and SD, including the unmapped bucket —
      // funnels through here, so this is the one place that can total spend per
      // SKU without re-walking the pair map later.
      s.spendTaxTotal += taxed;
      s.spendTotal += spend;
    };
    // SP: true SKU-level ad spend + ad-attributed units, straight from the CSV.
    // "Advertised SKU Units (#)" is deliberately populated from Amazon's "7 Day
    // Total Units" column (units_7d) — NOT "7 Day Advertised SKU Units"
    // (advertised_sku_units_7d), despite the misleadingly similar name. Verified
    // directly against the seller's own workbook: their "Advertised SKU Units
    // (#)" pivot column reproduces SUM(units_7d) exactly for every SKU checked
    // (e.g. SKU A001-5 over 2026-07-04→2026-08-02: units_7d sums to 4, matching
    // their 4 — advertised_sku_units_7d sums to only 1, which is what this line
    // used to read and is why CPC/ACOS were previously off by ~4x for that SKU).
    //
    //
    // Spend is a PLAIN sum of every SP-card row's raw spend, matching the uploaded Advertised Product
    // export. The seller's per-SKU split of Brand/Display spend arrives only through the daily combined
    // upload, which this report no longer reads (27 Oct 2026), so Brand/Display spend comes from the
    // SB/SD cards below instead.
    //
    // Ad Sales on an SP row = Amazon's "7 Day Total Sales" (sales_7d) — the same 7-day attribution
    // as units_7d above, so the units and the ₹ describe the same conversions.
    rowsSp.forEach((r) => {
      if (!r.advertised_sku) return;
      addAd(r.campaign_name || "", r.advertised_sku, Number(r.spend) || 0, r.units_7d || 0, Number(r.sales_7d) || 0);
    });
    // SB/SD: campaign-level only — SPEND is split across the campaign's mapped
    // SKUs by weight, but Advertised SKU Units are recorded as 0, matching the
    // seller's workbook. Amazon attributes those units to the campaign, not to a
    // SKU; apportioning them by the same weights would invent fractional units
    // (a third of a sale) and feed them into CPC = Spend+Tax / units. Total Units
    // therefore counts only genuinely SKU-level (Sponsored Products) units.
    // Unmapped campaigns land in an explicit bucket rather than being dropped, so
    // their spend still shows up in the total.
    //
    // Ad Sales on SB/SD (CEO-approved ACOS rule, 9 Dec 2026): the campaign-day's own reported sales —
    // Sponsored Brands `sales`, Sponsored Display `sales_14d` (Amazon's SD export only has a 14-day
    // attribution column) — are split to SKUs with EXACTLY the same share as that campaign-day's spend.
    // That is the same seller-maintained Campaign→SKU mapping applied to the same row, not a new
    // allocation: each SKU's ACOS slice is then spend×share ÷ sales×share, i.e. the campaign's own ACOS,
    // and the shares add back up to the campaign's real totals. An UNMAPPED campaign's spend stays in
    // the Unmapped row and NO revenue is attributed to it (there is no valid SKU mapping to carry it).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function applyCampaignAdRow(r: any, salesCol: "sales" | "sales_14d") {
      const spend = Number(r.spend) || 0;
      // SKU-less Brand/Display days from the daily upload carry their sales as `sales` (SB and SD alike).
      const sales = Number(r[salesCol] ?? r.sales) || 0;
      const shares = campaignShares(r.campaign_name);
      if (!shares) {
        addAd(r.campaign_name || "", UNMAPPED, spend, 0, 0);
        unmappedAdSales += sales;
        return;
      }
      shares.forEach(({ sku, share }) => addAd(r.campaign_name || "", sku, spend * share, 0, sales * share));
    }
    // An SB/SD campaign-day the seller already split onto SKUs in the SP table is skipped — its spend
    // is counted there (isSplitCoveredCampaignRow), so adding the campaign total too would double it.
    const splitDays = spCampaignDays(rowsSp);
    rowsSb.forEach((r) => { if (!isSplitCoveredCampaignRow(r, splitDays)) applyCampaignAdRow(r, "sales"); });
    rowsSd.forEach((r) => { if (!isSplitCoveredCampaignRow(r, splitDays)) applyCampaignAdRow(r, "sales_14d"); });
    // Orders — "Orders" is the SUM of order quantity, not the number of order
    // records, matching the seller's pivot. Cancelled orders are excluded: they
    // were never sold, so counting them would inflate Orders and depress ACOS.
    // Non-standard order IDs ("S02-..." instead of "NNN-NNNNNNN-NNNNNNN") are
    // excluded too — verified against the seller's own workbook, which omits
    // every single one of these regardless of SKU.
    //
    // Total Sales (TACOS denominator, GROSS) = Σ item-price of exactly these counted lines — Amazon's
    // item-price is the line total for the quantity (tax-inclusive), returns not deducted. A counted line
    // with no item-price (Amazon leaves it blank while an order is Pending) is valued at quantity × the
    // SKU's selling price (the report's Price column: median actual unit price, else listing price) —
    // user rule 9 Dec 2026 — and counted on the Notes sheet. With no price on file it stays ₹0 and is
    // flagged as a data issue (no price is invented).
    rowsOrders.forEach((r) => {
      if (!r.sku || isCancelledOrder(r) || !isStandardOrderId(r.amazon_order_id)) return;
      const s = ensureSku(r.sku);
      const qty = r.quantity || 0;
      s.orderUnits += qty;
      const itemPrice = Number(r.item_price) || 0;
      if (itemPrice > 0) {
        s.salesRevenue += itemPrice;
        return;
      }
      // Shared rule (amazonReturnRules.orderLineGross, same as Weekly): only a PENDING line with no
      // item-price is valued at qty × Selling Price. A Shipped line with item-price 0 is a free
      // replacement and stays ₹0.
      const pending = String(r.order_status || "").trim().toLowerCase().startsWith("pending");
      if (!pending) return;
      const skuPrice = metaMap.get(r.sku)?.price || 0;
      if (skuPrice > 0) {
        s.salesRevenue += orderLineGross({ itemPrice, quantity: qty, orderStatus: String(r.order_status || ""), listingPrice: skuPrice });
        pricedFromSkuPrice.lines++;
        pricedFromSkuPrice.units += qty;
        pricedFromSkuPrice.value += qty * skuPrice;
      } else {
        unpricedNoPrice.lines++;
        unpricedNoPrice.units += qty;
        unpricedNoPrice.skus.add(r.sku);
      }
    });
    // Returns (historicalReturnsRules.ts, all-channel rule 9 Dec 2026): per SKU, AM + FBA + SellerFlex
    // returns, every distinct return once. SellerFlex is deduplicated on (order, shipment, mSKU). Final =
    // Orders − Returns is computed once, by the caller. Each order line is still capped at its ordered
    // quantity (27 Oct 2026), which also stops one return reported by two sources counting twice.
    const amLines: ReturnLine[] = rowsAmReturns
      .filter((r) => r.merchant_sku)
      .map((r) => ({ orderId: r.order_id || "", sku: r.merchant_sku, qty: r.return_quantity || 0, orderedQty: r.order_quantity || 0 }));
    const fbaLines: ReturnLine[] = rowsFbaReturns
      .filter((r) => r.sku)
      .map((r) => ({ orderId: r.order_id || "", sku: r.sku, qty: r.quantity || 0 }));
    // The MIS amazon_seller_flex_return table holds each return several times over (one copy per re-upload).
    const sfLines: ReturnLine[] = dedupeSellerFlexReturns(rowsSfReturns)
      .map((r) => ({ orderId: r.customer_order_id || "", sku: r.msku, qty: r.units || 0 }));
    const { bySku: returnsBySku, capped: cappedReturns } = sellerReturnsBySku({ am: amLines, fba: fbaLines, sf: sfLines, orderedByLine: orderedQtyByLine });
    returnsBySku.forEach((qty, sku) => { ensureSku(sku).returns += qty; });
    return { pairs, skus, pairIds, cappedReturns, unmappedAdSales, pricedFromSkuPrice, unpricedNoPrice };
  }

  const winAMap = aggregateWindow(spRows, sbRows, sdRows, orderRows, amReturnRows, fbaReturnRows, sfReturnRows);

  // 7-day subset — filtered in memory from the same 30-day fetch (no second DB round-trip).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const spRows7 = spRows.filter((r: any) => r.report_date >= win7.start);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sbRows7 = sbRows.filter((r: any) => r.report_date >= win7.start);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sdRows7 = sdRows.filter((r: any) => r.report_date >= win7.start);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orderRows7 = orderRows.filter((r: any) => r.purchase_datetime >= win7Ist.gte);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const amReturnRows7 = amReturnRows.filter((r: any) => r.return_request_date >= win7.start);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fbaReturnRows7 = fbaReturnRows.filter((r: any) => r.return_date >= win7Ist.gte);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sfReturnRows7 = sfReturnRows.filter((r: any) => r.pickup_date >= win7.start);

  const winBMap = aggregateWindow(spRows7, sbRows7, sdRows7, orderRows7, amReturnRows7, fbaReturnRows7, sfReturnRows7);

  // ── Combine: one row per CAMPAIGN x SKU pair that had ad activity in the
  // 30-day window, sorted by SKU (Excel's punctuation-insensitive order, so the
  // sheet lines up row-for-row with the seller's own pivot), then by campaign. ──
  interface Row { campaign: string; sku: string; meta: SkuMeta; wA: WindowAgg; wB: WindowAgg; }
  type RankRow = Row;
  // Every campaign x SKU that appears in the ad exports gets a row, including
  // ones whose spend and units are both zero — the campaign still ran against
  // that SKU, and dropping them would silently shrink the sheet.
  const rows: Row[] = [...winAMap.pairIds.entries()]
    .map(([k, id]) => ({
      campaign: id.campaign,
      sku: id.sku,
      meta: metaMap.get(id.sku) || emptyMeta(id.sku),
      wA: combineAgg(winAMap.pairs.get(k), winAMap.skus.get(id.sku), metaMap.get(id.sku)?.price || 0),
      wB: combineAgg(winBMap.pairs.get(k), winBMap.skus.get(id.sku), metaMap.get(id.sku)?.price || 0),
    }))
    // An unmapped bucket with no spend in either window is an empty placeholder — drop it.
    .filter((r) => !isEmptyUnmappedRow(r.sku === UNMAPPED, r.wA.spendTax, r.wB.spendTax));

  // Every SKU with orders/returns in the 30-day window gets a row even when it
  // was never advertised — winAMap.skus already holds it (orders are recorded
  // per SKU regardless of ad activity), only winAMap.pairIds (ad rows only)
  // left it out above. Without this, the sheet was silently scoped to
  // advertised/FBA-tracked SKUs only: a SKU with real sales but no campaign
  // and no FBA stock never appeared here at all, while it was fully present in
  // the order-driven Weekly Sales Report — the source of SKUs missing from
  // this report entirely. campaign: "" falls through to the SKU's product name
  // in the row-render below, exactly like the "no campaign yet" case already
  // handled there.
  const skusWithAdPair = new Set(rows.map((r) => r.sku));
  winAMap.skus.forEach((s, sku) => {
    if (skusWithAdPair.has(sku) || sku === UNMAPPED) return;
    if (!s.orderUnits && !s.returns) return;
    rows.push({
      campaign: "",
      sku,
      meta: metaMap.get(sku) || emptyMeta(sku),
      wA: combineAgg(undefined, s),
      wB: combineAgg(undefined, winBMap.skus.get(sku)),
    });
  });

  rows.sort((a, b) => {
    const ka = excelSortKey(a.sku), kb = excelSortKey(b.sku);
    if (ka !== kb) return ka < kb ? -1 : 1;
    return a.campaign < b.campaign ? -1 : a.campaign > b.campaign ? 1 : 0;
  });

  // Per-SKU view of the same data, for the sheets that are genuinely per-SKU
  // (TACOS, FBA status, leaderboards, state analysis). A SKU appears once here
  // even when several campaigns advertise it; its spend is the sum across them.
  interface SkuRow { sku: string; meta: SkuMeta; wA: WindowAgg; wB: WindowAgg; }
  /** Roll every campaign x SKU pair up to its SKU, in one pass over the pairs. */
  const rollUpToSku = (m: WindowMaps): Map<string, WindowAgg> => {
    const out = new Map<string, WindowAgg>();
    const ensure = (sku: string): WindowAgg => {
      let w = out.get(sku);
      if (!w) {
        const s = m.skus.get(sku);
        // spendTax accumulates from the pairs below and lands on the same total
        // as skuSpendTax; taking skuSpendTax straight from SkuAgg keeps one
        // source of truth for the TACOS numerator at either grain. skuSpend
        // (pre-tax) is taken from SkuAgg the same way, for the same reason.
        w = { spendTax: 0, spend: 0, advUnits: 0, adRevenue: 0, derivedAdSales: 0, adSales: 0, totalUnits: s?.advUnitsTotal || 0, orderUnits: s?.orderUnits || 0, returns: s?.returns || 0, skuSpendTax: s?.spendTaxTotal || 0, skuSpend: s?.spendTotal || 0, salesRevenue: s?.salesRevenue || 0 };
        out.set(sku, w);
      }
      return w;
    };
    m.pairIds.forEach((id, k) => {
      const p = m.pairs.get(k);
      if (!p) return;
      const w = ensure(id.sku);
      w.spendTax += p.spendTax;
      w.spend += p.spend;
      w.advUnits += p.advUnits;
      w.adRevenue += p.adRevenue;
      // Derived per campaign row (ad orders × price where that row has no actual ad revenue), so the SKU's
      // Ad Sales is exactly the sum of its Analysis-report rows' Ad Sales.
      const derived = pairDerivedAdSales(p.adRevenue, p.advUnits, metaMap.get(id.sku)?.price || 0);
      w.derivedAdSales += derived;
      w.adSales += p.adRevenue + derived;
    });
    m.skus.forEach((_, sku) => ensure(sku));
    return out;
  };
  const skuRollA = rollUpToSku(winAMap);
  const skuRollB = rollUpToSku(winBMap);
  const emptyWindowAgg = (): WindowAgg => ({ spendTax: 0, spend: 0, advUnits: 0, adRevenue: 0, derivedAdSales: 0, adSales: 0, totalUnits: 0, orderUnits: 0, returns: 0, skuSpendTax: 0, skuSpend: 0, salesRevenue: 0 });

  const activeSkus = new Set<string>();
  skuRollA.forEach((w, sku) => { if (w.spendTax || w.advUnits || w.orderUnits || w.returns) activeSkus.add(sku); });
  metaMap.forEach((m, sku) => {
    if (m.fbaTotal <= 0 && m.fbmQty <= 0) return;
    // Real 30-day activity (checked above, order matters — activeSkus is
    // already fully populated by it) always wins regardless of listing
    // status. Only a SKU with NO activity at all, admitted purely because old
    // stock is still on the books, gets held back for being inactive.
    if (isInactiveListing(sku) && !activeSkus.has(sku)) return;
    activeSkus.add(sku);
  });
  const skuRows: SkuRow[] = [...activeSkus].map((sku) => ({
    sku,
    meta: metaMap.get(sku) || emptyMeta(sku),
    wA: skuRollA.get(sku) || emptyWindowAgg(),
    wB: skuRollB.get(sku) || emptyWindowAgg(),
  }));
  // Every other known Amazon SKU from master_product_skuid — no spend, no orders, no stock signal
  // at all this window — appended (not merged into activeSkus) purely so the seller can see what
  // ISN'T selling, sorted to the bottom below. Kept out of activeSkus itself so topWorstAcos /
  // negativeFinalNote / every other analytical pass above stays exactly as it already was.
  masterSkuidCatalog.forEach((entry) => {
    if (activeSkus.has(entry.sku)) return;
    // Reuse whatever metaMap already knows about this SKU (e.g. a price-listing row that named
    // it without generating enough activity to count as "active") rather than discarding it —
    // only fall back to the catalog's own name when nothing has resolved a real one yet.
    const meta = metaMap.get(entry.sku) || emptyMeta(entry.sku);
    if (meta.name === meta.sku) meta.name = resolveMasterName(entry.sku, entry.name);
    skuRows.push({ sku: entry.sku, meta, wA: skuRollA.get(entry.sku) || emptyWindowAgg(), wB: skuRollB.get(entry.sku) || emptyWindowAgg() });
  });
  skuRows.sort((a, b) => {
    const aActive = activeSkus.has(a.sku), bActive = activeSkus.has(b.sku);
    if (aActive !== bActive) return aActive ? -1 : 1;
    if (!aActive) return a.meta.name.localeCompare(b.meta.name);
    return (b.wA.spendTax - a.wA.spendTax) || (b.wA.orderUnits - a.wA.orderUnits);
  });

  // Worst-ACOS-first preview for the email body (the workbook itself carries the full detail) —
  // same reasoning as adSpendReportExport.ts's shortlist: a SKU that's barely spent anything can
  // show a wildly misleading ACOS from sheer small-sample noise, so a real-spend floor comes first.
  const ACOS_HIGHLIGHT_MIN_SPEND = 500;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  // SKU-grain figures for one window, in the shape the ACOS & TACOS sheet and the mail share.
  const toAtWindow = (w: WindowAgg): AcosTacosWindow => ({
    spend: w.spend, spendTax: w.spendTax, adOrders: w.advUnits, actualAdSales: w.adRevenue, derivedAdSales: w.derivedAdSales,
    orders: w.orderUnits, returns: w.returns, totalSales: w.salesRevenue,
  });
  // SKU-grain ACOS (all of the SKU's campaigns) — the same value as the ACOS & TACOS sheet: Spend (without
  // GST) ÷ the SKU's Ad Sales (actual + ad orders × price), else Spend ÷ price. acos is a FRACTION (0.25 =
  // 25%); a SKU whose ratio cannot be computed (no price) is left out of the list (worstAcos).
  const topWorstAcos = worstAcos(
    skuRows
      .filter((r) => r.sku !== UNMAPPED)
      .map((r) => ({ sku: r.sku, name: r.meta.name, spend: r.wA.spend, spendTax: r.wA.spendTax, acos: skuAcos(toAtWindow(r.wA), r.meta.price) })),
    ACOS_HIGHLIGHT_MIN_SPEND,
    5,
  );
  const totalSpend30 = r2(skuRows.reduce((a, r) => a + r.wA.spendTax, 0));
  const totalSpend7 = r2(skuRows.reduce((a, r) => a + r.wB.spendTax, 0));

  // Final is deliberately left unclamped (see buildWinCells below) because
  // that is what the seller's own workbook does — a return is dated by
  // request, not by its original order date, so it can legitimately belong to
  // an order placed before this window and outnumber this window's orders.
  // Clamping it to 0 would disagree with their workbook. Surfaced here as an
  // explicit, named list instead, so a negative Final reads as "a real return
  // against an earlier order", not as a bug in this report.
  const negativeFinalNote = (w: (r: SkuRow) => WindowAgg, label: string): string | null => {
    const hits = skuRows
      .filter((r) => r.sku !== UNMAPPED)
      .map((r) => ({ sku: r.sku, w: w(r) }))
      .filter(({ w }) => w.orderUnits - w.returns < 0);
    if (!hits.length) return null;
    return (
      `⚠ ${label}: Final (Orders − Returns) is negative for ${hits.length} SKU(s) — a return was recorded with no matching order in this window, so it belongs to an order placed in an earlier period ("returns without matching in-window order"). Left unclamped, matching the seller's own workbook: ` +
      hits.map((h) => `${h.sku} (Orders ${h.w.orderUnits}, Returns ${h.w.returns}, Final ${h.w.orderUnits - h.w.returns})`).join("; ") +
      "."
    );
  };
  const negativeFinalNote30 = negativeFinalNote((r) => r.wA, "Last 30 days");
  const negativeFinalNote7 = negativeFinalNote((r) => r.wB, "Last 7 days");

  // How far the MIS-synced Orders actually reach. If they stop before the
  // end of the "Last 7 days" window, that whole block is measured over fewer
  // real days than 7 — every 7-day Final/CPC/ACOS/TACOS then reads as "no
  // sales" for a reason that has nothing to do with demand. Same check as
  // weeklySalesExport.ts's staleDays, applied to this report's own window.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orderDates = (orderRows as any[]).map((r) => r.purchase_date).filter((d): d is string => !!d).sort();
  const dataThrough = orderDates.length ? orderDates[orderDates.length - 1] : null;
  const staleDays = dataThrough
    ? Math.max(0, Math.round((Date.parse(`${win7.end}T00:00:00Z`) - Date.parse(`${dataThrough}T00:00:00Z`)) / 86_400_000))
    : 0;
  const staleDataNote =
    staleDays > 0 && dataThrough
      ? `⚠ READ THIS FIRST — the uploaded/synced Orders data only reaches ${dotDate(dataThrough)}, but "Last 7 days" runs to ${dotDate(win7.end)}. So the 7-day block above is measured over ${Math.max(0, 7 - staleDays)} day(s) of real order data, not 7 — any SKU showing 0 Orders/Returns/Final there most likely just has no synced data for those missing days, not zero sales. The 30-day block also ends at ${dotDate(dataThrough)}, and Spend+Tax / Advertised Units / Ad Sales are counted only through that same last ERP order day (advertising uploaded after it is excluded), so spend and sales cover the same dates. Either sync/upload newer orders, or set the dashboard end date to ${dotDate(dataThrough)} and regenerate.`
      : null;
  // Same idea per return source (AM returns stopped syncing on 3 Sep 2026 while orders ran on).
  const coverage = await coveragePromise;
  // Orders come from the ERP table ONLY (9 Dec 2026) — nothing is filled from the daily upload — so a
  // window that runs past amazon_orders is warned about here; the selected range is never changed.
  const ordersCoverageWarnings = staleSourceWarnings(
    [{ label: "ERP Amazon orders (amazon_orders)", maxDate: coverage.am_orders?.maxDate ?? null, error: coverage.am_orders?.error }],
    endDate,
    "Orders, Total Sales, Final and TACOS are understated for those days (orders are read from the ERP table only; nothing is filled from the daily upload).",
    dotDate
  );
  const returnCoverageWarnings = staleSourceWarnings(
    [
      { label: "AM returns (amazon_returns)", maxDate: coverage.am_returns?.maxDate ?? null, error: coverage.am_returns?.error },
      { label: "FBA returns (amazon_fba_returns)", maxDate: coverage.fba_returns?.maxDate ?? null, error: coverage.fba_returns?.error },
      { label: "SellerFlex returns (amazon_seller_flex_return)", maxDate: coverage.sf_return?.maxDate ?? null, error: coverage.sf_return?.error },
    ],
    endDate,
    "Returns (and so Final and TACOS) are understated for those days.",
    dotDate
  );

  // Key Insights' MISSING DATA line, built from what is actually absent or stale instead of always
  // asking for SellerFlex/ledger uploads that may already be on file.
  const NO_MISSING_DATA = "None — every source used here reaches the report end date.";
  const missingSources = [
    ...(coverage.am_orders?.maxDate && coverage.am_orders.maxDate >= endDate ? [] : ["ERP Amazon orders"]),
    ...(coverage.am_returns?.maxDate && coverage.am_returns.maxDate >= endDate ? [] : ["AM returns"]),
    ...(coverage.fba_returns?.maxDate && coverage.fba_returns.maxDate >= endDate ? [] : ["FBA returns"]),
    ...(coverage.sf_return?.maxDate && coverage.sf_return.maxDate >= endDate ? [] : ["SellerFlex returns"]),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...((ledgerRawRows as any[]).length ? [] : ["Inventory Ledger"]),
  ];
  const missingDataNote = missingSources.length
    ? `Missing or not reaching ${dotDate(endDate)}: ${missingSources.join(", ")} — see the READ THIS FIRST lines on the Notes sheet.`
    : NO_MISSING_DATA;

  const buildAvailCells = (m: SkuMeta): (string | number)[] => {
    if (!m.isFba && m.fbaTotal <= 0) {
      // nothing in an Amazon warehouse yet — but a first shipment can already be on its way
      const inb = hasUploadedFbaInv ? (inboundShippedBySku.get(m.sku) || 0) : 0;
      return ["0", "", inb > 0 ? inb : "", "", ""];
    }
    const withStock = [...m.areaBalances.entries()].filter(([, v]) => v > 0).map(([a]) => a).sort();
    const available = withStock.length ? withStock.join(", ") : "0";
    // Same COUNTIF(states,0) semantic as the FBA status sheet's formula below:
    // only states the ledger reported and are currently 0 count as "not
    // available", not every account-wide state this SKU simply never shipped
    // to — that used to make almost every SKU read "No" here (accountAreas
    // covers the whole account, not just the areas this one SKU touched).
    const notAvailable = [...m.areaBalances.values()].filter((v) => v === 0).length;
    const inbound = hasUploadedFbaInv ? (inboundShippedBySku.get(m.sku) || 0) : "—";
    return [available, m.fbaTotal, inbound, notAvailable, notAvailable > 0 ? "No" : "Yes"];
  };

  const displayName = (m: SkuMeta): string => (m.name === UNMAPPED_LABEL ? UNMAPPED_LABEL : (m.campaignName || m.name));

  const colLetter = (c: number) => XLSX.utils.encode_col(c);
  const acosColor = (v: number) => (v < 0.25 ? "92D050" : v > 0.4 ? "FF0000" : "FFCC00");

  // ═══════════════════════════════════════════════════════════════════════
  // ── Analysis report sheet — dual block: Last 30 days | Last 7 days ──────
  // Mirrors analysisReportExport.ts's exact layout/colors/formulas (the live
  // report), just sourced from the uploaded historical data and keyed by
  // Campaign Name instead of Product (SB/SD spend is genuinely per-campaign).
  // ═══════════════════════════════════════════════════════════════════════
  // Spend+Tax (with GST) is for display and CPC; every ratio uses Spend (ex-GST). Ad Sales and Total
  // Sales sit beside ACOS and TACOS so each ratio can be checked by hand (ACOS = Spend ÷ Ad Sales; TACOS =
  // the SKU's Spend across all its campaigns ÷ Total Sales — the ACOS & TACOS sheet shows that SKU spend).
  // Total Sales is GROSS; Net Sales (gross − returned units × price) sits beside it.
  const WIN_COLS = ["Spend+Tax", "Spend (ex-GST)", "Advertised SKU Units (#)", "Total Units (#)", "Orders", "Returns", "Final", "CPC", "Ad Sales", "ACOS", "Total Sales (gross)", "Net Sales", "TACOS"];
  const W = { spendTax: 0, spend: 1, advUnits: 2, totalUnits: 3, orders: 4, returns: 5, final: 6, cpc: 7, adSales: 8, acos: 9, totalSales: 10, netSales: 11, tacos: 12 } as const;
  const AVAIL_COLS = ["Available", "Grand Total", "Inbound-shipped-quantity", "Number of FBA Not Available", "All FBA"];
  // Five lead columns, matching the seller's pivot: the composite Campaign*SKU
  // key it was grouped on, then the campaign and SKU it decomposes into. Both
  // key columns are literally headed "Row Labels" there (Excel's own pivot
  // caption) — kept verbatim so the sheets diff cleanly against each other.
  const LEAD_COLS = ["Row Labels", "Row Labels", "SKU ID", "FBA/MFN", "Price"];

  const label30 = `Last 30 days (${dotDate(win30.start)} to ${dotDate(win30.end)})`;
  const label7 = `Last 7 days (${dotDate(win7.start)} to ${dotDate(win7.end)})`;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const header0: any[] = Array(LEAD_COLS.length).fill("");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const header1: any[] = [...LEAD_COLS];
  header0.push(label30, ...Array(WIN_COLS.length - 1).fill(""));
  header1.push(...WIN_COLS);
  header0.push(label7, ...Array(WIN_COLS.length - 1).fill(""));
  header1.push(...WIN_COLS);
  header0.push("FBA Availability (current)", ...Array(AVAIL_COLS.length - 1).fill(""));
  header1.push(...AVAIL_COLS);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const aoa: any[][] = [header0, header1];

  const buildWinCells = (w: WindowAgg, price: number) => {
    const final = w.orderUnits - w.returns; // unclamped — matches the Final Excel formula below
    return [
      w.spendTax, w.spend, w.advUnits, w.totalUnits, w.orderUnits, w.returns, final, computeCpc(w),
      w.adSales, ratioCell(computeAcos(w, price)), w.salesRevenue, netSalesValue(w.salesRevenue, w.returns, price, w.orderUnits), ratioCell(computeTacos(w, price)),
    ];
  };

  rows.forEach((row) => {
    // Unrounded, so a price-based ACOS / TACOS checks by hand against this cell exactly.
    const price = row.meta.price;
    const skuLabel = row.sku === UNMAPPED ? "—" : row.sku;
    const campaignLabel = row.sku === UNMAPPED ? UNMAPPED_LABEL : (row.campaign || displayName(row.meta));
    aoa.push([
      `${campaignLabel}*${skuLabel}`, campaignLabel, skuLabel, row.meta.channel, price,
      ...buildWinCells(row.wA, row.meta.price),
      ...buildWinCells(row.wB, row.meta.price),
      ...buildAvailCells(row.meta),
    ]);
  });

  // Grand-total row. Spend+Tax and Advertised Units sum over the campaign x SKU
  // ROWS (each is that pair's own spend, so the sum is the account total), but
  // Total Units / Orders / Returns are SKU-grain figures repeated on every
  // campaign row for a SKU — summing the rows would count them once per
  // campaign. They are summed over the deduplicated per-SKU view instead.
  // ACOS / TACOS come from aggregated sums (overallAcos / overallTacos): Σ Spend (ex-GST) ÷ Σ Ad
  // Sales and Σ Spend ÷ Σ Total Sales — never an average of the row percentages.
  const shownSkus = new Set(rows.map((r) => r.sku));
  const pickPair = (w: WindowAgg) => ({ spend: w.spend, spendTax: w.spendTax, advUnits: w.advUnits, adRevenue: w.adRevenue });
  const pickSku = (w: WindowAgg) => ({ totalUnits: w.totalUnits, orderUnits: w.orderUnits, returns: w.returns, totalRevenue: w.salesRevenue });
  const grandTotals = (getW: (r: Row) => WindowAgg, getSkuW: (r: SkuRow) => WindowAgg): GrandTotals =>
    computeGrandTotals(
      rows.map((row) => ({ sku: row.sku, ...pickPair(getW(row)), price: row.meta.price })),
      // Only the SKUs actually listed above — skuRows also covers SKUs with orders
      // or stock but no ad activity, which have no row in this sheet, and totalling
      // them here would make the row larger than anything visible in the column.
      skuRows.filter((r) => shownSkus.has(r.sku)).map((row) => ({ sku: row.sku, ...pickSku(getSkuW(row)), price: row.meta.price })),
    );
  const grand30 = grandTotals((r) => r.wA, (r) => r.wA);
  const grand7 = grandTotals((r) => r.wB, (r) => r.wB);
  const totalRowCells = (t: GrandTotals) =>
    // Final stays unclamped, matching every row above it and the negativeFinalNote rule.
    [t.spendTax, t.spend, t.advUnits, t.totalUnits, t.orderUnits, t.returns, t.final, t.cpc,
      t.adRevenue, ratioCell(t.acos), t.totalRevenue, t.netRevenue, ratioCell(t.tacos)];
  const gFbaTotal = skuRows.reduce((sum, r) => sum + r.meta.fbaTotal, 0);
  const grandRowIdx = aoa.length;
  aoa.push([
    // A window with days that have no ad rows says so on the row itself (data-freshness rule, 9 Dec 2026).
    adMissing30.length ? `GRAND TOTAL (⚠ no ad data for ${adMissing30.length} day(s)${adMissing7.length ? `, ${adMissing7.length} in the 7-day window` : ""} — see Notes)` : "GRAND TOTAL", "", "", "", "",
    ...totalRowCells(grand30),
    ...totalRowCells(grand7),
    "", gFbaTotal, "", "", "",
  ]);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const totalCols = header1.length;
  const b30 = LEAD_COLS.length;
  const b7 = b30 + WIN_COLS.length;
  const bAvail = b7 + WIN_COLS.length;

  // Live formulas only on the display columns (Final, CPC). ACOS / TACOS are cached values with NO
  // formula: the actual / derived / price-fallback choice can't be expressed as one cell formula without
  // duplicating the rule, and a formula that could disagree with its cached value is worse than none.
  for (const blockStart of [b30, b7]) {
    const spendTaxCol = colLetter(blockStart + W.spendTax);
    const advUnitsCol = colLetter(blockStart + W.advUnits);
    const ordersCol = colLetter(blockStart + W.orders);
    const returnsCol = colLetter(blockStart + W.returns);
    const finalCol = colLetter(blockStart + W.final);
    const cpcCol = colLetter(blockStart + W.cpc);
    for (let r = 2; r < grandRowIdx; r++) {
      const excelRow = r + 1;
      const finalAddr = `${finalCol}${excelRow}`;
      const cpcAddr = `${cpcCol}${excelRow}`;
      if (ws[finalAddr]) ws[finalAddr].f = `${ordersCol}${excelRow}-${returnsCol}${excelRow}`;
      if (ws[cpcAddr]) ws[cpcAddr].f = cpcFormula(`${spendTaxCol}${excelRow}`, `${advUnitsCol}${excelRow}`);
    }
  }

  // Merges: each window block spans its columns in row 0. The lead columns are
  // deliberately NOT merged down — their labels live in row 1 with row 0 left
  // blank above them, as in the seller's pivot. Merging would make Excel show
  // the (empty) row-0 cell and hide every lead label.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const merges: any[] = [];
  merges.push({ s: { r: 0, c: b30 }, e: { r: 0, c: b30 + WIN_COLS.length - 1 } });
  merges.push({ s: { r: 0, c: b7 }, e: { r: 0, c: b7 + WIN_COLS.length - 1 } });
  merges.push({ s: { r: 0, c: bAvail }, e: { r: 0, c: bAvail + AVAIL_COLS.length - 1 } });
  ws["!merges"] = merges;

  // Header styling — indigo group/column rows; 7-day block gets a distinct
  // accent hue so the two windows read apart at a glance; green for availability.
  for (let r = 0; r <= 1; r++) {
    for (let c = 0; c < totalCols; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) ws[addr] = { t: "s", v: "" };
      let fill = r === 0 ? "312E81" : "4F46E5";
      if (c >= b7 && c < bAvail) fill = r === 0 ? "3730A3" : "6366F1";
      if (c >= bAvail) fill = r === 0 ? "065F46" : "059669";
      ws[addr].s = {
        font: { bold: true, color: { rgb: "FFFFFF" }, sz: r === 0 ? 11 : 10 },
        fill: { fgColor: { rgb: fill } },
        alignment: { horizontal: "center", vertical: "center", wrapText: true },
        border: { bottom: { style: "medium", color: { rgb: "1E1B4B" } } },
      };
    }
  }

  for (let r = 2; r < aoa.length; r++) {
    const isGrand = r === grandRowIdx;
    for (let c = 0; c < totalCols; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = ws[addr];
      if (!cell) continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const style: any = {
        font: { color: { rgb: "1F2937" }, bold: isGrand },
        alignment: { vertical: "center", horizontal: c === 0 ? "left" : "center" },
        border: {
          bottom: { style: isGrand ? "medium" : "thin", color: { rgb: isGrand ? "312E81" : "E5E7EB" } },
          ...(isGrand ? { top: { style: "medium", color: { rgb: "312E81" } } } : {}),
        },
      };
      const isPriceCol = c === LEAD_COLS.length - 1;
      let posInWin = -1;
      if (c >= b30 && c < b7) posInWin = c - b30;
      else if (c >= b7 && c < bAvail) posInWin = c - b7;

      if (isPriceCol) {
        style.numFmt = "#,##0.00";
      } else if (posInWin >= 0) {
        if (posInWin === W.spendTax || posInWin === W.spend || posInWin === W.cpc || posInWin === W.adSales || posInWin === W.totalSales || posInWin === W.netSales) style.numFmt = "#,##0.00";
        else if (posInWin >= W.advUnits && posInWin <= W.final) style.numFmt = "#,##0";
        else if (posInWin === W.acos || posInWin === W.tacos) {
          // Numeric ratios keep the colour bands; a blank (no valid price) cell gets none.
          style.numFmt = PCT_FMT;
          if (typeof cell.v === "number" && cell.v > 0) {
            style.fill = { fgColor: { rgb: acosColor(cell.v) } };
            style.font = { color: { rgb: cell.v > 0.4 ? "FFFFFF" : "000000" }, bold: true };
          }
        }
        if (posInWin === W.final && typeof cell.v === "number" && cell.v < 0) {
          style.font = { color: { rgb: "B91C1C" }, bold: true };
        }
      } else if (c === 0 || c === 1) {
        style.font = { color: { rgb: "111827" }, bold: true };
      } else if (c === 2) {
        style.font = { color: { rgb: "4338CA" }, bold: true };
      }
      cell.s = style;
    }
  }

  const cols = [{ wch: 52 }, { wch: 40 }, { wch: 24 }, { wch: 11 }, { wch: 10 }];
  for (let i = 0; i < 2; i++) {
    cols.push({ wch: 11 }, { wch: 11 }, { wch: 13 }, { wch: 11 }, { wch: 9 }, { wch: 9 }, { wch: 8 }, { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 10 });
  }
  cols.push({ wch: 46 }, { wch: 11 }, { wch: 22 }, { wch: 24 }, { wch: 8 });
  ws["!cols"] = cols;
  ws["!rows"] = [{ hpt: 22 }, { hpt: 40 }];
  ws["!views"] = [{ state: "frozen", xSplit: LEAD_COLS.length, ySplit: 2 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Analysis report");

  // ═══════════════════════════════════════════════════════════════════════
  // ── "ACOS & TACOS" sheet (renamed from "TACOS", 9 Dec 2026) — one row per SKU, a "Last 30 days"
  // block then a "Last 7 days" block, each closed by a platform total row (Σ figures, ratios from the
  // sums). Rows and totals are built by buildAcosTacosSheet (historicalTotalsRules.ts, unit-tested).
  // ═══════════════════════════════════════════════════════════════════════
  // Keyed per SKU, not per campaign x SKU: TACOS measures a SKU's whole ad cost against its whole sales.
  // A SKU appears when it has spend, ad orders, ad sales, orders or returns in the 30-day window
  // (zero-activity catalogue SKUs are left out), so the block sums reconcile to the Analysis report
  // GRAND TOTAL. Unmapped SB/SD spend is its own row for the same reason.
  const asinBySku = new Map<string, string>();
  const noteAsin = (sku: unknown, asin: unknown) => {
    const k = String(sku || ""), a = String(asin || "").trim();
    if (k && a && !asinBySku.has(k)) asinBySku.set(k, a);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  priceListingRows.forEach((r: any) => noteAsin(r.seller_sku, r.asin1 ?? r.raw?.asin1));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spRows.forEach((r: any) => noteAsin(r.advertised_sku, r.advertised_asin));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => noteAsin(r.sku, r.asin));

  const atSkus: AcosTacosSkuInput[] = [...skuRollA.entries()]
    .filter(([sku, w]) => sku !== UNMAPPED && (tacosSheetRowIncluded(w, false) || w.adSales > 0 || w.advUnits > 0))
    .sort(([a], [b]) => {
      const ka = excelSortKey(a), kb = excelSortKey(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    })
    .map(([sku, w]) => {
      const meta = metaMap.get(sku) || emptyMeta(sku);
      return {
        sku,
        asin: asinBySku.get(sku) || "",
        name: meta.name,
        price: meta.price,
        w30: toAtWindow(w),
        w7: toAtWindow(skuRollB.get(sku) || emptyWindowAgg()),
      };
    });
  const unmappedA = skuRollA.get(UNMAPPED), unmappedB = skuRollB.get(UNMAPPED);
  const atSheet = buildAcosTacosSheet(
    atSkus,
    unmappedA || unmappedB ? { w30: toAtWindow(unmappedA || emptyWindowAgg()), w7: toAtWindow(unmappedB || emptyWindowAgg()) } : null,
    { label30, label7 },
  );
  const wsAt = XLSX.utils.aoa_to_sheet(atSheet.aoa);
  const atCols = ACOS_TACOS_COLS.length;
  // Final and CPC keep live formulas (cached values are written too: xlsx-js-style drops a formula cell
  // with no value). ACOS / TACOS are values only — see the Analysis report comment.
  for (const r of [...atSheet.dataRows, ...atSheet.totalRows]) {
    const er = r + 1;
    const finalAddr = `${colLetter(AT.final)}${er}`, cpcAddr = `${colLetter(AT.cpc)}${er}`;
    if (wsAt[finalAddr]) wsAt[finalAddr].f = `${colLetter(AT.orders)}${er}-${colLetter(AT.returns)}${er}`;
    if (wsAt[cpcAddr]) wsAt[cpcAddr].f = cpcFormula(`${colLetter(AT.spendTax)}${er}`, `${colLetter(AT.adOrders)}${er}`);
  }
  wsAt["!merges"] = atSheet.captionRows.map((r) => ({ s: { r, c: 0 }, e: { r, c: atCols - 1 } }));
  const atTotalSet = new Set(atSheet.totalRows), atUnmappedSet = new Set(atSheet.unmappedRows);
  const atCaptionSet = new Set(atSheet.captionRows), atHeaderSet = new Set(atSheet.headerRows);
  for (let r = 0; r < atSheet.aoa.length; r++) {
    // The 7-day block gets the lighter indigo, as on the Analysis report.
    const is7 = r > atSheet.totalRows[0];
    for (let c = 0; c < atCols; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (atCaptionSet.has(r) || atHeaderSet.has(r)) {
        if (!wsAt[addr]) wsAt[addr] = { t: "s", v: "" };
        const fill = atCaptionSet.has(r) ? (is7 ? "3730A3" : "312E81") : (is7 ? "6366F1" : "4F46E5");
        wsAt[addr].s = {
          font: { bold: true, color: { rgb: "FFFFFF" }, sz: atCaptionSet.has(r) ? 11 : 10 },
          fill: { fgColor: { rgb: fill } },
          alignment: { horizontal: atCaptionSet.has(r) ? "left" : "center", vertical: "center", wrapText: true },
        };
        continue;
      }
      const cell = wsAt[addr];
      if (!cell) continue;
      const isTotal = atTotalSet.has(r);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const style: any = {
        font: { color: { rgb: "1F2937" }, bold: isTotal },
        alignment: { horizontal: c <= AT.name ? "left" : "center", vertical: "center" },
        ...(isTotal ? { border: { top: { style: "medium", color: { rgb: "312E81" } }, bottom: { style: "medium", color: { rgb: "312E81" } } } } : {}),
        ...(atUnmappedSet.has(r) ? { fill: { fgColor: { rgb: "FEF3C7" } } } : {}),
      };
      if (c === AT.price || c === AT.spend || c === AT.spendTax || c === AT.adSales || c === AT.totalSales || c === AT.netSales || c === AT.cpc || c === AT.acosDen || c === AT.tacosDen) {
        style.numFmt = "#,##0.00";
      } else if (c >= AT.adOrders && c <= AT.final) {
        style.numFmt = "#,##0";
        if (c === AT.final && typeof cell.v === "number" && cell.v < 0) style.font = { color: { rgb: "B91C1C" }, bold: true };
      } else if (c === AT.acos || c === AT.tacos) {
        style.numFmt = PCT_FMT;
        if (typeof cell.v === "number" && cell.v > 0) {
          style.fill = { fgColor: { rgb: acosColor(cell.v) } };
          style.font = { bold: true, color: { rgb: cell.v > 0.4 ? "FFFFFF" : "000000" } };
        }
      }
      cell.s = style;
    }
  }
  wsAt["!cols"] = [
    { wch: 22 }, { wch: 13 }, { wch: 44 }, { wch: 11 }, { wch: 13 }, { wch: 13 }, { wch: 10 }, { wch: 13 },
    { wch: 10 }, { wch: 9 }, { wch: 10 }, { wch: 14 }, { wch: 13 }, { wch: 11 }, { wch: 9 }, { wch: 9 },
  ];
  wsAt["!views"] = [{ state: "frozen", xSplit: 1, ySplit: 2 }];
  XLSX.utils.book_append_sheet(wb, wsAt, ACOS_TACOS_SHEET_NAME);

  // ── FBA status sheet ── one row per FBA SKU: stock-on-hand pivoted by
  // state (a current snapshot, not time-windowed), plus the Available /
  // Number-of-FBA-Not-Available / All-FBA formulas.
  // Per-SKU, not per campaign x SKU: stock on hand belongs to the SKU, so a SKU
  // advertised by two campaigns must still appear once with one stock figure.
  const fbaRows = skuRows.filter((r) => r.sku !== UNMAPPED && (r.meta.isFba || r.meta.fbaTotal > 0));
  const areaList = [...accountAreas].sort();
  const fbaHeader = ["SKU ID", ...areaList, "Available", "Grand Total", "Inbound-shipped-quantity", "Number of FBA Not Available", "All FBA"];
  const fbaAoa: (string | number | undefined)[][] = [fbaHeader];
  fbaRows.forEach((row) => {
    // A state this SKU's ledger rows never mention must be a genuinely BLANK
    // cell — matching the seller's own workbook. COUNTIF(range,0) below only
    // counts real zero VALUES, never blanks, so writing 0 for every unstocked
    // state (regardless of whether the ledger ever tracked that state for this
    // SKU) made almost every SKU count as "not available" somewhere and broke
    // "All FBA" (showed "No" for nearly all of them). A state the ledger DOES
    // carry a row for, net zero, must still be a literal 0 — that is the
    // seller's own "not available there" signal (see the has() distinction in
    // the ledger-ingest block above).
    const areaVals = areaList.map((st) => (row.meta.areaBalances.has(st) ? row.meta.areaBalances.get(st) : undefined));
    const inbound = hasUploadedFbaInv ? (inboundShippedBySku.get(row.sku) || 0) : "—";
    fbaAoa.push([row.sku, ...areaVals, "", row.meta.fbaTotal, inbound, "", ""]);
  });
  const wsFba = XLSX.utils.aoa_to_sheet(fbaAoa);
  if (areaList.length > 0) {
    const stateColStart = colLetter(1);
    const stateColEnd = colLetter(areaList.length);
    const availCol = colLetter(1 + areaList.length);
    // Layout after the state block: Available(+1), Grand Total(+2),
    // Inbound-shipped-quantity(+3), Number of FBA Not Available(+4), All FBA(+5)
    // — offsets are relative to availCol, i.e. +3/+4 from here. This used to
    // read +2/+3, which landed COUNTIF on Inbound-shipped-quantity (silently
    // overwriting the real uploaded value with a formula) and IF on Number-of-
    // FBA-Not-Available, leaving the true All FBA column blank.
    const notAvailCol = colLetter(1 + areaList.length + 3);
    const allFbaCol = colLetter(1 + areaList.length + 4);
    for (let i = 0; i < fbaRows.length; i++) {
      const r = i + 2;
      const meta = fbaRows[i].meta;
      const ifParts = areaList
        .map((_, si) => {
          const letter = colLetter(1 + si);
          return `IF(${letter}${r}>0,$${letter}$1&", ","")`;
        })
        .join("&");
      // Each of these carries BOTH the formula (so the sheet stays live and
      // editable like the seller's own workbook) and a pre-computed value.
      // The value is not optional: xlsx-js-style DROPS a formula cell that has
      // no cached `v` when writing the file, so a formula-only cell vanished
      // entirely and these three columns arrived blank in every export.
      // Computed from the same state balances the formula ranges over, so the
      // two can't disagree — and Excel still recalculates on edit.
      const withStock = areaList.filter((st) => (meta.areaBalances.get(st) ?? 0) > 0);
      const availableVal = withStock.length ? withStock.join(", ") : "0";
      // Mirrors COUNTIF(states,0): only a state the ledger actually reported
      // and is currently zero counts as "not available" — a state this SKU
      // simply never shipped to is blank, and COUNTIF ignores blanks.
      const notAvailVal = areaList.filter((st) => meta.areaBalances.get(st) === 0).length;
      wsFba[`${availCol}${r}`] = { t: "s", v: availableVal, f: `TRIM(SUBSTITUTE(${ifParts},", "," ",LEN(${ifParts})-LEN(SUBSTITUTE(${ifParts},",",""))))` };
      wsFba[`${notAvailCol}${r}`] = { t: "n", v: notAvailVal, f: `COUNTIF(${stateColStart}${r}:${stateColEnd}${r},0)` };
      wsFba[`${allFbaCol}${r}`] = { t: "s", v: notAvailVal > 0 ? "No" : "Yes", f: `IF(${notAvailCol}${r}>0,"No","Yes")` };
    }
  }
  for (let c = 0; c < fbaHeader.length; c++) {
    const addr = `${colLetter(c)}1`;
    if (!wsFba[addr]) wsFba[addr] = { t: "s", v: "" };
    wsFba[addr].s = {
      font: { bold: true, color: { rgb: "FFFFFF" } },
      fill: { fgColor: { rgb: "059669" } },
      alignment: { horizontal: "center", vertical: "center", wrapText: true },
    };
  }
  wsFba["!cols"] = [{ wch: 20 }, ...areaList.map(() => ({ wch: 12 })), { wch: 46 }, { wch: 11 }, { wch: 22 }, { wch: 24 }, { wch: 8 }];
  XLSX.utils.book_append_sheet(wb, wsFba, "FBA status");

  // ═══════════════════════════════════════════════════════════════════════
  // ── Orders / Returns / Adspend leaderboards sheet — 4 independent top-N
  // lists (Orders by SKU, Returns by SKU, Adspend by campaign, Adspend by
  // SKU), each now split into its own 30-day / 7-day pair, matching the
  // dashboard's trailing-window convention used everywhere else in this
  // workbook. Each column-group is sorted on its own — a given row is NOT a
  // joined record.
  // ═══════════════════════════════════════════════════════════════════════
  const topOrders = (map: Map<string, WindowAgg>) =>
    [...map.entries()].filter(([sku, w]) => sku !== UNMAPPED && w.orderUnits > 0).map(([sku, w]): [string, number] => [sku, w.orderUnits]).sort((a, b) => b[1] - a[1]);
  const topReturns = (map: Map<string, WindowAgg>) =>
    [...map.entries()].filter(([sku, w]) => sku !== UNMAPPED && w.returns > 0).map(([sku, w]): [string, number] => [sku, w.returns]).sort((a, b) => b[1] - a[1]);

  // Adspend by campaign x SKU — the same grain the Analysis report uses, so an
  // SB/SD campaign contributes one line per SKU it was split across rather than
  // hiding the split behind a single arbitrarily-chosen SKU.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function campaignSpendMap(rowsSp: any[], rowsSb: any[], rowsSd: any[]): Map<string, number> {
    const map = new Map<string, number>();
    const add = (campaignName: string | undefined, sku: string | undefined, spend: number | undefined) => {
      if (!campaignName) return;
      const key = `${campaignName}*${sku || ""}`;
      map.set(key, (map.get(key) || 0) + (spend || 0));
    };
    // Same spend basis as aggregateWindow, so this list adds up to the Analysis report's total:
    // unnamed Brand/Display split rows get their own labelled line instead of being dropped, and
    // SB/SD campaign-days already split onto SKUs are skipped below.
    rowsSp.forEach((r) => add(r.campaign_name || "(Brand/Display split, unnamed)", r.advertised_sku, r.spend));
    const splitDays = spCampaignDays(rowsSp);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const addCampaignLevel = (r: any) => {
      const shares = campaignShares(r.campaign_name);
      if (!shares) { add(r.campaign_name, "", r.spend); return; }
      shares.forEach(({ sku, share }) => add(r.campaign_name, sku, (r.spend || 0) * share));
    };
    rowsSb.forEach((r) => { if (!isSplitCoveredCampaignRow(r, splitDays)) addCampaignLevel(r); });
    rowsSd.forEach((r) => { if (!isSplitCoveredCampaignRow(r, splitDays)) addCampaignLevel(r); });
    return map;
  }
  const topAdspendByCampaign = (map: Map<string, number>) =>
    [...map.entries()].filter(([, spend]) => spend > 0).map((e): [string, number] => [e[0], e[1]]).sort((a, b) => b[1] - a[1]);
  const topAdspendBySku = (map: Map<string, WindowAgg>) =>
    [...map.entries()].filter(([sku, w]) => sku !== UNMAPPED && w.spendTax > 0).map((e): [string, number, number] => [e[0], e[1].spend, e[1].advUnits]).sort((a, b) => b[1] - a[1]);

  const lbOrders30 = topOrders(skuRollA), lbOrders7 = topOrders(skuRollB);
  const lbReturns30 = topReturns(skuRollA), lbReturns7 = topReturns(skuRollB);
  const campSpend30 = campaignSpendMap(spRows, sbRows, sdRows);
  const campSpend7 = campaignSpendMap(spRows7, sbRows7, sdRows7);
  const lbAdCamp30 = topAdspendByCampaign(campSpend30), lbAdCamp7 = topAdspendByCampaign(campSpend7);
  const lbAdSku30 = topAdspendBySku(skuRollA), lbAdSku7 = topAdspendBySku(skuRollB);

  const lbRowCount = Math.max(
    lbOrders30.length, lbOrders7.length, lbReturns30.length, lbReturns7.length,
    lbAdCamp30.length, lbAdCamp7.length, lbAdSku30.length, lbAdSku7.length,
  );

  // Column layout mirrors the seller's sheet exactly: four 5-wide Adspend
  // groups, then two 3-wide Orders groups and two Returns groups (the last
  // without its trailing spacer) = 31 columns. Each group is its own
  // independently sorted top-N list, so a spacer column separates them and a
  // given row is NOT a joined record across groups.
  const LB_GROUPS: { width: number; label30: boolean }[] = [
    { width: 5, label30: true }, { width: 5, label30: false },   // Adspend by campaign*SKU
    { width: 5, label30: true }, { width: 5, label30: false },   // Adspend by SKU
    { width: 3, label30: true }, { width: 3, label30: false },   // Orders
    { width: 3, label30: true }, { width: 2, label30: false },   // Returns
  ];
  const lbStarts: number[] = [];
  LB_GROUPS.reduce((acc, g) => { lbStarts.push(acc); return acc + g.width; }, 0);
  const lbTotalCols = LB_GROUPS.reduce((s, g) => s + g.width, 0);

  // Row 0: the three section captions. Row 1: the window each group covers.
  // There is no third header row — the seller's sheet labels nothing further,
  // and the column meaning is fixed by position (key, spend, spend+tax, units).
  const lbHeader0: string[] = Array(lbTotalCols).fill("");
  lbHeader0[lbStarts[0]] = "Adspend";
  lbHeader0[lbStarts[4]] = "Orders";
  lbHeader0[lbStarts[6]] = "Returns";
  const lbHeader1: string[] = Array(lbTotalCols).fill("");
  LB_GROUPS.forEach((g, i) => { lbHeader1[lbStarts[i]] = g.label30 ? "30 days" : "7 days"; });

  const lbAoa: (string | number)[][] = [lbHeader0, lbHeader1];
  const spacer = (n: number) => Array(n).fill("") as (string | number)[];
  for (let i = 0; i < lbRowCount; i++) {
    lbAoa.push([
      // Adspend by campaign*SKU — no per-SKU unit count exists at this grain.
      lbAdCamp30[i]?.[0] ?? "", lbAdCamp30[i]?.[1] ?? "", "", ...spacer(2),
      lbAdCamp7[i]?.[0] ?? "", lbAdCamp7[i]?.[1] ?? "", "", ...spacer(2),
      // Adspend by SKU — key, spend, spend+tax, advertised units.
      lbAdSku30[i]?.[0] ?? "", lbAdSku30[i]?.[1] ?? "", "", lbAdSku30[i]?.[2] ?? "", "",
      lbAdSku7[i]?.[0] ?? "", lbAdSku7[i]?.[1] ?? "", "", lbAdSku7[i]?.[2] ?? "", "",
      lbOrders30[i]?.[0] ?? "", lbOrders30[i]?.[1] ?? "", "",
      lbOrders7[i]?.[0] ?? "", lbOrders7[i]?.[1] ?? "", "",
      lbReturns30[i]?.[0] ?? "", lbReturns30[i]?.[1] ?? "", "",
      lbReturns7[i]?.[0] ?? "", lbReturns7[i]?.[1] ?? "",
    ]);
  }
  const wsLb = XLSX.utils.aoa_to_sheet(lbAoa);
  // Spend+Tax stays a live formula (= Spend x that row's own GST rate) so the
  // rate is visible and editable in the sheet rather than baked into a value.
  const lbSpendTaxCol = (groupIdx: number) => colLetter(lbStarts[groupIdx] + 2);
  for (let i = 0; i < lbRowCount; i++) {
    const r = i + 3; // 2 header rows
    // Campaign x SKU rows are [key, spend]; by-SKU rows add advertised units.
    const put = (groupIdx: number, present: readonly [string, number, ...number[]] | undefined) => {
      if (!present) return;
      const spendCol = colLetter(lbStarts[groupIdx] + 1);
      // groupIdx 0/1 key on "campaign*sku" (see campaignSpendMap); 2/3 key on
      // a bare sku (see topAdspendBySku) — either way the SKU is what its own
      // GST rate is looked up by.
      const sku = groupIdx < 2 ? present[0].split("*").pop() || "" : present[0];
      const gst = gstMultiplierFromTax(resolveSkuidTax(sku));
      // Cached value as well as the formula — xlsx-js-style drops a formula
      // cell with no `v`, which silently blanked this whole column. present[1]
      // is the pre-tax spend, so this is the same arithmetic the formula shows.
      wsLb[`${lbSpendTaxCol(groupIdx)}${r}`] = { t: "n", v: present[1] * gst, f: `${spendCol}${r}*${gst}` };
    };
    put(0, lbAdCamp30[i]); put(1, lbAdCamp7[i]); put(2, lbAdSku30[i]); put(3, lbAdSku7[i]);
  }
  wsLb["!merges"] = [
    { s: { r: 0, c: lbStarts[0] }, e: { r: 0, c: lbStarts[4] - 1 } },
    { s: { r: 0, c: lbStarts[4] }, e: { r: 0, c: lbStarts[6] - 1 } },
    { s: { r: 0, c: lbStarts[6] }, e: { r: 0, c: lbTotalCols - 1 } },
    ...LB_GROUPS.map((g, i) => ({ s: { r: 1, c: lbStarts[i] }, e: { r: 1, c: lbStarts[i] + g.width - 1 } })),
  ];
  const lbGroupOf = (c: number) => {
    for (let i = LB_GROUPS.length - 1; i >= 0; i--) if (c >= lbStarts[i]) return i;
    return 0;
  };
  for (let r = 0; r <= 1; r++) {
    for (let c = 0; c < lbTotalCols; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!wsLb[addr]) wsLb[addr] = { t: "s", v: "" };
      const fill = r === 0 ? "312E81" : LB_GROUPS[lbGroupOf(c)].label30 ? "4F46E5" : "6366F1";
      wsLb[addr].s = {
        font: { bold: true, color: { rgb: "FFFFFF" }, sz: r === 0 ? 11 : 10 },
        fill: { fgColor: { rgb: fill } },
        alignment: { horizontal: "center", vertical: "center", wrapText: true },
      };
    }
  }
  wsLb["!cols"] = Array.from({ length: lbTotalCols }, (_, c) => {
    const g = lbGroupOf(c);
    const offset = c - lbStarts[g];
    if (offset === 0) return { wch: g < 2 ? 46 : 22 };   // the key column
    if (offset >= LB_GROUPS[g].width - 1) return { wch: 3 }; // spacer
    return { wch: 12 };
  });
  wsLb["!views"] = [{ state: "frozen", ySplit: 2 }];
  XLSX.utils.book_append_sheet(wb, wsLb, "Orders, returns, adspend");


  // ── Raw sheets — verbatim dumps of the uploaded exports ───────────────────
  // Every uploaded row keeps its original CSV row in a `raw` JSON column, so
  // these sheets reproduce the seller's workbook column-for-column instead of a
  // hand-picked subset. Headers are the canonical export headers including their
  // quirks — the leading space in " Merchant SKU", the trailing one in
  // "is-prime " and "Date " — because the seller's own sheets key off those.
  //
  // A few columns in that workbook are not in Amazon's export at all; they were
  // derived in Excel (an IST timestamp beside the UTC purchase date, a date-only
  // column, the Campaign*SKU pivot key, the ledger's Area, the FBA return's
  // split date/time). Those are computed here so the sheet has no gaps.

  /** Match a header to a raw key ignoring case, spaces and punctuation, so a
   * header still resolves when the upload mangled it (the "₹" in
   * "7 Day Total Sales (₹)" arrives as "?" from some CSV encodings). */
  const normHeader = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

  // Derived columns get `get`, the same tolerant lookup the plain columns use, so
  // a header that arrives with different case/spacing still resolves. Reading
  // raw[...] directly would silently blank the column instead.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type RawResolver = (row: any, get: (header: string) => unknown) => unknown;

  /** Numbers arrive from CSV as strings; Excel should hold them as numbers.
   * Values with a meaningful leading zero (a "007" SKU) stay text. */
  function coerceScalar(v: unknown): unknown {
    if (typeof v !== "string") return v;
    const t = v.trim();
    if (!t) return "";
    if (/^0\d/.test(t)) return v;
    if (!/^-?\d*\.?\d+(e[+-]?\d+)?$/i.test(t)) return v;
    const n = Number(t);
    return Number.isFinite(n) ? n : v;
  }

  function buildRawSheet(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dataRows: any[],
    headers: string[],
    derived: Record<string, RawResolver> = {},
    /** Headers holding Excel serials, mapped to the format to display them with. */
    dateFormats: Record<string, string> = {},
  ) {
    // The raw key set is the same for every row of one upload, but union across
    // rows anyway so a partially-populated upload cannot drop a whole column.
    const keyIndex = new Map<string, string>();
    dataRows.forEach((r) => {
      const raw = (r?.raw || {}) as Record<string, unknown>;
      Object.keys(raw).forEach((k) => {
        const n = normHeader(k);
        if (!keyIndex.has(n)) keyIndex.set(n, k);
      });
    });
    // Blanks are emitted as null, NOT "": aoa_to_sheet skips null and writes no
    // cell at all, while "" writes a real (empty) cell. These exports are sparse
    // — most rows leave promotion, gift-wrap and SafeT columns empty — so on
    // ~470k cells that difference is several MB of XML.
    const rawAoa: unknown[][] = [headers];
    dataRows.forEach((r) => {
      const raw = (r?.raw || {}) as Record<string, unknown>;
      const get = (header: string): unknown => {
        const key = keyIndex.get(normHeader(header));
        return key === undefined ? undefined : raw[key];
      };
      rawAoa.push(headers.map((h) => {
        const d = derived[h];
        if (d) {
          const dv = d(r, get);
          return dv === undefined || dv === null || dv === "" ? null : dv;
        }
        const v = get(h);
        if (v === undefined || v === null) return null;
        const c = coerceScalar(v);
        return c === "" ? null : c;
      }));
    });
    const rws = XLSX.utils.aoa_to_sheet(rawAoa, { cellDates: true });
    // Give the serial columns a date number format, otherwise Excel shows the
    // bare serial (46225.9) instead of a date.
    Object.entries(dateFormats).forEach(([header, fmt]) => {
      const c = headers.indexOf(header);
      if (c < 0) return;
      for (let r = 1; r < rawAoa.length; r++) {
        const cell = rws[XLSX.utils.encode_cell({ r, c })];
        if (cell && typeof cell.v === "number") cell.z = fmt;
      }
    });
    for (let c = 0; c < headers.length; c++) {
      const addr = XLSX.utils.encode_cell({ r: 0, c });
      if (!rws[addr]) continue;
      rws[addr].s = {
        font: { bold: true, color: { rgb: "FFFFFF" } },
        fill: { fgColor: { rgb: "4F46E5" } },
        alignment: { horizontal: "center", vertical: "center" },
      };
    }
    rws["!cols"] = headers.map((h) => ({ wch: Math.min(42, Math.max(12, h.length + 4)) }));
    rws["!views"] = [{ state: "frozen", ySplit: 1 }];
    return rws;
  }

  // Date cells are written as raw Excel SERIAL NUMBERS, not JS Dates. SheetJS
  // converts a Date using the HOST machine's timezone offset, so a Date already
  // shifted into IST comes out shifted twice (+11:00) on an IST box and not at
  // all on a UTC one — the same code would produce different spreadsheets on a
  // laptop and on the deploy host. A serial carries no timezone, so the value is
  // whatever wall clock we compute here and nothing re-interprets it.
  const EXCEL_EPOCH_OFFSET = 25569; // days from 1899-12-30 to 1970-01-01
  const MS_PER_DAY = 86400000;
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const EXCEL_DATETIME_FMT = "yyyy-mm-dd hh:mm:ss";
  const EXCEL_DATE_FMT = "yyyy-mm-dd";

  /** UTC instant -> Excel serial for the same moment in IST wall-clock time. */
  function istSerial(v: unknown): number | null {
    if (!v) return null;
    const ms = new Date(String(v)).getTime();
    if (Number.isNaN(ms)) return null;
    return (ms + IST_OFFSET_MS) / MS_PER_DAY + EXCEL_EPOCH_OFFSET;
  }
  /** Same, truncated to midnight of the IST calendar day. */
  function istDateSerial(v: unknown): number | null {
    const s = istSerial(v);
    return s === null ? null : Math.floor(s);
  }
  /** A plain 'YYYY-MM-DD' -> Excel serial, no timezone involved. */
  function isoDateSerial(v: unknown): number | null {
    const s = String(v || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    return Math.floor(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / MS_PER_DAY) + EXCEL_EPOCH_OFFSET;
  }
  const isoDatePart = (v: unknown): string => (v ? String(v).slice(0, 10) : "");
  const isoTimePart = (v: unknown): string => {
    const s = String(v || "");
    const m = s.match(/[T ](\d{2}:\d{2}:\d{2})/);
    return m ? m[1] : "";
  };

  // ── "Price" — the full All-Listings export (the seller's workbook calls this
  // sheet Price; it is the same 48-column dump, not a trimmed price list).
  const PRICE_HEADERS = [
    "item-name", "item-description", "listing-id", "seller-sku", "price", "quantity", "open-date",
    "image-url", "item-is-marketplace", "product-id-type", "zshop-shipping-fee", "item-note",
    "item-condition", "zshop-category1", "zshop-browse-path", "zshop-storefront-feature",
    "asin1", "asin2", "asin3", "will-ship-internationally", "expedited-shipping", "zshop-boldface",
    "product-id", "bid-for-featured-placement", "add-delete", "pending-quantity", "fulfillment-channel",
    "Business Price", "Quantity Price Type", "Quantity Lower Bound 1", "Quantity Price 1",
    "Quantity Lower Bound 2", "Quantity Price 2", "Quantity Lower Bound 3", "Quantity Price 3",
    "Quantity Lower Bound 4", "Quantity Price 4", "Quantity Lower Bound 5", "Quantity Price 5",
    "optional-payment-type-exclusion", "Progressive Price Type", "Progressive Lower Bound 1",
    "Progressive Price 1", "Progressive Lower Bound 2", "Progressive Price 2",
    "Progressive Lower Bound 3", "Progressive Price 3", "maximum-retail-price",
  ];
  XLSX.utils.book_append_sheet(wb, buildRawSheet(priceListingRows, PRICE_HEADERS), "Price");

  // ── "AM orders" — Seller Central order export, plus the two Excel-derived
  // columns the seller's sheet carries next to the UTC purchase date.
  const AM_ORDER_HEADERS = [
    "amazon-order-id", "merchant-order-id", "purchase-date", "IST with Time", "Date ",
    "last-updated-date", "order-status", "fulfillment-channel", "sales-channel", "order-channel",
    "url", "ship-service-level", "product-name", "sku", "asin", "item-status", "quantity", "currency",
    "item-price", "item-tax", "shipping-price", "shipping-tax", "gift-wrap-price", "gift-wrap-tax",
    "item-promotion-discount", "ship-promotion-discount", "ship-city", "ship-state",
    "ship-postal-code", "ship-country", "promotion-ids", "is-business-order", "purchase-order-number",
    "price-designation", "fulfilled-by", "is-iba", "order-item-id", "is-prime ",
  ];
  // Both fall back to the parsed DB column, so these stay populated even if the
  // export's own date header changes.
  XLSX.utils.book_append_sheet(wb, buildRawSheet(orderRows, AM_ORDER_HEADERS, {
    "IST with Time": (r, get) => istSerial(get("purchase-date") ?? r.purchase_date),
    "Date ": (r, get) => istDateSerial(get("purchase-date") ?? r.purchase_date),
  }, {
    "IST with Time": EXCEL_DATETIME_FMT,
    "Date ": EXCEL_DATE_FMT,
  }), "AM orders");

  // ── "AM returns" — Seller Central return-requests export, verbatim.
  const AM_RETURN_HEADERS = [
    "Order ID", "Order date", "Return request date", "Return request status", "Amazon RMA ID",
    "Seller RMA ID", "Label type", "Label cost", "Currency code", "Return carrier", "Tracking ID",
    "Label to be paid by", "A-to-z claim", "Is prime", "ASIN", " Merchant SKU", "Item Name",
    "Return quantity", "Return reason", "In policy", "Return type", "Resolution", "Invoice number",
    "Return delivery date", "Order Amount", "Order quantity", "SafeT Action reason", "SafeT claim ID",
    "SafeT claim state", "SafeT claim creation time", "SafeT claim reimbursement amount",
    "Refunded Amount", "Category", "Order Item ID",
  ];
  XLSX.utils.book_append_sheet(wb, buildRawSheet(amReturnRows, AM_RETURN_HEADERS), "AM returns");

  // ── "FBA returns" — FBA customer returns. Amazon ships one ISO timestamp;
  // the seller's sheet splits it into a date and a time column.
  const FBA_RETURN_HEADERS = [
    "return-date", "return-time", "order-id", "sku", "asin", "fnsku", "product-name", "quantity",
    "fulfillment-center-id", "detailed-disposition", "reason", "license-plate-number",
    "customer-comments",
  ];
  XLSX.utils.book_append_sheet(wb, buildRawSheet(fbaReturnRows, FBA_RETURN_HEADERS, {
    "return-date": (r, get) => isoDatePart(get("return-date") ?? r.return_date),
    "return-time": (r, get) => isoTimePart(get("return-date") ?? r.return_date),
  }), "FBA returns");

  // ── "SF returns" — SellerFlex (self-fulfilled) returns, verbatim.
  const SF_RETURN_HEADERS = [
    "Return Type", "Customer Order ID", "Shipment ID", "SKU", "mSKU", "ASIN", "External ID1",
    "External ID2", "External ID3", "Units", "Forward Leg Tracking ID", "Reverse Leg Tracking ID",
    "RMA ID", "Return Status", "Carrier", "Pick -up date", "Last Updated On", "Returned with OTP",
    "Days In-transit", "Days Since Return Complete", "Return Reason",
  ];
  XLSX.utils.book_append_sheet(wb, buildRawSheet(sfReturnRows, SF_RETURN_HEADERS), "SF returns");

  // ── "Adspend" — the Sponsored Products advertised-product export, PLUS one
  // row per (Sponsored Brands/Display campaign x mapped SKU) carrying that
  // SKU's weighted share of the campaign's spend. Amazon gives no SKU on those
  // campaigns, so the seller appends exactly such rows by hand; generating them
  // here is what lets this sheet reconcile with the Analysis report.
  const ADSPEND_HEADERS = [
    "Start Date", "End Date", "Portfolio name", "Currency", "Campaign Name", "Ad Group Name",
    "Advertised SKU", "Campaign Name*Advertised SKU", "Advertised ASIN", "Impressions", "Clicks",
    "Click-Thru Rate (CTR)", "Cost Per Click (CPC)", "Spend", "7 Day Total Sales (₹)",
    "Total Advertising Cost of Sales (ACOS) ", "Total Return on Advertising Spend (ROAS)",
    "7 Day Total Orders (#)", "7 Day Total Units (#)", "7 Day Conversion Rate",
    "7 Day Advertised SKU Units (#)", "7 Day Other SKU Units (#)", "7 Day Advertised SKU Sales (₹)",
    "7 Day Other SKU Sales (₹)",
  ];
  interface AdSheetRow {
    raw: Record<string, unknown>;
    date: string;
    campaign: string;
    sku: string;
    spend: number;
    advUnits: number;
    /** True for a synthesized SB/SD share row: no ad group or ASIN exists. */
    split: boolean;
  }
  const adSheetRows: AdSheetRow[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spRows.forEach((r: any) => adSheetRows.push({
    raw: r.raw || {}, date: r.report_date, campaign: r.campaign_name || "", sku: r.advertised_sku || "",
    spend: r.spend || 0, advUnits: r.advertised_sku_units_7d || r.advertised_sku_units || 0, split: false,
  }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pushCampaignAdSheetRows = (r: any) => {
    const shares = campaignShares(r.campaign_name);
    // Advertised SKU Units stay 0 on these rows for the same reason as in
    // aggregateWindow: the units are campaign-level and cannot be apportioned.
    if (!shares) {
      adSheetRows.push({ raw: r.raw || {}, date: r.report_date, campaign: r.campaign_name || "", sku: "", spend: r.spend || 0, advUnits: 0, split: true });
      return;
    }
    shares.forEach(({ sku, share }) => adSheetRows.push({
      raw: r.raw || {}, date: r.report_date, campaign: r.campaign_name || "", sku,
      spend: (r.spend || 0) * share, advUnits: 0, split: true,
    }));
  };
  // Same rule as aggregateWindow: a campaign-day already split onto SKUs in the SP table is not
  // synthesized again, so this sheet keeps reconciling with the Analysis report.
  const adSheetSplitDays = spCampaignDays(spRows);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sbRows.forEach((r: any) => { if (!isSplitCoveredCampaignRow(r, adSheetSplitDays)) pushCampaignAdSheetRows(r); });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sdRows.forEach((r: any) => { if (!isSplitCoveredCampaignRow(r, adSheetSplitDays)) pushCampaignAdSheetRows(r); });
  adSheetRows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  XLSX.utils.book_append_sheet(wb, buildRawSheet(adSheetRows, ADSPEND_HEADERS, {
    // Both date columns carry the row's own day: these are daily exports, so a
    // row's reporting period starts and ends on the same date.
    "Start Date": (r) => isoDateSerial(r.date),
    "End Date": (r) => isoDateSerial(r.date),
    "Campaign Name": (r) => r.campaign,
    "Advertised SKU": (r) => r.sku,
    "Campaign Name*Advertised SKU": (r) => `${r.campaign}*${r.sku}`,
    "Spend": (r) => r.spend,
    "7 Day Advertised SKU Units (#)": (r) => r.advUnits,
    // A split SB/SD row has no ad group or advertised ASIN to report.
    "Ad Group Name": (r, get) => (r.split ? "" : get("Ad Group Name") ?? ""),
    "Advertised ASIN": (r, get) => (r.split ? "" : get("Advertised ASIN") ?? ""),
  }, {
    "Start Date": EXCEL_DATE_FMT,
    "End Date": EXCEL_DATE_FMT,
  }), "Adspend");

  // ── "Inventory ledger" — the ledger export plus the Area column the seller
  // derives from Location with an IFS formula.
  const LEDGER_HEADERS = [
    "Date", "FNSKU", "ASIN", "MSKU", "Title", "Disposition", "Starting Warehouse Balance",
    "In Transit Between Warehouses", "Receipts", "Customer Shipments", "Customer Returns",
    "Vendor Returns", "Warehouse Transfer In/Out", "Found", "Lost", "Damaged", "Disposed",
    "Other Events", "Ending Warehouse Balance", "Unknown Events", "Location", "Area",
  ];
  XLSX.utils.book_append_sheet(wb, buildRawSheet(ledgerRawEffective, LEDGER_HEADERS, {
    Area: (r, get) => fcToAreaManual(String(get("Location") ?? r.location ?? "")),
  }), "Inventory ledger");

  // ── "FBA inventory" — the FBA inventory snapshot, verbatim.
  const FBA_INVENTORY_HEADERS = [
    "sku", "fnsku", "asin", "product-name", "condition", "your-price", "mfn-listing-exists",
    "mfn-fulfillable-quantity", "afn-listing-exists", "afn-warehouse-quantity",
    "afn-fulfillable-quantity", "afn-unsellable-quantity", "afn-reserved-quantity",
    "afn-total-quantity", "per-unit-volume", "afn-inbound-working-quantity",
    "afn-inbound-shipped-quantity", "afn-inbound-receiving-quantity", "afn-researching-quantity",
    "afn-reserved-future-supply", "afn-future-supply-buyable", "store",
  ];
  // Amazon's newer "FBA Inventory" (planning) export names these columns differently (available,
  // Total Reserved Quantity, …); the uploader normalises both formats into the typed columns, so fall
  // back to those when the raw file doesn't carry the Manage-Inventory header.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const typed = (col: string) => (r: any, get: (h: string) => unknown) => get(col.replace(/_/g, "-")) ?? r[col];
  XLSX.utils.book_append_sheet(wb, buildRawSheet(fbaInventoryRows, FBA_INVENTORY_HEADERS, {
    "afn-fulfillable-quantity": typed("afn_fulfillable_quantity"),
    "afn-unsellable-quantity": typed("afn_unsellable_quantity"),
    "afn-reserved-quantity": typed("afn_reserved_quantity"),
    "afn-total-quantity": typed("afn_total_quantity"),
    "afn-inbound-working-quantity": typed("afn_inbound_working_quantity"),
    "afn-inbound-shipped-quantity": typed("afn_inbound_shipped_quantity"),
    "afn-inbound-receiving-quantity": typed("afn_inbound_receiving_quantity"),
    "mfn-fulfillable-quantity": typed("mfn_fulfillable_quantity"),
  }), "FBA inventory");

  // ═══════════════════════════════════════════════════════════════════════
  // ── State-level demand vs. supply analysis (feeds Key Insights below) ──
  // Rolls every SKU's per-state FBA stock up into one row per STATE, then
  // cross-references it against real customer demand in that state
  // (ship_state on the 30-day Orders export) so each state gets an actual
  // verdict — stockout risk / overstock / healthy — not just a number.
  // ═══════════════════════════════════════════════════════════════════════
  // ship_state arrives as whatever the buyer's address form produced —
  // abbreviations (TN, WB, DL, UP, MP, BR, AR, TG), missing spaces
  // (TAMILNADU, WESTBENGAL) and outright misspellings (HARAYANA, TELENGANA,
  // CHATTISGARH) all appear alongside the canonical full name. Left
  // unnormalised, each variant got its own StateAgg row — splitting one
  // state's real demand into slivers that then read as separate stockouts
  // instead of being netted against that state's actual FBA stock.
  // Alias table and rules live in historicalStateRules.ts (tested). Non-state FC codes
  // (VSNC) are kept out of the state rows and their stock is reported on its own line.
  interface StateAgg { stockUnits: number; stockValue: number; skuCount: number; orderUnits: number; orderCount: number; }
  const stateAgg = new Map<string, StateAgg>();
  const ensureState = (st: string): StateAgg => {
    let a = stateAgg.get(st);
    if (!a) { a = { stockUnits: 0, stockValue: 0, skuCount: 0, orderUnits: 0, orderCount: 0 }; stateAgg.set(st, a); }
    return a;
  };
  let nonStateStockUnits = 0;
  let nonStateStockValue = 0;
  // Per-SKU, not per campaign x SKU — otherwise a SKU advertised by two
  // campaigns would have its stock counted twice into its states.
  skuRows.forEach((row) => {
    if (row.sku === UNMAPPED) return;
    row.meta.stateBalances.forEach((units, st) => {
      if (units <= 0) return;
      if (isNonStateLocation(st)) {
        nonStateStockUnits += units;
        nonStateStockValue += units * row.meta.price;
        return;
      }
      const a = ensureState(st);
      a.stockUnits += units;
      a.stockValue += units * row.meta.price;
      a.skuCount += 1;
    });
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => {
    const raw = String(r.ship_state || "").trim();
    if (!raw) return;
    const st = normalizeShipState(raw);
    const a = ensureState(st);
    a.orderUnits += r.quantity || 0;
    a.orderCount += 1;
  });

  const totalStockValue = [...stateAgg.values()].reduce((sum, a) => sum + a.stockValue, 0);
  const stateRows = [...stateAgg.entries()].sort((a, b) => b[1].stockValue - a[1].stockValue);

  const stateVerdict = (a: StateAgg): string => {
    if (a.stockUnits <= 0 && a.orderUnits > 0) return "🔴 Stockout risk — demand exists, zero FBA stock here";
    if (a.stockUnits > 0 && a.orderUnits <= 0) return "🟡 Overstocked — stock sitting with no recent orders";
    if (a.orderUnits <= 0 && a.stockUnits <= 0) return "⚪ No activity";
    const ratio = a.stockUnits / a.orderUnits;
    if (ratio < 0.5) return "🔴 Understocked — demand outpacing stock, risk of lost sales";
    if (ratio > 8) return "🟡 Slow-moving — stock far exceeds recent demand";
    return "🟢 Healthy — stock roughly matches demand";
  };

  const stateTableRows: (string | number)[][] = stateRows.map(([st, a]) => {
    const pctOfTotal = totalStockValue > 0 ? (a.stockValue / totalStockValue) * 100 : 0;
    return [st, a.stockUnits, Math.round(a.stockValue), `${pctOfTotal.toFixed(1)}%`, a.orderUnits, a.orderCount, a.skuCount, stateVerdict(a)];
  });

  const top3Value = stateRows.slice(0, 3).reduce((sum, [, a]) => sum + a.stockValue, 0);
  const top3Pct = totalStockValue > 0 ? (top3Value / totalStockValue) * 100 : 0;
  const stockoutStates = stateRows.filter(([, a]) => a.stockUnits <= 0 && a.orderUnits > 0).map(([st]) => st);
  const understockedStates = stateRows.filter(([, a]) => a.orderUnits > 0 && a.stockUnits > 0 && a.stockUnits / a.orderUnits < 0.5).map(([st]) => st);
  const overstockedStates = stateRows.filter(([, a]) => a.stockUnits > 0 && (a.orderUnits <= 0 || a.stockUnits / a.orderUnits > 8)).map(([st]) => st);

  // Grand totals for the 30-day window (for the Key Insights summary block).
  // Same split of grains as the Analysis report's total row: spend/ad-units over
  // the campaign x SKU rows, orders/returns over the deduplicated per-SKU view.
  // Overall ACOS / TACOS = the Analysis report's GRAND TOTAL ratios (aggregated sums, never averages).
  const acosLine = (r: RankRow) => `ACOS: ${ratioText(computeAcos(r.wA, r.meta.price), 2)}`;
  const unmappedSpend30 = skuRollA.get(UNMAPPED)?.spendTax || 0;

  // ── Key Insights & Recommendations sheet ──
  const insightsAoa: (string | number)[][] = [
    ["🔍 KEY INSIGHTS & RECOMMENDATIONS (Last 30 days)", "", "", "", "", "", "", ""],
    ["Window", `${dotDate(win30.start)} to ${dotDate(win30.end)}`, "", "", "", "", "", ""],
    ["", "", "", "", "", "", "", ""],
    ["📊 PERFORMANCE SUMMARY", "", "", "", "", "", "", ""],
    ["Campaign x SKU Rows Analyzed", rows.filter((r) => r.sku !== UNMAPPED).length, "", "", "", "", "", ""],
    ["Distinct SKUs Analyzed", skuRows.filter((r) => r.sku !== UNMAPPED).length, "", "", "", "", "", ""],
    ["Total Spend+Tax", grand30.spendTax, "", "", "", "", "", ""],
    ["Total Spend (ex-GST)", grand30.spend, "", "", "", "", "", ""],
    ["Total Ad Sales", grand30.adRevenue, "", "", "", "", "", ""],
    ["Total Sales (orders, gross)", grand30.totalRevenue, "", "", "", "", "", ""],
    ["Net Sales (gross − returned units × price)", grand30.netRevenue, "", "", "", "", "", ""],
    ["Total Orders (units)", grand30.orderUnits, "", "", "", "", "", ""],
    ["Total Returns", grand30.returns, "", "", "", "", "", ""],
    ["Overall ACOS (Σ Spend ÷ Σ Ad Sales)", ratioText(grand30.acos, 2), "", "", "", "", "", ""],
    ["Overall TACOS (Σ Spend ÷ Σ Total Sales)", ratioText(grand30.tacos, 2), "", "", "", "", "", ""],
    ["", "", "", "", "", "", "", ""],
    ["🎯 BEST PERFORMING CAMPAIGNS", "", "", "", "", "", "", ""],
    // Ranking rules (historicalRankingRules.ts): best = lowest ACOS on ACTUAL ad revenue; optimize =
    // highest ACOS on the row's Ad Sales (actual + ad orders × price); uncomputable rows are never ranked.
    ...bestPerforming(rows.filter((r) => r.sku !== UNMAPPED).map((r) => ({ row: r, spend: r.wA.spend, adRevenue: r.wA.adRevenue, price: r.meta.price })), 5)
      .map(({ row: r }) => [displayName(r.meta), acosLine(r), "", "", "", "", "", ""]),
    ["", "", "", "", "", "", "", ""],
    ["⚠️ CAMPAIGNS TO OPTIMIZE", "", "", "", "", "", "", ""],
    ...worstPerforming(rows.filter((r) => r.sku !== UNMAPPED).map((r) => ({ row: r, spend: r.wA.spend, adRevenue: r.wA.adSales, price: r.meta.price })), 5)
      .map(({ row: r }) => [displayName(r.meta), acosLine(r), "", "", "", "", "", ""]),
    ["", "", "", "", "", "", "", ""],
    ["📍 STATE-WISE INVENTORY vs. DEMAND ANALYSIS", "", "", "", "", "", "", ""],
    ["State", "Stock (units)", "Stock Value (₹)", "% of Total Value", "Orders (units)", "Order Count", "SKUs in Stock", "Verdict"],
    ...stateTableRows,
    ["", "", "", "", "", "", "", ""],
    ["🧭 State Analysis Summary", "", "", "", "", "", "", ""],
    ["Concentration risk", top3Pct >= 60
      ? `⚠️ Top 3 states (${stateRows.slice(0, 3).map(([st]) => st).join(", ")}) hold ${top3Pct.toFixed(1)}% of FBA value — a single regional disruption hits most of your stock.`
      : `✅ Value is reasonably spread — top 3 states hold ${top3Pct.toFixed(1)}% of FBA value.`, "", "", "", "", "", ""],
    ["Stockout risk states", stockoutStates.length ? `🔴 ${stockoutStates.join(", ")} — orders exist but zero FBA stock. Highest-priority replenishment.` : "✅ None — every state with orders has some stock.", "", "", "", "", "", ""],
    ["Understocked states", understockedStates.length ? `🔴 ${understockedStates.join(", ")} — demand is outpacing stock on hand. Replenish soon.` : "✅ None — stock keeps pace with demand everywhere.", "", "", "", "", "", ""],
    ["Overstocked states", overstockedStates.length ? `🟡 ${overstockedStates.join(", ")} — stock far exceeds recent demand. Consider inter-warehouse transfer or a regional promo.` : "✅ None — no state is meaningfully overstocked.", "", "", "", "", "", ""],
    ["Unassigned FC stock (VSNC)", nonStateStockUnits > 0 ? `${nonStateStockUnits} units (₹${Math.round(nonStateStockValue).toLocaleString("en-IN")}) sit at fulfilment centre VSNC, which has no state. Not counted in any state verdict.` : "✅ None — no stock at non-state fulfilment centres.", "", "", "", "", "", ""],
    ["", "", "", "", "", "", "", ""],
    ["🚀 RECOMMENDATIONS", "", "", "", "", "", "", ""],
    ["1. BOOST", "Campaigns with ACOS < 25% - These are your profit drivers. Increase budget.", "", "", "", "", "", ""],
    ["2. OPTIMIZE", "Campaigns with 25% < ACOS < 40% - Test bid adjustments and keywords.", "", "", "", "", "", ""],
    ["3. PAUSE", "Campaigns with ACOS > 50% or 0 orders - Unless they have strategic value.", "", "", "", "", "", ""],
    ["4. REPLENISH FIRST", stockoutStates.concat(understockedStates).length
      ? `Prioritize FBA inbound shipments to: ${[...new Set(stockoutStates.concat(understockedStates))].join(", ")}`
      : "No urgent replenishment gaps detected.", "", "", "", "", "", ""],
    ["5. MISSING DATA", missingDataNote, "", "", "", "", "", ""],
    ["", "", "", "", "", "", "", ""],
    ["💡 ACTION ITEMS", "", "", "", "", "", "", ""],
    ["Priority 1", `Review unmapped SB/SD campaigns on Upload page - ₹${unmappedSpend30.toFixed(2)} unattributed (last 30 days)`, "", "", "", "", "", ""],
    ["Priority 2", stockoutStates.length ? `Ship inventory to stockout states: ${stockoutStates.join(", ")}` : "Increase FBA availability in high-demand states", "", "", "", "", "", ""],
    ["Priority 3", "Pause low-ACOS campaigns or test new keywords", "", "", "", "", "", ""],
    ["Priority 4", missingDataNote === NO_MISSING_DATA ? "No missing or stale source data detected." : "Sync/upload the missing or stale sources listed under MISSING DATA above.", "", "", "", "", "", ""],
  ];

  const wsInsights = XLSX.utils.aoa_to_sheet(insightsAoa);
  for (let c = 0; c < 8; c++) {
    const addr = XLSX.utils.encode_cell({ r: 0, c });
    if (!wsInsights[addr]) wsInsights[addr] = { t: "s", v: "" };
    wsInsights[addr].s = {
      font: { bold: true, color: { rgb: "FFFFFF" }, sz: 13 },
      fill: { fgColor: { rgb: "1E40AF" } },
      alignment: { horizontal: "left", vertical: "center" },
    };
  }
  const stateHeaderRowIdx = insightsAoa.findIndex((r) => r[0] === "State" && r[1] === "Stock (units)");
  if (stateHeaderRowIdx >= 0) {
    for (let c = 0; c < 8; c++) {
      const addr = XLSX.utils.encode_cell({ r: stateHeaderRowIdx, c });
      if (!wsInsights[addr]) wsInsights[addr] = { t: "s", v: "" };
      wsInsights[addr].s = {
        font: { bold: true, color: { rgb: "FFFFFF" }, sz: 10 },
        fill: { fgColor: { rgb: "065F46" } },
        alignment: { horizontal: "center", vertical: "center" },
      };
    }
    for (let i = 0; i < stateTableRows.length; i++) {
      const r = stateHeaderRowIdx + 1 + i;
      const verdict = String(stateTableRows[i][7] || "");
      const fill = verdict.startsWith("🔴") ? "FEE2E2" : verdict.startsWith("🟡") ? "FEF9C3" : verdict.startsWith("🟢") ? "DCFCE7" : "F3F4F6";
      for (let c = 0; c < 8; c++) {
        const addr = XLSX.utils.encode_cell({ r, c });
        if (wsInsights[addr]) wsInsights[addr].s = { fill: { fgColor: { rgb: fill } }, alignment: { horizontal: c === 0 || c === 7 ? "left" : "center", vertical: "center" } };
      }
    }
  }
  wsInsights["!cols"] = [{ wch: 30 }, { wch: 50 }, { wch: 16 }, { wch: 16 }, { wch: 14 }, { wch: 12 }, { wch: 13 }, { wch: 55 }];
  XLSX.utils.book_append_sheet(wb, wsInsights, "Key Insights");

  // ── Notes sheet ──
  // SKUs whose ACOS or TACOS needed a price that is not on file (blank cells on the ACOS & TACOS sheet).
  const missingPriceSkus = [...new Set(missingPriceRows(atSheet.auditRows).map((r) => r.sku))];
  const priceBasisCount: Record<PriceBasis, number> = { sale: 0, listing: 0, none: 0 };
  new Set(rows.map((r) => r.sku)).forEach((sku) => { if (sku !== UNMAPPED) priceBasisCount[priceBasisBySku.get(sku) ?? "none"]++; });
  const wsNote = XLSX.utils.aoa_to_sheet([
    ["Historical Analysis Report — Ad Performance"],
    [`Account: ${accountName || "-"}`],
    [`Last 30 days: ${dotDate(win30.start)} to ${dotDate(win30.end)}`],
    [`Last 7 days: ${dotDate(win7.start)} to ${dotDate(win7.end)}`],
    [`Data pulled at: ${dataPulledAt} (compare this against the Weekly Sales Report's own "Data pulled at" — the two files disagree on a SKU whenever they were generated far enough apart to see different uploads, not because either one is wrong).`],
    [""],
    ...ordersCoverageWarnings.map((w) => [w]),
    ...adAlignWarnings.map((w) => [w]),
    ...(staleDataNote ? [[staleDataNote]] : []),
    ...returnCoverageWarnings.map((w) => [w]),
    ...(missingPriceSkus.length ? [[`⚠ MISSING SELLING PRICE: ${missingPriceSkus.length} SKU(s) need a price for ACOS or TACOS (spend with no ad revenue / no order revenue) but have no valid Selling Price (no priced sale in the window and no listing price uploaded): ${missingPriceSkus.join(", ")}. Their ACOS / TACOS cells are left blank — no price is invented — and they are listed on the 'Calculation audit' sheet. Upload the Price (All Listings) report and regenerate.`]] : []),
    ["Every figure here comes from the manually uploaded reports (Upload Reports page). The live SellerMate API is NOT called at all — not for spend, orders, returns, price, channel or FBA stock. That is what lets both trailing windows be recomputed from a fixed historical upload instead of only 'as of today', and it means a missing upload shows up as missing data (flagged below) rather than being filled in with today's snapshot."],
    ["Analysis report / ACOS & TACOS sheets: both windows always end on the same date and are recomputed from the SAME 30-day fetch — the 7-day block is simply the last 7 days of that data, not a separate query. The selected range is used exactly as chosen; it is never moved to fit the data (see the READ THIS FIRST lines above when a source stops early)."],
    ["GRAIN — the Analysis report has ONE ROW PER CAMPAIGN x SKU. Only Spend+Tax, Spend (ex-GST), Advertised SKU Units, Ad Sales and ACOS are per-campaign. Total Units, Orders, Returns, Total Sales and TACOS belong to the SKU (Amazon reports them per SKU, never per campaign), so a SKU advertised by two campaigns — most commonly one campaign per fulfillment channel, e.g. an FBA campaign and an MFN campaign for the same SKU — shows the SAME Orders/Returns on BOTH of its rows. Summing this sheet's Orders column therefore double-counts every such SKU (looks like ~2x for a dual-channel SKU with exactly one campaign per channel). For a genuine per-SKU total, either read the GRAND TOTAL row (which deliberately sums Orders/Returns/Total Units over distinct SKUs, not over rows, and so will not equal a plain SUM() of the column above it) or the 'ACOS & TACOS' sheet, which is already one row per SKU."],
    ["A SKU that had orders or returns this window but was never advertised and carries no FBA stock still gets a row here (Row Labels blank campaign, falls back to its product name) — Orders/Returns are real, Spend+Tax and Advertised SKU Units are correctly 0. Previously such SKUs were left out of this sheet entirely (it only covered advertised/FBA-tracked SKUs), which is why a plain SKU export could show far fewer rows here than on the order-driven Weekly Sales Report."],
    ["Sponsored Brands / Display spend is only ever known per campaign (Amazon's own export has no SKU column). Each such campaign's spend is split across the SKUs assigned to it on the Upload Reports page, in proportion to the WEIGHT given to each. Weights are relative, so {2,1,1} and {50,25,25} split identically. Campaigns with no mapping at all are grouped under the '⚠ Unmapped SB/SD campaigns' row rather than being dropped, so their spend still appears in the totals."],
    ["Spend (ex-GST) = raw Ad Spend without GST (stored raw). Spend+Tax = Spend with Tax = ad spend x 1.18 (GST-inclusive, 10 Dec 2026), the figure every ACOS, TACOS, CPC and ROAS uses (a flat 18% GST for every product) — computed from each row's raw 'spend' field, summed per campaign x SKU, then multiplied once. Used by every ACOS, TACOS, CPC and ROAS. Not a formula in the Analysis report / ACOS & TACOS sheets (matches the original workbook), but is a live formula (Spend x rate) in the 'Orders, returns, adspend' sheet."],
    ["Orders source (9 Dec 2026): the ERP Amazon orders table (amazon_orders) ONLY — nothing is filled from the daily order upload (barm_daily_am_orders). When the selected range runs past the ERP data, a READ THIS FIRST line at the top says so; the range itself is never changed."],
    ["Orders = the SUM OF ORDER QUANTITY for the SKU (units ordered), NOT the number of order records — matching the seller's own pivot. CANCELLED orders are excluded: they were never sold, so counting them would inflate Orders and depress ACOS/TACOS."],
    [
      refreshedOrderStatuses.length
        ? `Order status refresh: the synced orders table keeps each order line's status from the day it was loaded. ${refreshedOrderStatuses.length} line(s) took a newer status from the later Amazon orders export on the Orders upload card (only where Amazon's own last-updated-date is newer; no line is added or removed, and the 'AM orders' sheet still shows the synced rows as loaded). ${cancelRefreshes.length ? `${cancelRefreshes.length} of them change Orders: ${cancelRefreshes.map((r) => `${r.sku} ${r.amazon_order_id} ${r.from} → ${r.to}`).join("; ")}. The rest only move between not-cancelled statuses (e.g. Pending → Shipped) and change no figure.` : "None of them changes Orders — they only move between not-cancelled statuses (e.g. Pending → Shipped)."}`
        : orderCardAvailable
          ? "Order status refresh: no order line had a newer status on the Orders upload card than in the synced orders table."
          : "⚠ Order status refresh skipped: the Orders upload card could not be read, so Orders use the synced statuses as loaded (a line cancelled after its batch was synced still counts). Regenerate to retry.",
    ],
    [
      statusHistoryAvailable
        ? "Order status history: statuses from earlier Orders card uploads (barm_amazon_order_status_history) are included, so a status survives a later upload of a different date range."
        : "Order status history not read (table not set up yet): only the Orders card rows currently stored are used to refresh statuses.",
    ],
    [
      unresolvedOrderLines.length
        ? `⚠ ${UNRESOLVED_SOURCE_DATA}: ${unresolvedOrderLines.length} order line(s), ${unresolvedOrderLines.reduce((t, l) => t + l.quantity, 0)} unit(s), placed on or before ${dotDate(addDaysIso(endDate, -7))} are still Pending in the newest stored Amazon data. They are counted in Orders as they stand — no cancellation is assumed — but their status is unconfirmed until a newer Amazon All Orders export is uploaded. Every line is on the 'Order status checks' sheet; the first 60: ${unresolvedOrderLines.slice(0, 60).map((l) => `${l.sku} ${l.amazon_order_id} ×${l.quantity} (${l.order_status}, placed ${dotDate(l.purchase_day)})`).join("; ")}${unresolvedOrderLines.length > 60 ? `; … and ${unresolvedOrderLines.length - 60} more` : ""}.`
        : `${UNRESOLVED_SOURCE_DATA}: none — no counted order line placed on or before ${dotDate(addDaysIso(endDate, -7))} is still Pending in the stored data.`,
    ],
    ["Total Units (#) = the SKU's ad-attributed units across ALL its campaigns, so it is the same on every campaign row for that SKU, while Advertised SKU Units (#) is just that one campaign's share. For a SKU advertised by a single campaign the two columns are equal."],
    ["Advertised SKU Units is 0 on Sponsored Brands / Display rows. Amazon attributes those units to the campaign, never to a SKU, so apportioning them by the spend weights would invent fractional units (a third of a sale) and then divide spend by them in CPC. Only Sponsored Products units — which are genuinely per-SKU in the export — are counted."],
    ["ACOS / TACOS RULES (user spec 9 Dec 2026 — the same shared rule set as every other B-ARM report). Every ACOS, TACOS, CPC and ROAS uses Spend with Tax (raw ad spend × 1.18, GST-inclusive business metric, 10 Dec 2026); the raw ex-GST spend stays in the 'Spend (ex-GST)' / 'Ad Spend without GST' column. Every ACOS / TACOS cell is a plain number formatted as a percentage."],
    ["ACOS = Spend ÷ Ad Sales. Ad Sales = the actual ad revenue Amazon reports; when a row has none, Ad Sales = Ad Orders (Advertised SKU Units) × Selling Price (the row's Price column). Ad orders 0 but Spend > 0: ACOS = Spend ÷ Selling Price (one sale) — that price is used for the ratio only and is NOT added to any Ad Sales figure or total. No spend: 0%."],
    ["TACOS = Spend ÷ Total Sales. Total Sales = the actual order revenue; when a SKU has none, Order Quantity × Selling Price; orders 0 but Spend > 0: Spend ÷ Selling Price (ratio only, never added to Total Sales or totals). No spend: 0%. A ratio that needs a price when the SKU has no valid price is left BLANK (no price is invented) and the SKU is listed on the 'Calculation audit' sheet as a data issue — see the missing-price line below. How each ratio was obtained (actual revenue, derived from orders × price, or the price fallback) is shown per SKU on the 'Calculation audit' sheet."],
    ["TACOS is per SKU: the SKU's Spend with Tax (all its campaigns, raw × 1.18) ÷ the SKU's Total Sales in the window. On the Analysis report the TACOS value therefore repeats on every campaign row of a SKU — the 'ACOS & TACOS' sheet shows the SKU-level Spend and Total Sales it is computed from."],
    ["GRAND TOTAL / platform total / Key Insights ratios: Overall ACOS = Σ Spend ÷ Σ Ad Sales; Overall TACOS = Σ Spend ÷ Σ Total Sales — from summed figures, never an average of row percentages. Σ Ad Sales = actual ad revenue + derived (ad orders × price) only, never a price fallback. Unmapped SB/SD spend is included in Σ Spend (it is real spend) while its sales are not attributed (see below), so it is visible on the totals rather than hidden."],
    ["Ad Sales source: Sponsored Products = Amazon's '7 Day Total Sales' (sales_7d) per campaign x advertised SKU x day, from the SP Advertised Product upload. Sponsored Brands = the campaign's 'Sales'; Sponsored Display = the campaign's '14 Day Total Sales' (the only sales column Amazon's SD export has). SB/SD carry no SKU, so each campaign-day's Sales is split to SKUs with EXACTLY the same Campaign → SKU share used for that campaign-day's spend (the seller's own mapping on the Upload page — not a new allocation); the per-SKU slices add back up to the campaign's reported sales. An UNMAPPED campaign's spend stays in the Unmapped row and NO sales are attributed to any SKU for it" + (winAMap.unmappedAdSales > 0 ? ` (₹${winAMap.unmappedAdSales.toFixed(2)} of SB/SD sales in the 30-day window belong to unmapped campaigns and are therefore not in any SKU's Ad Sales).` : " (no unmapped SB/SD sales in the 30-day window).")],
    [`Total Sales source (GROSS — returns are NOT deducted): Σ item-price of the SKU's counted order lines in the window — the SAME lines as Orders (cancelled lines and non-standard order IDs excluded, statuses refreshed as described below). Amazon's item-price is the line total for the quantity, tax-inclusive. A counted PENDING line with a blank item-price (Amazon leaves it blank while an order is Pending) is valued at quantity × the SKU's Selling Price (the Price column); a Shipped line with item-price 0 (free replacement) stays ₹0 — same rule as the Weekly report. ${winAMap.pricedFromSkuPrice.lines ? `30 days: ${winAMap.pricedFromSkuPrice.lines} such line(s), ${winAMap.pricedFromSkuPrice.units} unit(s), ₹${r2(winAMap.pricedFromSkuPrice.value).toLocaleString("en-IN")} of Total Sales derived this way (7 days: ${winBMap.pricedFromSkuPrice.lines} line(s), ₹${r2(winBMap.pricedFromSkuPrice.value).toLocaleString("en-IN")}).` : "30 days: every counted order line has an item-price, so nothing was derived."}${winAMap.unpricedNoPrice.lines ? ` ⚠ ${winAMap.unpricedNoPrice.lines} blank-price line(s) (${winAMap.unpricedNoPrice.units} unit(s)) belong to SKU(s) with no Selling Price on file (${[...winAMap.unpricedNoPrice.skus].join(", ")}), so they add ₹0 to Total Sales — a data issue, no price is invented.` : ""} Net Sales = Total Sales (gross) − returned units × price (Price = Total Sales ÷ Orders, else the Selling Price — the same rule as the Weekly report); shown separately on the Analysis report, the 'ACOS & TACOS' sheet and both totals.`],
    ["AD DATA SOURCE (9 Dec 2026, same as the Daily Ad Spend report): per day, the daily combined \"Last 7 days\" upload (barm_daily_am_ads) with the SB/SD campaign cards; a day the daily upload lacks uses the SP/SB/SD Upload-page cards. " +
      `Days from the daily upload: ${adSource.dailyDays.filter((d) => d >= win30.start).length}; days from the cards: ${adSource.cardDays.length}${adSource.cardDays.length ? ` (${adSource.cardDays.map(dotDate).join(", ")})` : ""}. ` +
      (adSource.duplicates ? `${adSource.duplicates} exact duplicate daily-upload line(s) (₹${(Math.round(adSource.duplicateSpend * 100) / 100)} spend) were counted once.` : "No duplicate daily-upload lines in the window.")],
    ...(adMissing30.length ? [[`⚠ AD DATA INCOMPLETE: no Amazon ad rows for ${adMissing30.length} day(s) of the 30-day window (${adMissing30.map(dotDate).join(", ")})${adMissing7.length ? `, ${adMissing7.length} of them in the 7-day window` : ""}. Spend and Ad Sales for those days are missing while Orders and Total Sales are counted, so ACOS/TACOS for the affected window are not complete — the GRAND TOTAL rows and the email say so.`]] : []),
    ["Final = Orders - Returns. CPC = Spend with GST ÷ Ad Orders (Advertised SKU Units); Spend with GST when there are no ad orders — the same rule on the Analysis report, the 'ACOS & TACOS' sheet and both total rows."],
    [`'ACOS & TACOS' sheet (renamed from 'TACOS'): keyed PER SKU (not per campaign x SKU) — a 'Last 30 days' block then a 'Last 7 days' block, columns SKU, ASIN, Product Name, Selling Price, Ad Spend without GST, Ad Spend with GST, Ad Orders, Ad Sales, Total Orders, Returns, Final Orders, Total Sales (gross), Net Sales, CPC, ACOS, TACOS. Ad Orders = Advertised SKU Units (as on the Analysis report: Sponsored Products units; SB/SD units are campaign-level and are not apportioned). Ad Sales = actual + derived (ad orders × price) of the SKU's campaign rows. A SKU is listed when it has spend, ad orders, ad sales, orders or returns in the 30-day window. Each block ends with a PLATFORM TOTAL row (Σ of the rows; ratios Σ ÷ Σ). SB/SD spend with no Campaign → SKU mapping is shown as its own '⚠ Unmapped SB/SD campaigns' row${atSheet.unmappedRows.length ? "" : " (none in this window)"}, so each block's Σ Spend and Σ Ad Sales equal the Analysis report GRAND TOTAL. Net Sales = Total Sales (gross) − returned units × Selling Price. ACOS and TACOS cells hold values, not Excel formulas; Final and CPC keep their live formulas.`],
["Returns (all channels, 9 Dec 2026 — the same rule as the Weekly Sales Report): per SKU, AM (merchant-fulfilled) + FBA + SellerFlex returns, every distinct return counted once. Every return type is included (courier RTO / undeliverable too). Each SellerFlex return is counted once, at its latest upload, and not at all when its latest status says the item never came back (cancelled pick-up, abandoned, stopped by Amazon). An order line never counts more returned units than were ordered (ordered quantity from the AM return row or the 30-day orders; a line whose ordered quantity is not in this data is not capped) — which also stops one returned unit reported by two sources counting twice. Raw rows are on the 'AM returns', 'FBA returns' and 'SF returns' sheets."],
    [
      winAMap.cappedReturns.length
        ? `Returns capped at ordered quantity (30 days): ${winAMap.cappedReturns.map((c) => `${c.sku} ${c.orderId} returned ${c.returned}, ordered ${c.ordered}`).join("; ")}.`
        : "Returns capped at ordered quantity (30 days): none — no order line had more returned units than ordered.",
    ],
    ["Sponsored Products spend is a plain sum of every SP-table row's raw Spend, matching the raw export and the Ad Spend Report. That table also carries the seller's own per-SKU split of Brand/Display spend (each campaign-day's first split row is named, the rest have a blank campaign; all have 0 units), and that split is how Brand/Display spend is counted here. An SB/SD campaign-day already split that way is NOT added again from the SB/SD tables; only SB/SD spend with no split lands in the Unmapped row."],
    [
      hasUploadedPrice
        ? "FBA/MFN channel comes from the uploaded Price (All Listings) report."
        : "⚠ NO Price (All Listings) report uploaded — FBA/MFN channel is unknown, and a SKU with no priced sale in the window has no Selling Price, so a ratio that needs the price fallback is left blank (see the missing-price line). Upload the Price report and regenerate. (Nothing is substituted from the live catalog.)",
    ],
    [`Price basis: the median actual unit sale price (item-price / quantity) over the SKU's counted 30-day order lines (not cancelled, standard order id; an even count takes the upper middle value) — ${priceBasisCount.sale} of this report's SKU(s). A SKU with no priced sale uses the uploaded listing price, which is MRP-level — ${priceBasisCount.listing} SKU(s). Neither available: no Selling Price, so a ratio that needs the price is left blank — ${priceBasisCount.none} SKU(s). The same Price is used for both windows. Price is used for: Ad Sales of rows with ad orders but no ad revenue, the Spend ÷ Price fallback, Total Sales of order lines with a blank item-price, and the value of returned units in Net Sales.`],
    [
      hasUploadedLedger
        ? (ledgerIsAfterWindow
            ? `⚠ FBA availability comes from the uploaded Inventory Ledger snapshot dated ${dotDate(ledgerAsOf!)}, which is AFTER this report's window (ends ${dotDate(win30.end)}) — the ledger is a point-in-time stock snapshot, not a per-day history, and no snapshot on or before the window end has been uploaded. So the stock/state figures describe ${dotDate(ledgerAsOf!)}, not the report period. Upload a ledger dated on or before ${dotDate(win30.end)} for a true as-of reading.`
            : `FBA availability comes from the uploaded Inventory Ledger snapshot dated ${dotDate(ledgerAsOf!)} (the latest SELLABLE balance per SKU/location on or before ${dotDate(win30.end)}) — not today. Not time-windowed like the ad/order metrics: it's a single snapshot shared by both the 30-day and 7-day blocks.`)
        : "⚠ NO Inventory Ledger report uploaded — there is no per-state FBA stock in this file, so the FBA status sheet has no state columns and the Available column reads 0. Upload the Inventory Ledger and regenerate. (Nothing is substituted from the live inventory feed: today's balances do not describe this window.)",
    ],
    [
      hasUploadedFbaInv
        ? "Inbound-shipped-quantity comes from the uploaded FBA Inventory report."
        : "Inbound-shipped-quantity shows '—': no FBA Inventory report has been uploaded.",
    ],
    ["FBA status sheet: stock pivot for FBA SKUs only (a snapshot, not time-windowed), one column per fulfilment-centre AREA exactly as in the seller's own workbook (BANGALORE, HYDERABAD, JAIPUR, LUCKNOW, AHMEDABAD, PATNA, ...), with the same Available / Number of FBA Not Available / All FBA formulas. The Analysis report's Available columns use the same areas. Key Insights still groups stock by STATE, because it compares stock with customer ship-to states."],
    ["Price / AM orders / AM returns / FBA returns / SF returns / Adspend / Inventory ledger / FBA inventory sheets: verbatim dumps of the uploaded exports, every original column kept (each uploaded row stores its source CSV row, so nothing is trimmed). A few columns in these sheets are DERIVED, not from Amazon: 'IST with Time' and 'Date ' on AM orders (from the UTC purchase-date), 'return-time' on FBA returns (split out of return-date), 'Area' on Inventory ledger (from Location), and on Adspend the 'Start/End Date' pair plus the 'Campaign Name*Advertised SKU' pivot key."],
    ["Adspend sheet also carries one synthesized row per (Sponsored Brands/Display campaign x mapped SKU) holding that SKU's weighted share of the campaign's spend — those rows have a blank Ad Group Name and Advertised ASIN, because neither exists at campaign grain. This is what makes the sheet reconcile with the Analysis report — except SB/SD campaign-days the seller already split onto SKUs in the SP table: their synthesized rows are left out (that spend is counted from the split rows)."],
    ["SF returns sheet: raw dump of the synced SellerFlex (self-fulfilled) returns for the 30-day window — every stored copy, since the MIS table keeps one copy per re-upload. The Returns / Final / TACOS figures count each return once (per Customer Order ID + Shipment ID + mSKU), added to that SKU's AM and FBA returns (see the Returns rule above)."],
    ["'Orders, returns, adspend' sheet: 4 independent top-N lists side by side (Adspend by campaign x SKU, Adspend by SKU, Orders by SKU, Returns by SKU), each split into its own 30-day/7-day pair — a given row is NOT a joined record; the SKU in the Orders columns has no relation to whatever SKU appears in the Returns columns of that same row."],
    ["Key Insights sheet: State-wise analysis and recommendations are based on the 30-day window only."],
    ["A delisted/discontinued SKU's leftover FBA stock no longer pulls it into the FBA status sheet on its own once the uploaded Price (All Listings) report marks it 'Inactive' AND it had no orders, returns or ad spend in the 30-day window — that combination was the source of SKUs appearing ONLY in this report and never in the order-driven Weekly Sales Report. A SKU with any real activity this window still appears regardless of listing status; an account without a Status column in its Price upload is unaffected (treated as unknown, not inactive)."],
    ["'Calculation audit' sheet (last tab): one row per SKU × window (and each platform total) with Selling Price, Spend with Tax, Ad Sales, Total Sales, ACOS and TACOS, and how each ratio was obtained — actual revenue, derived from orders × price, the Spend ÷ price fallback, no spend, or a data issue (no valid price / spend with no sales on file)."],
    ...(negativeFinalNote30 ? [[negativeFinalNote30]] : []),
    ...(negativeFinalNote7 ? [[negativeFinalNote7]] : []),
  ]);
  wsNote["!cols"] = [{ wch: 110 }];
  wsNote["A1"].s = { font: { bold: true, sz: 13, color: { rgb: "312E81" } } };
  XLSX.utils.book_append_sheet(wb, wsNote, "Notes");

  // ── "Order status checks" — every counted order line flagged UNRESOLVED_SOURCE_DATA (still Pending a
  // week or more before the window end in the newest stored data). A listing only: Orders and every other
  // figure count these lines as they stand.
  const wsStatusChecks = XLSX.utils.aoa_to_sheet([
    ["Flag", "SKU", "Order ID", "Quantity", "Latest stored status", "Purchase date (IST)", "Amazon last-updated-date"],
    ...unresolvedOrderLines.map((l) => [l.flag, l.sku, l.amazon_order_id, l.quantity, l.order_status, l.purchase_day, l.last_updated]),
  ]);
  wsStatusChecks["!cols"] = [{ wch: 24 }, { wch: 26 }, { wch: 22 }, { wch: 9 }, { wch: 30 }, { wch: 18 }, { wch: 26 }];
  XLSX.utils.book_append_sheet(wb, wsStatusChecks, "Order status checks");

  // ── "Calculation audit" — internal trail (acosTacosRules.auditAoa): per SKU × window, how ACOS and
  // TACOS were obtained, so actual revenue, derived revenue and the price fallback can be told apart and
  // a missing price shows as a data issue. Appended last so it stays the final tab.
  const auditSheetAoa = auditAoa(atSheet.auditRows);
  const wsAudit = XLSX.utils.aoa_to_sheet(auditSheetAoa);
  for (let r = 1; r < auditSheetAoa.length; r++) {
    for (const c of [8, 11]) {
      const cell = wsAudit[XLSX.utils.encode_cell({ r, c })];
      if (cell && typeof cell.v === "number") cell.z = PCT_FMT;
    }
    for (const c of [4, 5, 6, 7, 10, 13]) {
      const cell = wsAudit[XLSX.utils.encode_cell({ r, c })];
      if (cell && typeof cell.v === "number") cell.z = "#,##0.00";
    }
  }
  for (let c = 0; c < auditSheetAoa[0].length; c++) {
    const addr = XLSX.utils.encode_cell({ r: 0, c });
    if (wsAudit[addr]) wsAudit[addr].s = { font: { bold: true, color: { rgb: "FFFFFF" } }, fill: { fgColor: { rgb: "374151" } }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
  }
  wsAudit["!cols"] = [{ wch: 9 }, { wch: 13 }, { wch: 26 }, { wch: 40 }, { wch: 11 }, { wch: 13 }, { wch: 13 }, { wch: 13 }, { wch: 9 }, { wch: 36 }, { wch: 13 }, { wch: 9 }, { wch: 36 }, { wch: 13 }];
  wsAudit["!views"] = [{ state: "frozen", ySplit: 1 }];
  XLSX.utils.book_append_sheet(wb, wsAudit, AUDIT_SHEET_NAME);

  // Tab order, to match the seller's own workbook. The sheets are built in
  // dependency order above (aggregates before the dumps they reconcile against),
  // so the final order is applied here instead: SheetNames is what the writer
  // walks, and Sheets is keyed by name, so reordering this array is sufficient.
  // Any sheet not listed keeps its build order at the end — that is how the two
  // extra analytical tabs (Key Insights, Notes) stay after the matched twelve.
  const SHEET_ORDER = [
    "Analysis report", ACOS_TACOS_SHEET_NAME, "Price", "FBA status", "Orders, returns, adspend",
    "FBA returns", "AM returns", "SF returns", "AM orders", "Adspend",
    "Inventory ledger", "FBA inventory",
  ];
  // The Calculation audit sheet always sorts after everything else.
  const sheetRank = (name: string) => (name === AUDIT_SHEET_NAME ? SHEET_ORDER.length + 1 : SHEET_ORDER.indexOf(name) < 0 ? SHEET_ORDER.length : SHEET_ORDER.indexOf(name));
  wb.SheetNames.sort((a, b) => sheetRank(a) - sheetRank(b));

  // Marketplace-prefixed so an Amazon and a Flipkart export of the same window
  // don't sit in Downloads as near-identical names (the Flipkart builder already
  // prefixes; this one used to be the odd one out).
  const filename = `Amazon_Historical_Analysis_Report_${win30.start}_to_${endDate}.xlsx`;
  // Window totals for the email — the same figures as the Analysis report GRAND TOTAL row (which the
  // ACOS & TACOS sheet's platform total row reconciles to). adRevenue = Σ Ad Sales (actual + ad orders ×
  // price); totalRevenue = gross Total Sales; netRevenue = gross − returned units × price.
  const totalsJson = (t: GrandTotals): {
    spend: number; spendTax: number; adRevenue: number; totalRevenue: number; netRevenue: number;
    adOrders: number; orderUnits: number; returns: number; cpc: number; acos: RatioJson; tacos: RatioJson;
  } => ({
    spend: r2(t.spend), spendTax: r2(t.spendTax), adRevenue: r2(t.adRevenue), totalRevenue: r2(t.totalRevenue),
    netRevenue: r2(t.netRevenue), adOrders: t.advUnits, orderUnits: t.orderUnits, returns: t.returns, cpc: r2(t.cpc),
    acos: ratioJson(t.acos), tacos: ratioJson(t.tacos),
  });
  return {
    wb,
    filename,
    // rows are campaign x SKU pairs now, so report both — the pair count is what
    // the Analysis report's length reflects, the SKU count is what a seller means
    // by "how many products".
    skuCount: skuRows.length,
    pairCount: rows.length,
    unmappedCampaignSpend: unmappedSpend30,
    totalSpend30,
    totalSpend7,
    topWorstAcos,
    totals30: { ...totalsJson(grand30), adMissingDays: adMissing30 },
    totals7: { ...totalsJson(grand7), adMissingDays: adMissing7 },
    // Data-availability lines for the mail (the same READ THIS FIRST text as the Notes sheet; never
    // estimate or not-available labels). Empty when every source reaches the end date.
    dataWarnings: [...ordersCoverageWarnings, ...adAlignWarnings, ...(staleDataNote ? [staleDataNote] : []), ...returnCoverageWarnings],
    /** SKUs with a blank ACOS / TACOS for lack of a valid selling price (listed on the Calculation audit sheet). */
    missingPriceSkus,
    /** Blank-price order lines valued at quantity × the SKU's selling price (30-day window). */
    derivedSalesLines30: { lines: winAMap.pricedFromSkuPrice.lines, units: winAMap.pricedFromSkuPrice.units, value: r2(winAMap.pricedFromSkuPrice.value) },
    adSource: { dailyDays: adSource.dailyDays.length, cardDays: adSource.cardDays, duplicates: adSource.duplicates, duplicateSpend: (Math.round(adSource.duplicateSpend * 100) / 100), conflicts: adSource.conflicts },
  };
}

/**
 * No API key parameter by design — this report reads only the uploaded tables
 * (enforced by the no-restricted-imports rule for this file in
 * eslint.config.mjs). `account` is used for the display name on the Notes sheet.
 */
// Verbatim raw-dump sheets (one uploaded row per sheet row). They make the download self-contained
// but are ~95% of its size (Inventory ledger alone ~32k rows), which is why the emailed copy omits them.
export const HISTORICAL_RAW_DUMP_SHEETS = ["AM orders", "AM returns", "FBA returns", "SF returns", "Adspend", "Inventory ledger", "FBA inventory"] as const;

/** The emailed copy: every computed sheet, minus the raw dumps, plus a sheet saying so. The attachment
 *  travels base64-encoded inside a JSON request that Vercel caps at 4.5 MB, and the full workbook is
 *  ~11.7 MB even compressed; the slim copy is ~1.4 MB. The dashboard download is unchanged. */
export function slimHistoricalWorkbookForEmail(wb: XLSX.WorkBook): XLSX.WorkBook {
  const drop = new Set<string>(HISTORICAL_RAW_DUMP_SHEETS);
  const slim = XLSX.utils.book_new();
  wb.SheetNames.filter((n) => !drop.has(n)).forEach((n) => XLSX.utils.book_append_sheet(slim, wb.Sheets[n], n));
  const omitted = wb.SheetNames.filter((n) => drop.has(n));
  const about = XLSX.utils.aoa_to_sheet([
    ["About this email copy"],
    ["Every computed sheet is included and its figures are identical to the dashboard download."],
    [`Left out to keep the attachment small enough to email: the raw upload dumps (${omitted.join(", ")}). Download the full workbook from the Reports page to see them.`],
  ]);
  about["!cols"] = [{ wch: 110 }];
  XLSX.utils.book_append_sheet(slim, about, "About this copy");
  // The Calculation audit sheet stays the last tab in the emailed copy too.
  const ai = slim.SheetNames.indexOf(AUDIT_SHEET_NAME);
  if (ai >= 0) slim.SheetNames.push(...slim.SheetNames.splice(ai, 1));
  return slim;
}

export async function exportHistoricalAnalysisReport(opts: {
  endDate?: string;
  account: { id?: string; workspace_id?: string; name?: string } | null | undefined;
}) {
  const { account } = opts;
  const endDate = opts.endDate || new Date().toISOString().slice(0, 10);

  const { wb, filename, ...stats } = await buildHistoricalAnalysisReportWorkbook({
    accountName: account?.name,
    endDate,
  });
  // bookSST forces a shared-string table instead of xlsx-js-style's default of
  // inlining every string cell — with thousands of Orders rows repeating the
  // same ~150-char product names, it shrinks the file several-fold (the full workbook is still
  // ~12 MB with compression, mostly the raw Inventory ledger dump — see slimHistoricalWorkbookForEmail).
  //
  // compression DEFLATEs the zip entries; without it the parts are STORED, and
  // since the raw-dump sheets are highly repetitive XML that alone accounts for
  // most of the file. An .xlsx is a zip either way, so both open identically.
  XLSX.writeFile(wb, filename, { bookSST: true, compression: true });
  return { filename, ...stats };
}
