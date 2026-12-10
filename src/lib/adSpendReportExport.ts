import * as XLSX from "xlsx-js-style";
import { fetchAllRows, isCancelledOrder, isStandardOrderId, istDayWindowUtc } from "@/lib/amazonReportShared";
import { spCampaignDays, isSplitCoveredCampaignRow, unmappedCampaignSpend, campaignsMissingOnDay } from "@/lib/amazonSpendRules";
import { amazonAdRowsForReports, amazonSpendSheetRows, dedupeDailyAmAdsRows } from "@/lib/amazonAdSourceRules";
import { refreshOrderStatuses, historyRowAsOrderLine } from "@/lib/historicalReportRules";
import { fetchMisAmazonOrders } from "@/lib/misAdapters";
import { addDaysIso } from "@/lib/amazonOrderTimeRules";
import { fetchMeeshoOrderRows, type MeeshoOrderRow } from "@/lib/meeshoBarmOrd";
import { isMeeshoCancelled } from "@/lib/meeshoOrderRules";
import { buildMeeshoPriceIndex } from "@/lib/meeshoPriceRules";
import { upsertInChunks, supabasePublic } from "@/lib/amazonReportUpload";
import { metaCampaignPart, META_AD_SEPARATOR } from "@/lib/socialMediaRules";
import { mergeGoogleWebsiteOrders, googleAdsRatios, metaAdsAttributedSales, type DroppedCardRow, type ShopifyReportOrder } from "@/lib/googleWebsiteOrders";
import { toDate as parseFlexibleDate } from "@/lib/meeshoReportUpload";
import { resolveProductName } from "@/lib/categoryMap";
import { fetchProductMasterMap, buildProductMasterResolver } from "@/lib/productMasterUpload";
import { fetchMasterSkuidMap, buildMasterSkuidResolver, fetchMasterSkuidAmazonCatalog, fetchMasterSkuidsByName, gstMultiplierFromTax, DEFAULT_GST_MULTIPLIER } from "@/lib/masterProductSkuid";
import { fetchProductMarketingMap, buildProductMarketingResolver } from "@/lib/productMarketingUpload";
import { SITE_URL } from "@/lib/siteUrl";
import { acos as acosRule, tacos as tacosRule, overallAcos as overallAcosRule, overallTacos as overallTacosRule, cpc as cpcRule, ratioCell, ratioJson, auditAoa, missingPriceRows, AUDIT_SHEET_NAME, BLANK, type AuditRow, type Ratio, type RatioBasis, type RatioJson, basisLabel } from "@/lib/acosTacosRules";

// ── Ad Spend Report ──────────────────────────────────────────────────────────
// Cross-marketplace (Amazon + Flipkart + Meesho) ad-spend snapshot: which
// products are burning the most ad budget, at what CPC/ACOS, which advertised
// products carry no live ads on another platform, and which campaigns are
// barely spending anything. Modelled on a hand-built "Ad spend report"
// workbook that pairs a single day's numbers with a trailing date range.
//
// Sourced entirely from manually-uploaded tables — no live API call anywhere.
// Amazon/Flipkart read the same barm_amazon_*/barm_flipkart_* tables the
// Historical Analysis Report reads; Meesho reads ad spend from barm_daily_ms_barm_ads
// and orders from barm_daily_ms_barm_orders (combined upload sheets "MS BARM ads" /
// "MS BARM ord"). Google Ads
// and social-media (Meta) spend are not included — no sample export has been
// seen for either yet, so there's no column layout to build a parser from.
//
// Definitions match historicalAnalysisReportExport.ts / flipkartHistoricalReportExport.ts:
//   Spend(with tax) = raw ad spend x (1 + that product's own GST rate), applied
//                      once after summing raw spend for the window — never a
//                      per-row multiply. The rate comes from master_product_skuid's
//                      per-SKU Tax column (most products are 5%, not the flat 18%
//                      every report assumed before this was wired in); a SKU with
//                      no Tax on file falls back to DEFAULT_GST_MULTIPLIER (18%).
//   CPC  = Spend(with tax) / AD orders     (ad orders = 0 -> CPC = Spend(with tax)); shared cpc(), 9 Dec 2026
//   ACOS = Spend with Tax (raw × 1.18, 10 Dec 2026) / that SKU's own ad-attributed sales figure, when one is on
//          file for this window — Amazon's raw Sponsored Products Spend / "7 Day Total Sales"
//          straight off the ad platform's own export whenever that SKU has a Sponsored Products
//          row on file (per the seller's explicit request that ACOS match Amazon's own raw
//          export number-for-number, even though that can disagree sharply with the Orders/CPC
//          columns beside it), or Flipkart's ads-export "Total Revenue" / Meesho's ad-attributed
//          order count x price otherwise (see computeAcos's adAttributedSales/adSales/adOrders
//          branches). Falls back to Spend (WITHOUT tax) / Total Sales — real per-order revenue,
//          NOT CPC/Price, which is tax-inclusive — only when none of the above is on file at all
//          (an Amazon SKU with no Sponsored Products row, i.e. SB/SD-only spend; or a Flipkart/
//          Meesho product with no ad-attributed sales data of its own).
// "Orders" here means units sold of that product in the window (order-report
// quantity, cancelled orders excluded) — not ad-click-attributed units and not
// order records. This is a deliberate choice (see the Notes sheet) so the
// figure means the same thing as the plain-English "Orders" column on the
// hand-built workbook this report is modelled on.

export type Platform = "Amazon" | "Flipkart" | "Meesho";

// Campaigns spending at or under this on the single reporting day are flagged
// on the "Low Spend Campaigns" sheet as candidates for pausing/pruning.
const LOW_SPEND_THRESHOLD = 50;
// A product needs more than this much range spend to be eligible for either
// ACOS shortlist (Summary's "Worst ACOS product" or the Worst ACOS Products
// sheet) — a separate, higher bar than LOW_SPEND_THRESHOLD above, since a
// barely-cleared low-spend campaign can still show a misleading ACOS.
const ACOS_SHORTLIST_MIN_SPEND = 100;

export function getDateWindow(toDate: string, days: number): { start: string; end: string } {
  const end = new Date(`${toDate}T00:00:00Z`);
  const start = new Date(end.getTime());
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}
// Every ad platform's own "last N days" export reports with roughly a 1-day
// lag (today's spend isn't final/downloadable until tomorrow), so a report
// generated same-day is silently missing its most recent day's spend unless
// that gap is surfaced. This lists every date in [start, endDate] that has
// zero raw ad-spend rows for a platform, so the caller can warn instead of
// quietly under-counting.
function missingDates(datesPresent: Set<string>, start: string, endDate: string): string[] {
  const missing: string[] = [];
  const cur = new Date(`${start}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  while (cur.getTime() <= end.getTime()) {
    const iso = cur.toISOString().slice(0, 10);
    if (!datesPresent.has(iso)) missing.push(iso);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return missing;
}
function dotDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}-${m}-${y}`;
}
function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// ── per-product aggregate (raw spend, pre-tax) ──────────────────────────────
// gstMultiplier travels with the aggregate (set once per product from its own
// master_product_skuid Tax rate — see the tagging pass in
// generateAdSpendReportWorkbook below) rather than living as a single global
// constant, since different products carry different real GST slabs (5%/18%/0%).
// adAttributedSpend/adAttributedSales carry Amazon's own Sponsored Products
// numbers (raw spend and "7 Day Total Sales", both un-adjusted for GST) for
// the ACOS column specifically — per the seller's explicit request that ACOS
// match Amazon's own ad-attributed report number-for-number, even though that
// number can read very differently from this report's Orders/CPC (which stay
// on real order-report units — see computeAcos below and its call sites).
// Left undefined for a SKU with no Sponsored Products row at all (e.g.
// SB/SD-only spend, or Flipkart/Meesho), so computeAcos falls back to the
// real-order-based formula for it instead of reading as a false 0% ACOS.
// revenue: real per-order revenue for this SKU/window — SUM(item-price x quantity) for Amazon,
// SUM(Invoice Amount) for Flipkart, over non-cancelled order rows. Plainly additive across a
// merged product's SKU variants (groupProductsByName just sums it, no dead-spend-style special
// case — unlike adAttributedSpend/Sales, real order revenue from two different real SKUs of one
// product is honestly combinable). Left undefined for Meesho, which still uses the flat
// Price x units estimate everywhere (Summary sheet, SKU Wise Report) per the seller's choice.
// adOrders: ad-attributed order/unit count, for the SKU Wise Report's "Total Ad Orders" column —
// Meesho: "Orders by ad" straight off its own ad report (barm_daily_ms_barm_ads), i.e. ad-attributed
// order count (Meesho's ad export has no ₹ sales figure the way Amazon's does, only this count) —
// also what Summary's "Ad Sales" column for Meesho multiplies by price, and computeAcos's real
// fallback denominator for Meesho, since Meesho never sets adSales. Amazon: Sponsored Products'
// own "7 Day Total Orders (#)" (orders_7d), gated behind the same hasSpRow check as
// adAttributedSpend/Sales (left undefined for an SB/SD-only SKU, same reasoning as those two) —
// inert for ACOS itself, since computeAcos's adAttributedSales branch already resolves Amazon's
// ACOS first. Flipkart: ads-export direct_units_sold + indirect_units_sold, always defined (never
// gated) since Flipkart's own adSales is always defined too and always wins computeAcos's
// adSalesFigure ternary — also purely a display figure here, inert for ACOS. Plainly additive
// across a merged product's SKU variants, same reasoning as revenue above.
// adSales: Flipkart-only — "Total Revenue" straight off its own ads export (fsnRows,
// barm_flipkart_fsn_report), i.e. the ad platform's own reported revenue for that SKU/window.
// Deliberately separate from adAttributedSpend/adAttributedSales (which drive Amazon's ACOS
// formula in computeAcos) — Flipkart's ACOS stays on the real-order CPC/Price formula per the
// existing design, this field is display-only for Summary's Ad Sales column. Also separate from
// revenue (real per-order revenue from FK ord) — the two can legitimately differ, same as
// Amazon's attributed sales vs. its real order revenue can. Plainly additive across a merged
// product's SKU variants, same reasoning as revenue/adOrders above.
// totalSales: every sale of the product in the window (ad + organic), for TACOS. Only set on Meesho's
// ad view (meeshoAdView), whose `revenue` is replaced by ad orders x price; everywhere else TACOS
// reads `revenue` (real per-order revenue), else units x price.
export interface WindowAgg { spend: number; units: number; gstMultiplier?: number; adAttributedSpend?: number; adAttributedSales?: number; revenue?: number; adOrders?: number; adSales?: number; totalSales?: number; revenueEstimated?: number; }
const emptyAgg = (): WindowAgg => ({ spend: 0, units: 0 });
export const spendTax = (a: WindowAgg): number => a.spend * (a.gstMultiplier ?? DEFAULT_GST_MULTIPLIER);
// CPC (approved B-ARM rule, 9 Dec 2026) = Spend WITH GST / the ad platform's own ad orders (adOrders:
// Amazon "7 Day Total Orders", Flipkart ads units sold, Meesho "Orders by ad"); Spend with GST when there
// are none. It used to divide by total units sold.
export const computeCpc = (a: WindowAgg): number => cpcRule(spendTax(a), a.adOrders);
// Summary / Ad spend report "Sell price" and "Ad orders" columns (26 Nov 2026, seller's request).
// Sell price = the window's real order revenue ÷ units sold ("–" with no sale). Ad orders = the ad
// platform's own ad-attributed orders (Amazon "7 Day Total Orders", Flipkart ads units sold, Meesho
// "Orders by ad"); "–" when that platform has none on file for the product.
export const sellPriceCell = (a: WindowAgg): number | string =>
  a.units > 0 && (a.revenue ?? 0) > 0 ? Math.round(((a.revenue ?? 0) / a.units) * 100) / 100 : "–";
export const adOrdersCell = (a: WindowAgg): number | string => (a.adOrders !== undefined ? a.adOrders : "–");
/** @deprecated Spend ÷ 1 is no longer used anywhere (9 Dec 2026 shared rule); kept for old imports only. */
export const noSalesAcos = (spend: number): number => Math.round((spend / 100) * 10000) / 10000;
// Ad Status Report's per-platform 1/0 indicator: real ad Spend (with tax) this range window,
// strictly — per the seller's later, explicit instruction, confirmed a second time after review:
// "spend aakirtha 1, illana 0, avlaotha" (ad spend happened -> 1, otherwise -> 0, nothing else
// factored in). This deliberately supersedes an earlier, since-reverted version of this same rule
// that instead keyed on real Orders/Sales (a.units) — a product with real ad spend but zero orders
// that window now correctly reads as 1 again, and a product with real orders but zero ad spend on
// a given platform now correctly reads as 0, even though it may genuinely be selling there.
export const adStatusHasSpend = (a: WindowAgg): boolean => spendTax(a) > 0;
// ACOS / TACOS — the shared CEO-approved rule set (src/lib/acosTacosRules.ts, 9 Dec 2026), the same
// functions the Historical / Weekly reports and both email paths use. Spend is always WITHOUT GST.
//   Actual ACOS    = Spend ÷ the platform's own ad revenue:
//                    Amazon   the "AM ads" rows' Spend ÷ their "7 Day Total Sales" (adAttributedSpend /
//                             adAttributedSales — the rows that carry SKU-level ad revenue, SP and the
//                             seller's per-SKU SB/SD split, so spend and revenue share one scope);
//                    Flipkart Spend ÷ the ads export's "Total Revenue" (adSales).
//   No ad revenue  = ad orders × Selling Price (Meesho always: "Orders by ad"); ad orders 0 with spend ->
//                    Spend ÷ Selling Price; no spend -> 0%; no valid price where one is needed -> blank cell
//                    (listed on the Calculation audit sheet). Never Spend ÷ 1.
//   TACOS          = Spend ÷ total sales revenue of the product in the window (every order); no revenue ->
//                    order qty × price, else Spend ÷ price; no spend -> 0%.
export function windowAcos(a: WindowAgg, price: number): Ratio {
  if (a.adAttributedSales !== undefined && a.adAttributedSales > 0) {
    return acosRule({ spend: a.adAttributedSpend ?? 0, adRevenue: a.adAttributedSales });
  }
  if (a.adSales !== undefined && a.adSales > 0) return acosRule({ spend: a.spend, adRevenue: a.adSales });
  return acosRule({ spend: a.spend, adRevenue: 0, sellingPrice: price, adOrders: a.adOrders });
}
/** Actual ad revenue of the window (0 when none) — Summary / SKU Wise "Ad Sales" and overall ACOS. */
export function windowAdRevenue(a: WindowAgg): number {
  if (a.adAttributedSales !== undefined) return a.adAttributedSales;
  return a.adSales ?? 0;
}
/** Spend that sits over that ad revenue (Amazon: the AM-ads rows; others: all spend). */
export function windowAcosSpend(a: WindowAgg): number {
  return a.adAttributedSales !== undefined && a.adAttributedSales > 0 ? a.adAttributedSpend ?? 0 : a.spend;
}
/** Total sales revenue of the window: real order revenue, else units × price only as an estimate. */
export function windowTotalSales(a: WindowAgg, price: number): { value: number; estimated: boolean } {
  // `estimated` kept for older callers: true when part of the figure is listing price × units.
  if (a.totalSales !== undefined) return { value: a.totalSales, estimated: (a.revenueEstimated ?? 0) > 0 };
  if (a.revenue !== undefined) return { value: a.revenue, estimated: (a.revenueEstimated ?? 0) > 0 };
  return { value: a.units * price, estimated: a.units * price > 0 };
}
export function windowTacos(a: WindowAgg, price: number): Ratio {
  const t = windowTotalSales(a, price);
  // Meesho's ad view keeps every order in totalSales while its units are ad orders, so the order qty is
  // only passed where units are real order units (shared tacos(): qty × price / Spend ÷ price fallbacks).
  return tacosRule({ spend: a.spend, totalRevenue: t.value, orders: a.totalSales !== undefined ? 0 : a.units, sellingPrice: price });
}
/** Back-compat number form: fraction, or null when uncomputable (missing price). */
export function realAcos(a: WindowAgg, price: number): number | null {
  return windowAcos(a, price).value;
}
export function realTacos(a: WindowAgg, price: number): number | null {
  return windowTacos(a, price).value;
}
// Internal comparisons (worst-ACOS-first sorting, the Action Sheet's >14% threshold) want a number:
// "spent with nothing to divide by" (missing price with spend) is the worst case, so it maps to this
// very-high-but-finite sentinel. User-visible cells never show it — they are left blank.
export const ACOS_UNDEFINED_SENTINEL = 9.99;
export const computeAcos = (a: WindowAgg, price: number, _listingPrice?: number): number => {
  const v = realAcos(a, price);
  return v === null ? (a.spend > 0 ? ACOS_UNDEFINED_SENTINEL : 0) : v;
};
// Action Sheet: the same real ACOS (it used to fall back to Spend ÷ Total Sales, which is TACOS).
export function actionSheetAcos(a: WindowAgg, price: number): number {
  return computeAcos(a, price);
}

// Platform-wide "Overall sales" figures (units sold + realised sale value) —
// unrelated to ad spend, so kept as its own shape rather than overloading
// WindowAgg.spend to mean two different things depending on context.
interface SalesAgg { units: number; value: number; }
const emptySales = (): SalesAgg => ({ units: 0, value: 0 });

export interface ProductRow {
  platform: Platform;
  sku: string;
  name: string;
  price: number;
  day: WindowAgg;
  range: WindowAgg;
}

interface CampaignSpendRow {
  platform: Platform;
  campaign: string;
  spend: number;
}

// Multiple SKU codes for the same physical product are normal — a product can
// carry several SKU variants (different pack sizes, a re-listing, a spelling
// change) that the product-master table (see resolveName below) already maps
// to one approved product name. Without this, each SKU variant printed as its
// own report row with that same name repeated 4-5x instead of one combined
// row. `p.name` has already been resolved against the master table by the
// time this runs, so grouping on it (rather than on raw SKU) merges every SKU
// variant of one product into a single row, summing its spend/units. The
// merged row keeps every contributing SKU (comma-joined) so it can still be
// traced back to the exact SKUs behind the numbers.
// A SKU code carrying either of these two suffixes is the exact same physical SKU as its base
// counterpart, just tagged for a reason internal to the seller's own listing/master-table setup:
//   - "(Old)" (e.g. "B-CT-Y(Old)") is the same SKU as its current, un-tagged counterpart
//     ("B-CT-Y") — the master table just renamed the product at some point (e.g. "Chewy tube
//     (Yellow)" became "Chewy tube (Yellow) - Spiral model") without changing the underlying SKU.
//   - "-S" (e.g. "A015-S", "B-CT-G-BUMP-S") has no entry of its own in master_product_skuid at
//     all, so it resolves through a different fallback path than its base SKU ("A015",
//     "B-CT-G-BUMP") and lands on a different display name — splitting one product into two
//     incomplete rows even though it's the identical physical SKU.
// Stripped here so groupProductsByName can recognize either overlap and fold the tagged row into
// the base one, instead of printing two near-duplicate rows for one product — per the seller's
// explicit instruction that same name OR same SKU (after stripping either suffix) means one row.
const stripLegacySkuSuffix = (sku: string): string =>
  sku.trim().toLowerCase().replace(/\s*\(old\)\s*$/i, "").replace(/-s$/i, "");
const isLiveSku = (sku: string): boolean => sku.trim().toLowerCase() === stripLegacySkuSuffix(sku);

// Sums two WindowAgg.adAttributedSpend/adAttributedSales values across a merge, keeping the
// "undefined = no Sponsored Products row on file" distinction from computeAcos intact: only
// when both sides are undefined does the merged value stay undefined (falls back to the
// real-order ACOS formula), otherwise a missing side counts as 0 spend/sales contributed.
// Used for BOTH the single reporting day and the range/week window — a product with 2+ SKU/
// ad-group variants gets its day ACOS from the plain total of every variant's own attributed
// spend and sales that day, exactly like the range window already worked and exactly like Spend/
// Orders/CPC already do elsewhere on this same row. (An earlier version of this function picked a
// single "worst" raw row instead of summing, to make day ACOS match one exact row of Amazon's raw
// per-campaign export — reverted per the seller's explicit request: summing is the "obviously
// correct" reading of a merged row's own displayed Spend total, and a displayed Spend that's a sum
// across every variant next to an ACOS computed from only one of them read as self-contradictory,
// which mattered more than preserving an exact single-row match once a product spans more than one
// SKU/ad-group that day.)
const sumOptional = (a?: number, b?: number): number | undefined =>
  a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);

export function groupProductsByName(
  products: ProductRow[],
  // name -> Platform -> full master SKU list (fetchMasterSkuidsByName). When a
  // grouped row's resolved name+platform has an entry here, its "SKU(s)" list
  // comes from the master instead of the window's own transactional SKUs —
  // the master's list is the complete, stable set (e.g. all 5 known variants
  // of a product), while the window-derived set only ever contains whichever
  // SKUs actually had ad spend or orders in that specific day/range.
  masterSkuidsByName?: Map<string, Map<string, string[]>>,
  // sku -> master_product_skuid's own "Product Name" (fetchMasterSkuidMap). A product's own
  // display name (p.name) goes through a resolver chain — master_product_marketing first,
  // then master_product_skuid, then barm_product_master, then a raw fallback — so two sibling
  // SKUs of the exact same physical product can land on two DIFFERENT final display names if
  // only one of them has a master_product_marketing entry. Grouping on p.name alone then prints
  // that one product as two separate rows, each with an incomplete SKU subset and therefore
  // wrong Spend/Orders/ACOS. This second identity source lets the union-find below fold those
  // apart-by-name groups back together whenever master_product_skuid says their SKUs belong to
  // the same product, regardless of what each one's own resolved display name ended up being.
  skuToMasterSkuidName?: Map<string, string>
): ProductRow[] {
  const byName = new Map<string, ProductRow & { skuSet: Set<string> }>();
  products.forEach((p) => {
    const key = p.name.trim().toLowerCase();
    const existing = byName.get(key);
    if (!existing) {
      byName.set(key, { ...p, day: { ...p.day }, range: { ...p.range }, skuSet: new Set([p.sku]) });
      return;
    }
    existing.day.spend += p.day.spend;
    existing.day.units += p.day.units;
    existing.day.revenue = sumOptional(existing.day.revenue, p.day.revenue);
    existing.day.adOrders = sumOptional(existing.day.adOrders, p.day.adOrders);
    existing.day.adSales = sumOptional(existing.day.adSales, p.day.adSales);
    existing.day.adAttributedSpend = sumOptional(existing.day.adAttributedSpend, p.day.adAttributedSpend);
    existing.day.adAttributedSales = sumOptional(existing.day.adAttributedSales, p.day.adAttributedSales);
    existing.day.totalSales = sumOptional(existing.day.totalSales, p.day.totalSales);
    existing.day.revenueEstimated = sumOptional(existing.day.revenueEstimated, p.day.revenueEstimated);
    existing.range.spend += p.range.spend;
    existing.range.units += p.range.units;
    existing.range.revenue = sumOptional(existing.range.revenue, p.range.revenue);
    existing.range.adOrders = sumOptional(existing.range.adOrders, p.range.adOrders);
    existing.range.adSales = sumOptional(existing.range.adSales, p.range.adSales);
    existing.range.adAttributedSpend = sumOptional(existing.range.adAttributedSpend, p.range.adAttributedSpend);
    existing.range.adAttributedSales = sumOptional(existing.range.adAttributedSales, p.range.adAttributedSales);
    existing.range.totalSales = sumOptional(existing.range.totalSales, p.range.totalSales);
    existing.range.revenueEstimated = sumOptional(existing.range.revenueEstimated, p.range.revenueEstimated);
    if (!existing.price && p.price) existing.price = p.price;
    existing.skuSet.add(p.sku);
  });

  // Second pass — fold one name-group into another when a SKU in one, once its
  // "(Old)" tag is stripped, matches a SKU in the other: same physical product,
  // just renamed in the master table, so it must not print as two rows. Union-
  // find over the name-keys above, joined whenever a normalized SKU is shared.
  const parent = new Map<string, string>([...byName.keys()].map((k) => [k, k]));
  const find = (k: string): string => {
    let root = k;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cur = k;
    while (parent.get(cur) !== root) {
      const next = parent.get(cur)!;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const skuNormToKeys = new Map<string, string[]>();
  byName.forEach((group, key) => {
    group.skuSet.forEach((s) => {
      const norm = stripLegacySkuSuffix(s);
      skuNormToKeys.set(norm, [...(skuNormToKeys.get(norm) ?? []), key]);
    });
  });
  skuNormToKeys.forEach((keys) => {
    for (let i = 1; i < keys.length; i++) {
      const ra = find(keys[0]);
      const rb = find(keys[i]);
      if (ra !== rb) parent.set(ra, rb);
    }
  });

  // Third union rule — fold groups together whenever a SKU in each carries the same
  // master_product_skuid "Product Name", even though their own resolved p.name strings
  // differ (see skuToMasterSkuidName's param comment above). Same union-find machinery,
  // just keyed on the master table's identity instead of a normalized SKU string.
  if (skuToMasterSkuidName) {
    const masterNameToKeys = new Map<string, string[]>();
    byName.forEach((group, key) => {
      group.skuSet.forEach((s) => {
        const masterName = skuToMasterSkuidName.get(s)?.trim().toLowerCase();
        if (!masterName) return;
        masterNameToKeys.set(masterName, [...(masterNameToKeys.get(masterName) ?? []), key]);
      });
    });
    masterNameToKeys.forEach((keys) => {
      for (let i = 1; i < keys.length; i++) {
        const ra = find(keys[0]);
        const rb = find(keys[i]);
        if (ra !== rb) parent.set(ra, rb);
      }
    });
  }

  const merged = new Map<string, ProductRow & { skuSet: Set<string>; hasLiveSku: boolean }>();
  byName.forEach((group, key) => {
    const root = find(key);
    const groupHasLive = [...group.skuSet].some(isLiveSku);
    const existing = merged.get(root);
    if (!existing) {
      merged.set(root, { ...group, day: { ...group.day }, range: { ...group.range }, skuSet: new Set(group.skuSet), hasLiveSku: groupHasLive });
      return;
    }
    existing.day.spend += group.day.spend;
    existing.day.units += group.day.units;
    existing.day.revenue = sumOptional(existing.day.revenue, group.day.revenue);
    existing.day.adOrders = sumOptional(existing.day.adOrders, group.day.adOrders);
    existing.day.adSales = sumOptional(existing.day.adSales, group.day.adSales);
    existing.day.adAttributedSpend = sumOptional(existing.day.adAttributedSpend, group.day.adAttributedSpend);
    existing.day.adAttributedSales = sumOptional(existing.day.adAttributedSales, group.day.adAttributedSales);
    existing.day.totalSales = sumOptional(existing.day.totalSales, group.day.totalSales);
    existing.day.revenueEstimated = sumOptional(existing.day.revenueEstimated, group.day.revenueEstimated);
    existing.range.spend += group.range.spend;
    existing.range.units += group.range.units;
    existing.range.revenue = sumOptional(existing.range.revenue, group.range.revenue);
    existing.range.adOrders = sumOptional(existing.range.adOrders, group.range.adOrders);
    existing.range.adSales = sumOptional(existing.range.adSales, group.range.adSales);
    existing.range.adAttributedSpend = sumOptional(existing.range.adAttributedSpend, group.range.adAttributedSpend);
    existing.range.adAttributedSales = sumOptional(existing.range.adAttributedSales, group.range.adAttributedSales);
    existing.range.totalSales = sumOptional(existing.range.totalSales, group.range.totalSales);
    existing.range.revenueEstimated = sumOptional(existing.range.revenueEstimated, group.range.revenueEstimated);
    if (!existing.price && group.price) existing.price = group.price;
    group.skuSet.forEach((s) => existing.skuSet.add(s));
    // Prefer the currently-active (non-"(Old)") naming as the merged row's display name — an
    // all-"(Old)" group only keeps its own name if the group it merged with has no live SKU either.
    if (!existing.hasLiveSku && groupHasLive) {
      existing.name = group.name;
      existing.hasLiveSku = true;
    }
  });

  return [...merged.values()].map(({ skuSet, hasLiveSku, ...p }) => {
    const masterSkus = masterSkuidsByName?.get(p.name.trim().toLowerCase())?.get(p.platform);
    const sku = masterSkus && masterSkus.length ? [...masterSkus].sort().join(", ") : [...skuSet].join(", ");
    return { ...p, sku };
  });
}

export interface AdSpendReportOpts {
  /** 'YYYY-MM-DD' — the single reporting day. */
  endDate: string;
  /** Trailing window ending on endDate, inclusive. Defaults to 7 (matches the
   *  hand-built workbook's "Last 7 days" date-range columns). */
  rangeDays?: number;
  accountName?: string;
  /** Upsert this run's per-product figures into barm_ad_spend_history. Off unless a caller asks:
   *  only the real generations (the Reports-page download and the daily generate-ad-spend-report
   *  job) pass true, so a preview/audit build can never overwrite production history. */
  persistHistory?: boolean;
  /** Upsert ONLY the 30D figures into barm_ad_spend_history_30d, leaving barm_ad_spend_history
   *  untouched — for backfilling past report dates (supabase/scripts/backfill_ad_spend_history_30d.ts).
   *  Implied by persistHistory. */
  persistHistory30dOnly?: boolean;
  /** Ask Gemini to word the Action Sheet suggestions (the rule-based text is always written first).
   *  Defaults to true; audits pass false so a build makes no external calls. */
  aiSuggestions?: boolean;
}

// Amazon/Flipkart order data used to come straight from barm_amazon_am_orders
// / barm_flipkart_order_report, then got redirected to the external MIS
// (SellerMate) pipeline tables via misAdapters.ts's fetchMisAmazonOrders/
// fetchMisFkOrders. That pipeline lags real uploads by days — verified
// directly against Supabase: its amazon_orders/fk_orders tables stopped
// syncing at 27 Aug while the seller's own "Last 7 days" workbook already
// covered through 31 Aug — so Overall sales went blank for every day past
// whatever the MIS pipeline last synced. Reading straight from
// barm_daily_am_orders/barm_daily_fk_orders instead — the per-sheet archival
// mirror combinedAdSpendUpload.ts's one-file upload writes on every run —
// keeps this report in step with whatever was actually uploaded. Trade-off:
// a standalone per-report Orders upload (not the one-file workbook) does NOT
// reach these two mirror tables, only the real barm_amazon_am_orders/
// barm_flipkart_order_report ones — so Overall sales here still needs the
// one-file "Last 7 days" upload to run, not just any Orders upload.
async function fetchDailyAmazonOrders(range: { start: string; end: string }, endDate: string) {
  // Ordered by (report_date, id) instead of fetchAllRows's default "id" — report_date has its own
  // index (barm_daily_am_orders_date_idx) and is what this query filters on, so Postgres can
  // satisfy the ORDER BY directly from that index scan. Ordering by "id" instead forced a separate
  // Sort over every row in the date range on each paginated page, which grew slow enough to hit a
  // statement timeout as the table grew with months of daily uploads. "id" stays as a tiebreaker
  // for .range() pagination stability, same reasoning as fetchAllRows's own comment on ordering.
  const rows = await fetchAllRows(
    "barm_daily_am_orders",
    (q) => q.gte("report_date", range.start).lte("report_date", endDate),
    ["report_date", "id"]
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (rows as any[]).map((r) => {
    const raw = (r.raw as Record<string, unknown>) || {};
    return {
      amazon_order_id: r.order_id,
      order_item_id: String(raw["order-item-id"] ?? r.order_id),
      purchase_datetime: r.purchase_datetime,
      order_status: r.order_status,
      item_status: raw["item-status"] ?? r.order_status,
      sku: r.sku,
      product_name: r.product_name,
      quantity: r.quantity,
      item_price: r.item_price,
      raw,
    };
  });
}

// A handful of rows from an old (since-fixed) upload bug have a null
// report_date in barm_daily_fk_orders despite a perfectly good "Ordered On"
// value sitting in raw — recovered here so those orders aren't silently
// dropped. (Confirmed those nulls only affect a couple of days from a mid-
// August upload; current/recent report windows are unaffected.)
async function fetchDailyFlipkartOrders(range: { start: string; end: string }, endDate: string) {
  // See fetchDailyAmazonOrders's comment — same fix, ordered by the indexed report_date column
  // (barm_daily_fk_orders_date_idx) instead of "id" to avoid the same statement-timeout risk.
  const rows = await fetchAllRows(
    "barm_daily_fk_orders",
    (q) => q.gte("report_date", range.start).lte("report_date", endDate),
    ["report_date", "id"]
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (rows as any[]).map((r) => {
    const raw = (r.raw as Record<string, unknown>) || {};
    return {
      order_item_id: r.order_item_id,
      order_id: r.order_id,
      order_date: r.report_date || parseFlexibleDate(raw["Ordered On"]),
      order_item_status: r.order_status,
      sku: r.sku,
      fsn: r.fsn,
      product_title: r.product_name,
      quantity: r.quantity,
      raw,
    };
  });
}

// ── Amazon ───────────────────────────────────────────────────────────────────
export async function fetchAmazonProducts(
  range: { start: string; end: string },
  endDate: string
): Promise<{
  products: Map<string, ProductRow>;
  overallDay: SalesAgg;
  overallRange: SalesAgg;
  campaigns: CampaignSpendRow[];
  unmappedSpend: number;
  /** Unmapped SB/SD spend on the reporting day alone (part of unmappedSpend, which covers the range). */
  unmappedSpendDay: number;
  /** unmappedSpend broken down per campaign, biggest first — the Notes sheet names each one. */
  unmappedCampaigns: { campaign_name: string; spend: number; dates: string[] }[];
  /** Brand/Display campaigns that spent earlier in the range but have no row at all on the reporting day. */
  campaignsMissingOnEndDate: { campaign_name: string; lastSpendDate: string; lastSpend: number }[];
  reportDates: Set<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spRows: any[];
  /** Every fetched SP row, unfiltered. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spRowsRaw: any[];
  /** The raw "Amazon Spend" sheet: every ad line behind the Amazon totals (amazonSpendSheetRows), with
   *  Σ spend / Σ sales of those lines for the Notes reconciliation line. */
  spendSheet: { rows: { raw: Record<string, unknown> }[]; spend: number; sales: number };
  /** Ad sales of the unmapped SB/SD campaign rows over the range (in no product's Ad Sales). */
  unmappedSales: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows: any[];
  revenueRangeBySku: Map<string, number>;
}> {
  // Amazon ads come from the daily combined upload's own copy, barm_daily_am_ads — this report is the
  // only one allowed to use that upload (27 Oct 2026; every other report reads the Upload-page cards).
  // The SB/SD card rows are still read: a Brand/Display campaign-day the "AM ads" sheet carries
  // neither split per SKU nor as a SKU-less row is only known from them (amazonAdSourceRules.ts).
  const rangeIst = istDayWindowUtc(range.start, endDate);
  const [dailyAdRows, sbCardRows, sdCardRows, mapRows, orderRowsRaw, priceRows, spCardRows, cardOrderRows, statusHistoryRows, misOrderRows] = await Promise.all([
    fetchAllRows("barm_daily_am_ads", (q) => q.gte("report_date", range.start).lte("report_date", endDate), ["report_date", "id"]),
    fetchAllRows("barm_amazon_sb_campaign", (q) => q.gte("report_date", range.start).lte("report_date", endDate)),
    fetchAllRows("barm_amazon_sd_campaign", (q) => q.gte("report_date", range.start).lte("report_date", endDate)),
    // No "id" column on this hand-maintained mapping table — order by its
    // natural key instead (fetchAllRows would otherwise error on "id").
    fetchAllRows("barm_amazon_campaign_sku_map", (q) => q, ["campaign_name", "sku"]),
    fetchDailyAmazonOrders(range, endDate),
    fetchAllRows("barm_amazon_price_listing", (q) => q),
    // SP card: read only for a day the daily upload has no rows at all (amazonAdRowsForReports).
    fetchAllRows("barm_amazon_sp_advertised_product", (q) => q.gte("report_date", range.start).lte("report_date", endDate)),
    // Status refresh (9 Dec 2026, the same rule and sources as the Historical 7/30 report —
    // refreshOrderStatuses): a daily-upload order line keeps the status it had on its upload day; a
    // later Orders-card export (or the card's status history) with a newer last-updated-date wins, so
    // an order cancelled after it was uploaded stops counting in both reports. Optional: if either
    // can't be read the report uses the uploaded statuses, as before.
    fetchAllRows("barm_amazon_am_orders", (q) => q
      .gte("purchase_date", addDaysIso(range.start, -2))
      .lte("purchase_date", addDaysIso(endDate, 1)), ["purchase_date", "id"])
      .catch((e: unknown) => { console.warn("[ad spend report] Orders card unavailable, using uploaded order statuses:", e); return []; }),
    fetchAllRows("barm_amazon_order_status_history", (q) => q
      .gte("purchase_date", addDaysIso(range.start, -2))
      .lte("purchase_date", addDaysIso(endDate, 1)), ["purchase_date", "id"])
      .catch((e: unknown) => { console.warn("[ad spend report] Order status history unavailable:", e); return []; }),
    // The ERP order feed (amazon_orders) the Weekly / Historical reports count from — read here only for
    // its status, which it keeps current (e.g. an order the daily upload caught as Pending and the ERP
    // later shows Cancelled).
    fetchMisAmazonOrders((q) => q.gte("purchase_datetime", rangeIst.gte).lt("purchase_datetime", rangeIst.lt))
      .catch((e: unknown) => { console.warn("[ad spend report] ERP orders unavailable for status refresh:", e); return []; }),
  ]);
  // ONE Amazon ad-row source shared with the Historical 7/30 report (9 Dec 2026): the daily upload per
  // day (exact re-uploads counted once) with the SB/SD cards; the SP/SB/SD cards only for a day the daily
  // upload lacks. Same rows as before on every day the daily upload has.
  const adSource = amazonAdRowsForReports(spCardRows, sbCardRows, sdCardRows, dailyAdRows);
  const { spRows: spRowsRaw, sbRows, sdRows } = adSource;
  // Every "AM ads" row with an Advertised SKU counts (plain raw sum), including the seller's per-SKU
  // split of Brand/Display spend — the SKU attribution the seller wants (24 Sep 2026). An SB/SD
  // campaign-day already split that way is dropped from the SB/SD rows below, so it is never counted twice.
  const spRows = spRowsRaw;
  const splitDays = spCampaignDays(spRows);
  const sbSdRows = [...sbRows, ...sdRows].filter((r) => !isSplitCoveredCampaignRow(r, splitDays));
  // Amazon's own orders export can carry a literal duplicate line (every
  // column identical), and a duplicate could already be sitting in Supabase
  // from an upload made before combinedAdSpendUpload.ts's replaceRangeRows
  // started deduping exact-duplicate rows on insert — filtered here
  // defensively (same natural key Flipkart's fetchFlipkartProducts already
  // uses below) so a leftover duplicate doesn't double-count units sold until
  // the next full re-upload flushes it out of the table.
  const seenOrderRow = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dedupedOrderRows = (orderRowsRaw as any[]).filter((r) => {
    const key = `${r.order_item_id}|${r.item_status}|${r.quantity}`;
    if (seenOrderRow.has(key)) return false;
    seenOrderRow.add(key);
    return true;
  });
  const { rows: orderRows } = refreshOrderStatuses(dedupedOrderRows, [
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...((cardOrderRows ?? []) as any[]),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...((statusHistoryRows ?? []) as any[]).map(historyRowAsOrderLine),
    // ERP lines as status-only sources (a copy filled in from the daily upload itself is skipped).
    ...misOrderRows
      .filter((m) => m.raw?.source !== "daily_upload" && m.amazon_order_id && m.sku)
      .map((m) => ({ amazon_order_id: m.amazon_order_id, sku: m.sku, order_status: m.order_status, item_status: m.item_status || undefined, raw: { "last-updated-date": m.raw?.["last-updated-date"] } })),
  ]);

  // Sponsored Brands / Display carry no SKU column — split each campaign's
  // spend across the SKUs mapped to it on the Upload page, same as the
  // Historical Analysis Report.
  const campaignSkuMap = new Map<string, { sku: string; weight: number }[]>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mapRows.forEach((r: any) => {
    const weight = Number(r.weight);
    const list = campaignSkuMap.get(r.campaign_name) || [];
    list.push({ sku: r.sku, weight: Number.isFinite(weight) && weight > 0 ? weight : 1 });
    campaignSkuMap.set(r.campaign_name, list);
  });
  const campaignShares = (campaignName: string): { sku: string; share: number }[] | null => {
    const list = campaignSkuMap.get(campaignName);
    if (!list || !list.length) return null;
    const total = list.reduce((s, e) => s + e.weight, 0);
    if (total <= 0) return null;
    return list.map((e) => ({ sku: e.sku, share: e.weight / total }));
  };

  const priceBySku = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  priceRows.forEach((r: any) => { if (r.seller_sku && num(r.price) > 0) priceBySku.set(r.seller_sku, num(r.price)); });
  // Every listing with a Selling Price or an M.R.P. stays in the product list (Ad Status Report etc.),
  // also when its Selling Price is empty: since 26 Nov 2026 the M.R.P. is no longer stored as the price
  // (price listing upload), and those listings must not drop out. Their price stays unknown (blank cell).
  const listedSkus = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  priceRows.forEach((r: any) => { if (r.seller_sku && (num(r.price) > 0 || num(r.mrp) > 0)) listedSkus.add(r.seller_sku); });

  const nameBySku = new Map<string, string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => { if (r.sku && r.product_name && !nameBySku.has(r.sku)) nameBySku.set(r.sku, r.product_name); });
  // A SKU with ad spend but no order in this window has no name from orderRows
  // above — Price (All Listings report) covers every active listing whether
  // or not it sold, so it fills most of that gap. Without this, those rows
  // print the raw SKU code instead of a product name (e.g. "B-INSEM-15CM-KIT-PK5-1").
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  priceRows.forEach((r: any) => { if (r.seller_sku && r.item_name && !nameBySku.has(r.seller_sku)) nameBySku.set(r.seller_sku, r.item_name); });

  const spendBySku = new Map<string, WindowAgg>();
  const ensureSpend = (sku: string): WindowAgg => {
    let a = spendBySku.get(sku);
    if (!a) { a = emptyAgg(); spendBySku.set(sku, a); }
    return a;
  };
  let unmappedSpend = 0;
  let unmappedSales = 0;

  const campaignSpendByDay = new Map<string, number>();
  const addCampaignSpend = (campaign: string, spend: number) => {
    if (!campaign) return;
    campaignSpendByDay.set(campaign, (campaignSpendByDay.get(campaign) || 0) + spend);
  };

  // Per the seller's explicit choice, Amazon SP spend is always the plain sum of the
  // raw export's own Spend column, per SKU — no correction applied for deleted/archived
  // campaigns whose rows come back with campaign_name and ad_group_name both blank
  // (Amazon repeats that campaign's full daily spend on every SKU it used to target once
  // it's gone, rather than splitting it across them). An earlier version of this code
  // divided such rows evenly across same-day/same-spend clusters to avoid double-counting
  // that repetition, but the seller asked for the report to always match a straight sum
  // of the raw file instead, even though that means a re-surfaced deleted campaign can
  // inflate the total.
  // Amazon's own ad-attributed spend/sales (raw "Spend" and "7 Day Total
  // Sales" columns, un-adjusted for GST), tracked alongside the real-order
  // aggregate above purely so the ACOS column can match the raw Sponsored
  // Products export number-for-number — see computeAcos's adAttributedSales
  // branch. Sponsored Products only (sbRows/sdRows carry no per-SKU sales
  // figure), matching the raw file this is meant to reproduce, which is
  // itself a Sponsored Products Advertised Product report.
  const adSpendRangeBySku = new Map<string, number>();
  const adSalesRangeBySku = new Map<string, number>();
  const adSpendDayBySku = new Map<string, number>();
  const adSalesDayBySku = new Map<string, number>();
  // SKU Wise Report's "Total Ad Orders" column: Amazon's own raw Sponsored Products "7 Day Total
  // Orders (#)" (orders_7d), already stored per-row on barm_amazon_sp_advertised_product but never
  // read anywhere in this function before — summed the same way as adSpend/adSalesRangeBySku above.
  const adOrdersRangeBySku = new Map<string, number>();
  const adOrdersDayBySku = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spRows.forEach((r: any) => {
    if (!r.advertised_sku) return;
    const spend = num(r.spend);
    const a = ensureSpend(r.advertised_sku);
    a.spend += spend;
    if (r.report_date === endDate) addCampaignSpend(r.campaign_name || "", spend);

    const sku = r.advertised_sku;
    const sales7d = num(r.sales_7d);
    const orders7d = num(r.orders_7d);
    adSpendRangeBySku.set(sku, (adSpendRangeBySku.get(sku) || 0) + spend);
    adSalesRangeBySku.set(sku, (adSalesRangeBySku.get(sku) || 0) + sales7d);
    adOrdersRangeBySku.set(sku, (adOrdersRangeBySku.get(sku) || 0) + orders7d);
    if (r.report_date === endDate) {
      // A single SKU can itself carry 2+ Sponsored Products rows for the exact same day (seen in
      // practice as a second, otherwise-blank row — no campaign/ad-group/sales columns — sitting
      // alongside the real one). Summed here exactly like the range-window maps two lines above —
      // per the seller's explicit request, day ACOS for a SKU/product is the plain total of every
      // one of its rows' spend and sales that day, matching its own displayed (summed) Spend cell.
      adSpendDayBySku.set(sku, (adSpendDayBySku.get(sku) || 0) + spend);
      adSalesDayBySku.set(sku, (adSalesDayBySku.get(sku) || 0) + sales7d);
      adOrdersDayBySku.set(sku, (adOrdersDayBySku.get(sku) || 0) + orders7d);
    }
  });
  // SB/SD campaign-days (card rows, and AM-ads rows with no SKU) carry campaign-level ad sales
  // (SB "sales", SD "sales_14d", SKU-less AM-ads rows' summed "7 Day Total Sales"). Their spend is
  // spread over SKUs with the Campaign -> SKU map's shares; the SAME shares spread their sales and
  // count that spend as ad-attributed, so ACOS divides spend and revenue of one and the same scope
  // (9 Dec 2026). Unmapped campaigns stay out of both.
  const sbSdSales = (r: { sales?: unknown; sales_14d?: unknown }) => num(r.sales ?? r.sales_14d);
  const mappedAdSpendRange = new Map<string, number>(), mappedAdSalesRange = new Map<string, number>();
  const mappedAdSpendDay = new Map<string, number>(), mappedAdSalesDay = new Map<string, number>();
  const addTo = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) || 0) + v);
  sbSdRows.forEach((r: { campaign_name?: string; spend?: number; report_date?: string; sales?: unknown; sales_14d?: unknown }) => {
    const spend = num(r.spend);
    if (r.report_date === endDate) addCampaignSpend(r.campaign_name || "", spend);
    if (spend <= 0 && sbSdSales(r) <= 0) return;
    const shares = campaignShares(r.campaign_name || "");
    if (!shares) { unmappedSpend += spend; unmappedSales += sbSdSales(r); return; }
    const sales = sbSdSales(r);
    shares.forEach(({ sku, share }) => {
      ensureSpend(sku).spend += spend * share;
      addTo(mappedAdSpendRange, sku, spend * share);
      addTo(mappedAdSalesRange, sku, sales * share);
      if (r.report_date === endDate) { addTo(mappedAdSpendDay, sku, spend * share); addTo(mappedAdSalesDay, sku, sales * share); }
    });
  });
  // Named per campaign so a gap never reads as a bare (or ₹0) total — see the Notes sheet's warnings.
  const unmappedCampaigns = unmappedCampaignSpend(sbSdRows, (c) => !!campaignShares(c));
  const unmappedSpendDay = unmappedCampaignSpend(sbSdRows.filter((r: { report_date?: string }) => r.report_date === endDate), (c) => !!campaignShares(c))
    .reduce((s, c) => s + c.spend, 0);
  // Every SB/SD row, split-covered ones included: a split day still means the campaign has a row that day.
  const campaignsMissingOnEndDate = campaignsMissingOnDay([...sbRows, ...sdRows], spRows, endDate);

  // "day" spend is the same rows filtered to report_date === endDate, summed
  // through the identical apportioning logic — recomputed rather than
  // subtracted, so an unmapped-campaign row never leaks into a SKU's day figure.
  const spendBySkuDay = new Map<string, number>();
  const addDay = (sku: string, spend: number) => spendBySkuDay.set(sku, (spendBySkuDay.get(sku) || 0) + spend);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spRows.filter((r: any) => r.report_date === endDate).forEach((r: any) => { if (r.advertised_sku) addDay(r.advertised_sku, num(r.spend)); });
  sbSdRows
    .filter((r: { report_date?: string }) => r.report_date === endDate)
    .forEach((r: { campaign_name?: string; spend?: number }) => {
      const spend = num(r.spend);
      if (spend <= 0) return;
      const shares = campaignShares(r.campaign_name || "");
      if (!shares) return;
      shares.forEach(({ sku, share }) => addDay(sku, spend * share));
    });

  const dayIst = istDayWindowUtc(endDate, endDate);
  const dayGte = Date.parse(dayIst.gte);
  const dayLt = Date.parse(dayIst.lt);

  const unitsBySku = new Map<string, WindowAgg>();
  const ensureUnits = (sku: string): WindowAgg => {
    let a = unitsBySku.get(sku);
    if (!a) { a = emptyAgg(); unitsBySku.set(sku, a); }
    return a;
  };
  // SKU Wise Report's own "Total Sales" column, per the seller's explicit request: real
  // per-order revenue (SUM of item-price x quantity across this SKU's own order rows in the
  // range window) instead of one flat listing Price x total range units — the flat-price
  // version was only ever an estimate and could disagree with what the SKU actually sold for
  // across the week (discounts, mid-week price changes). Scoped to the exact same
  // non-cancelled/standard-order-ID rows as unitsBySku just below, so Total Sales and Orders
  // on that sheet always describe the same set of real sales.
  const revenueBySku = new Map<string, number>();
  const overallDay = emptySales();
  const overallRange = emptySales();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => {
    const qty = num(r.quantity);
    // Overall sales QTS/Value: a straight SUM of the Order report's own
    // Quantity/item-price columns for the window — unrelated to ad data, and
    // with no status filter (matches the seller's own manual workbook, which
    // SUMs every order status as-is rather than excluding cancelled/pending
    // ones — those net out on their own once the order settles).
    overallRange.units += qty;
    overallRange.value += num(r.item_price);
    const ts = Date.parse(String(r.purchase_datetime || ""));
    if (Number.isFinite(ts) && ts >= dayGte && ts < dayLt) {
      overallDay.units += qty;
      overallDay.value += num(r.item_price);
    }

    // Per-SKU Orders (feeds the Ad spend report's per-product Orders/CPC/ACOS
    // columns) stays scoped to real, non-cancelled sales — ad-attribution
    // math, a different question from the Overall sales total above.
    if (!r.sku || isCancelledOrder(r) || !isStandardOrderId(r.amazon_order_id)) return;
    ensureUnits(r.sku).units += qty;
    // item-price is already that line's full total (verified against AM ord: a qty-2 row's
    // item-price is exactly double a qty-1 row's, for the same SKU) — never multiply by qty here.
    revenueBySku.set(r.sku, (revenueBySku.get(r.sku) || 0) + num(r.item_price));
  });

  const skus = new Set<string>([...spendBySku.keys(), ...unitsBySku.keys(), ...priceBySku.keys(), ...listedSkus].filter(Boolean));
  const products = new Map<string, ProductRow>();
  skus.forEach((sku) => {
    const rangeSpend = spendBySku.get(sku)?.spend || 0;
    const daySpend = spendBySkuDay.get(sku) || 0;
    const rangeUnits = unitsBySku.get(sku)?.units || 0;
    // adAttributedSpend/Sales stay undefined for a SKU with no Sponsored
    // Products row at all (SB/SD-only spend) rather than defaulting to 0, so
    // computeAcos falls back to the real-order formula for it instead of
    // reading as a false 0% ACOS.
    const hasSpRow = adSalesRangeBySku.has(sku) || adSpendRangeBySku.has(sku) || mappedAdSpendRange.has(sku);
    // Day units aren't tracked per-SKU above (only the overall total) — derive
    // them with the same IST-day filter, scoped to this one SKU.
    products.set(sku, {
      platform: "Amazon",
      sku,
      name: resolveProductName(nameBySku.get(sku), sku) || nameBySku.get(sku) || sku,
      price: priceBySku.get(sku) || 0,
      day: {
        spend: daySpend,
        units: 0,
        revenue: 0,
        // adOrders (Sponsored Products' own "7 Day Total Orders") is gated behind the same hasSpRow
        // check as adAttributedSpend/Sales below, not set unconditionally: computeAcos's Amazon
        // branch (adAttributedSales !== undefined) already short-circuits before ever inspecting
        // adOrders whenever hasSpRow is true, so this only matters for an SB/SD-only SKU (no SP
        // row) — there it MUST stay undefined so computeAcos falls through to its real-revenue
        // fallback, not a false adOrders=0-driven blank.
        ...(hasSpRow ? { adAttributedSpend: (adSpendDayBySku.get(sku) || 0) + (mappedAdSpendDay.get(sku) || 0), adAttributedSales: (adSalesDayBySku.get(sku) || 0) + (mappedAdSalesDay.get(sku) || 0), adOrders: adOrdersDayBySku.get(sku) || 0 } : {}),
      },
      range: {
        spend: rangeSpend,
        units: rangeUnits,
        revenue: revenueBySku.get(sku) || 0,
        ...(hasSpRow ? { adAttributedSpend: (adSpendRangeBySku.get(sku) || 0) + (mappedAdSpendRange.get(sku) || 0), adAttributedSales: (adSalesRangeBySku.get(sku) || 0) + (mappedAdSalesRange.get(sku) || 0), adOrders: adOrdersRangeBySku.get(sku) || 0 } : {}),
      },
    });
  });
  // Fill in day units/revenue per SKU (separate pass — keeps the loop above simple).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => {
    if (!r.sku || isCancelledOrder(r) || !isStandardOrderId(r.amazon_order_id)) return;
    const ts = Date.parse(String(r.purchase_datetime || ""));
    if (!(Number.isFinite(ts) && ts >= dayGte && ts < dayLt)) return;
    const p = products.get(r.sku);
    if (!p) return;
    const qty = num(r.quantity);
    p.day.units += qty;
    // item-price is already that line's full total — never multiply by qty (see revenueBySku above).
    p.day.revenue = (p.day.revenue || 0) + num(r.item_price);
  });

  const campaigns: CampaignSpendRow[] = [...campaignSpendByDay.entries()]
    .filter(([, spend]) => spend > 0)
    .map(([campaign, spend]) => ({ platform: "Amazon" as const, campaign, spend }));

  const reportDates = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [...spRows, ...sbRows, ...sdRows].forEach((r: any) => { if (r.report_date) reportDates.add(r.report_date); });

  // Raw "Amazon Spend" sheet (9 Dec 2026): every line the totals above count, so Σ sheet = Amazon spend.
  const spendSheet = amazonSpendSheetRows(spRows, sbRows, sdRows, (r) => !isSplitCoveredCampaignRow(r, splitDays), dedupeDailyAmAdsRows(dailyAdRows).rows);

  return { products, overallDay, overallRange, campaigns, unmappedSpend, unmappedSales, unmappedSpendDay, unmappedCampaigns, campaignsMissingOnEndDate, reportDates, spRows, spRowsRaw, spendSheet, orderRows, revenueRangeBySku: revenueBySku };
}

// Amazon's current live listing price, straight off barm_amazon_price_listing (scripts/
// price_listing_tables.sql) — used ONLY as computeAcos's new listingPrice argument for the
// zero-Total-Ad-Orders ACOS gate (see computeAcos's own comment). Kept as its own fetch/map,
// separate from fetchAmazonProducts's own priceBySku (which drives ProductRow.price, the display
// Price column, and can in principle be overridden by a merge/seed step before it reaches a
// computeAcos call site) — a listing-table miss here must fall back to whatever `price` argument
// the caller already has, not silently read as 0.
export async function fetchAmazonListingPriceMap(): Promise<Map<string, number>> {
  const rows = await fetchAllRows("barm_amazon_price_listing", (q) => q);
  const map = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (rows as any[]).forEach((r) => { if (r.seller_sku && num(r.price) > 0) map.set(r.seller_sku, num(r.price)); });
  return map;
}

// ── Flipkart ─────────────────────────────────────────────────────────────────
// A Flipkart order row's own real revenue for the window, with a fallback for when the uploaded
// order report has no Invoice Amount at all: some Flipkart "Orders" exports are a logistics/
// returns-style report (delivery SLAs, dispatch dates, cancellation reasons) with no price/amount
// column under any name, rather than the report type this was designed against — confirmed directly
// against Supabase, not a parsing bug (raw genuinely has no such field on those rows). Mirrors the
// existing Meesho exception's pattern (see fetchMeeshoProducts below / this file's Notes-sheet
// comment): real order-report data wins when present, a live/current listing-table price fills the
// gap only for what it doesn't have. Exported as its own pure function — both call sites below run
// through it so they can't drift, and it's directly unit-testable without a live Supabase fetch.
export function flipkartRowRevenue(rawInvoiceAmount: number, quantity: number, listingPrice: number | undefined): number {
  if (rawInvoiceAmount > 0) return rawInvoiceAmount;
  return quantity * (listingPrice && listingPrice > 0 ? listingPrice : 0);
}
export async function fetchFlipkartProducts(
  range: { start: string; end: string },
  endDate: string,
  // Current live selling price per SKU (barm_flipkart_listings — the same map fetched by
  // fetchFlipkartListingPriceMap below, which also builds computeAcos's new listingPrice
  // argument), reused here ONLY as flipkartRowRevenue's fallback for a row with no real Invoice
  // Amount — never touches this function's own `price` variable (still real-invoice-average first,
  // falling through to priceBySku/priceListBySku/aspAcc exactly as before), which stays the
  // separate, existing "display Price" concern. Defaults to an empty map (not required) so an
  // existing caller that doesn't have this map handy (e.g. the Daily Ad Spend Insights page) still
  // compiles and behaves exactly as before — an empty map's .get() is always undefined, same as
  // the fallback never firing.
  flipkartListingPriceMap: Map<string, number> = new Map()
): Promise<{
  products: Map<string, ProductRow>;
  overallDay: SalesAgg;
  overallRange: SalesAgg;
  campaigns: CampaignSpendRow[];
  reportDates: Set<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fsnRows: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows: any[];
  revenueRangeBySku: Map<string, number>;
}> {
  const [fsnRows, orderRowsRaw, earnRows, listingRows, priceListRows] = await Promise.all([
    fetchAllRows("barm_flipkart_fsn_report", (q) => q.gte("report_date", range.start).lte("report_date", endDate)),
    fetchDailyFlipkartOrders(range, endDate),
    fetchAllRows("barm_flipkart_earn_more", (q) => q.gte("order_date", range.start).lte("order_date", endDate)).catch(() => []),
    fetchAllRows("barm_flipkart_listings", (q) => q).catch(() => []),
    // flipkart_price_list (scripts/flipkart_price_list_table.sql) holds the
    // seller's own manual master-price-list workbook, filtered to the
    // Flipkart-tagged rows — a fallback below barm_flipkart_listings (which
    // stays authoritative when Flipkart's own official Listings export has
    // been uploaded) for a SKU neither that table nor real orders cover yet.
    // Wrapped in .catch(() => []) like the tables above: if this table
    // hasn't been created yet, Flipkart just falls through to the existing
    // Earn More ASP fallback rather than breaking the report.
    fetchAllRows("flipkart_price_list", (q) => q).catch(() => []),
  ]);

  // Same dedup key the Flipkart Historical Analysis Report uses, for rows
  // already sitting in Supabase from an earlier upload of an overlapping file.
  const seen = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orderRows = (orderRowsRaw as any[]).filter((r) => {
    const key = `${r.order_item_id}|${r.order_item_status}|${r.quantity}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const priceBySku = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listingRows.forEach((r: any) => { if (r.seller_sku_id && num(r.selling_price) > 0) priceBySku.set(r.seller_sku_id, num(r.selling_price)); });
  const priceListBySku = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  priceListRows.forEach((r: any) => { if (r.sku_id && num(r.price) > 0) priceListBySku.set(r.sku_id, num(r.price)); });
  // Fall back to the window's realised average selling price where there's no
  // listing row, so ACOS still has a denominator.
  const aspAcc = new Map<string, { amount: number; units: number }>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  earnRows.forEach((r: any) => {
    if (!r.sku_id) return;
    const a = aspAcc.get(r.sku_id) || { amount: 0, units: 0 };
    a.amount += num(r.final_sale_amount);
    a.units += num(r.final_sale_units) || num(r.gross_units);
    aspAcc.set(r.sku_id, a);
  });

  const nameBySku = new Map<string, string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fsnRows.forEach((r: any) => { if (r.sku_id && r.product_name && !nameBySku.has(r.sku_id)) nameBySku.set(r.sku_id, r.product_name); });
  orderRows.forEach((r) => { if (r.sku && r.product_title && !nameBySku.has(r.sku)) nameBySku.set(r.sku, r.product_title); });

  const spendBySku = new Map<string, WindowAgg>();
  const spendBySkuDay = new Map<string, number>();
  const campaignSpendDay = new Map<string, number>();
  const ensureSpend = (sku: string): WindowAgg => {
    let a = spendBySku.get(sku);
    if (!a) { a = emptyAgg(); spendBySku.set(sku, a); }
    return a;
  };
  // Summary sheet's "Ad Sales" column for Flipkart, per the seller's explicit request: the ads
  // export's own "Total Revenue" figure (fsnRows.total_revenue) — the ad platform's own reported
  // revenue, not the real per-order revenue used for Total Sales (see revenueBySku below).
  const adSalesRangeBySku = new Map<string, number>();
  const adSalesDayBySku = new Map<string, number>();
  // SKU Wise Report's "Total Ad Orders" column: Flipkart's own ads-export ad-attributed unit
  // count — direct_units_sold + indirect_units_sold, already stored per-row on
  // barm_flipkart_fsn_report but never read anywhere in this function before. Always defined
  // (never gated like Amazon's adOrders above) since Flipkart's WindowAgg always sets adSales too,
  // which computeAcos's adSalesFigure ternary already prefers over adOrders unconditionally — this
  // is purely a display figure here, inert for ACOS.
  const adOrdersRangeBySku = new Map<string, number>();
  const adOrdersDayBySku = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fsnRows.forEach((r: any) => {
    if (!r.sku_id) return;
    const spend = num(r.ad_spend);
    ensureSpend(r.sku_id).spend += spend;
    const adSales = num(r.total_revenue);
    const adOrders = num(r.direct_units_sold) + num(r.indirect_units_sold);
    adSalesRangeBySku.set(r.sku_id, (adSalesRangeBySku.get(r.sku_id) || 0) + adSales);
    adOrdersRangeBySku.set(r.sku_id, (adOrdersRangeBySku.get(r.sku_id) || 0) + adOrders);
    if (r.report_date === endDate) {
      spendBySkuDay.set(r.sku_id, (spendBySkuDay.get(r.sku_id) || 0) + spend);
      if (spend > 0) campaignSpendDay.set(r.campaign_name || "", (campaignSpendDay.get(r.campaign_name || "") || 0) + spend);
      adSalesDayBySku.set(r.sku_id, (adSalesDayBySku.get(r.sku_id) || 0) + adSales);
      adOrdersDayBySku.set(r.sku_id, (adOrdersDayBySku.get(r.sku_id) || 0) + adOrders);
    }
  });

  const unitsBySku = new Map<string, WindowAgg>();
  const ensureUnits = (sku: string): WindowAgg => {
    let a = unitsBySku.get(sku);
    if (!a) { a = emptyAgg(); unitsBySku.set(sku, a); }
    return a;
  };
  const overallDay = emptySales();
  const overallRange = emptySales();
  // Real per-unit price each SKU actually sold for this window, straight from its own
  // Invoice Amount rows — the seller's explicit preference over the static
  // barm_flipkart_listings snapshot below, which goes stale between re-uploads (found via
  // Chewy tube green- Pack of 2: listed ₹345 in barm_flipkart_listings vs a real ₹351
  // Invoice Amount on every one of its orders this window). Used as the primary Flipkart
  // price source; the listing price / Earn More average only fill in for a SKU with no
  // real (non-cancelled) orders in this window.
  const invoiceAcc = new Map<string, { amount: number; units: number }>();
  // Overall Sales Value / Total Sales revenue, WITH the barm_flipkart_listings fallback (see
  // flipkartRowRevenue above) for a row whose order report has no Invoice Amount at all — kept as
  // its own accumulator, separate from invoiceAcc just above/below, which must stay real-Invoice-
  // Amount-only: invoiceAcc alone drives this SKU's own display Price a few lines down, and that
  // must not absorb this per-row fallback (only Overall Sales Value/Total Sales should) per the
  // seller's explicit instruction that this fallback stay scoped to the Value/revenue figures.
  const rangeRevenueBySku = new Map<string, number>();
  const rangeRevenueEstBySku = new Map<string, number>();
  orderRows.forEach((r) => {
    const qty = num(r.quantity);
    // Overall sales QTS/Value: a straight SUM of the Order report's own
    // Quantity/Invoice Amount columns for the window — unrelated to ad data
    // or the separate Earn More report, and with no status filter (matches
    // the seller's own manual workbook, which SUMs every order status as-is).
    // Invoice Amount isn't a structured column on barm_flipkart_order_report
    // (see FlipkartOrderRow in flipkartReportUpload.ts) — every original
    // column from the upload survives in this row's own `raw` JSONB, so it's
    // read from there instead.
    const invoiceAmount = num((r as { raw?: Record<string, unknown> }).raw?.["Invoice Amount"]);
    // See flipkartRowRevenue's own comment — falls back to qty x this row's SKU's current
    // barm_flipkart_listings price only when this row itself has no real Invoice Amount.
    const revenueAmount = flipkartRowRevenue(invoiceAmount, qty, flipkartListingPriceMap.get(r.sku || ""));
    overallRange.units += qty;
    overallRange.value += revenueAmount;
    if (r.order_date === endDate) {
      overallDay.units += qty;
      overallDay.value += revenueAmount;
    }

    // Per-SKU Orders (feeds the Ad spend report's per-product Orders/CPC/ACOS
    // columns) stays scoped to real, non-cancelled sales — a different
    // question from the Overall sales total above.
    if (!r.sku) return;
    const status = String(r.order_item_status || "").toUpperCase();
    if (status.startsWith("CANCEL")) return;
    ensureUnits(r.sku).units += qty;
    if (qty > 0 && invoiceAmount > 0) {
      const acc = invoiceAcc.get(r.sku) || { amount: 0, units: 0 };
      acc.amount += invoiceAmount;
      acc.units += qty;
      invoiceAcc.set(r.sku, acc);
    }
    if (qty > 0 && revenueAmount > 0) {
      rangeRevenueBySku.set(r.sku, (rangeRevenueBySku.get(r.sku) || 0) + revenueAmount);
      // No Invoice Amount on this line: its revenue is listing price x qty, an estimate (TACOS basis).
      if (invoiceAmount <= 0) rangeRevenueEstBySku.set(r.sku, (rangeRevenueEstBySku.get(r.sku) || 0) + revenueAmount);
    }
  });

  const skus = new Set<string>([...spendBySku.keys(), ...unitsBySku.keys(), ...priceBySku.keys()].filter(Boolean));
  const products = new Map<string, ProductRow>();
  skus.forEach((sku) => {
    const inv = invoiceAcc.get(sku);
    let price = inv && inv.units > 0 ? inv.amount / inv.units : 0;
    if (price <= 0) price = priceBySku.get(sku) || 0;
    if (price <= 0) price = priceListBySku.get(sku) || 0;
    if (price <= 0) {
      const a = aspAcc.get(sku);
      if (a && a.units > 0) price = a.amount / a.units;
    }
    products.set(sku, {
      platform: "Flipkart",
      sku,
      name: resolveProductName(nameBySku.get(sku), sku) || nameBySku.get(sku) || sku,
      price,
      day: { spend: spendBySkuDay.get(sku) || 0, units: 0, revenue: 0, adSales: adSalesDayBySku.get(sku) || 0, adOrders: adOrdersDayBySku.get(sku) || 0 },
      range: { spend: spendBySku.get(sku)?.spend || 0, units: unitsBySku.get(sku)?.units || 0, revenue: rangeRevenueBySku.get(sku) || 0, revenueEstimated: rangeRevenueEstBySku.get(sku) || 0, adSales: adSalesRangeBySku.get(sku) || 0, adOrders: adOrdersRangeBySku.get(sku) || 0 },
    });
  });
  orderRows.forEach((r) => {
    if (!r.sku || r.order_date !== endDate) return;
    const status = String(r.order_item_status || "").toUpperCase();
    if (status.startsWith("CANCEL")) return;
    const p = products.get(r.sku);
    if (!p) return;
    const qty = num(r.quantity);
    p.day.units += qty;
    // Same Invoice-Amount-missing fallback as the range window above (see flipkartRowRevenue).
    const invoiceAmount = num((r as { raw?: Record<string, unknown> }).raw?.["Invoice Amount"]);
    const dayRevenue = flipkartRowRevenue(invoiceAmount, qty, flipkartListingPriceMap.get(r.sku));
    p.day.revenue = (p.day.revenue || 0) + dayRevenue;
    if (invoiceAmount <= 0 && dayRevenue > 0) p.day.revenueEstimated = (p.day.revenueEstimated || 0) + dayRevenue;
  });

  const campaigns: CampaignSpendRow[] = [...campaignSpendDay.entries()]
    .filter(([, spend]) => spend > 0)
    .map(([campaign, spend]) => ({ platform: "Flipkart" as const, campaign, spend }));

  const reportDates = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fsnRows.forEach((r: any) => { if (r.report_date) reportDates.add(r.report_date); });

  // SKU Wise Report's "Total Sales" per the seller's explicit request: real per-order revenue
  // (with the barm_flipkart_listings fallback above) instead of flat Price x range units —
  // rangeRevenueBySku already sums exactly this across each SKU's own non-cancelled order rows in
  // this window, reused directly here rather than re-summing orderRows.
  const revenueRangeBySku = rangeRevenueBySku;
  return { products, overallDay, overallRange, campaigns, reportDates, fsnRows, orderRows, revenueRangeBySku };
}

// Flipkart's current live listing price, straight off barm_flipkart_listings (scripts/
// price_listing_tables.sql) — used both as computeAcos's new listingPrice argument (the zero-Total-
// Ad-Orders ACOS gate, see computeAcos's own comment) and as fetchFlipkartProducts's own Invoice-
// Amount-missing revenue fallback (see flipkartRowRevenue above). Kept as its own fetch/map for the
// same reason as fetchAmazonListingPriceMap: a miss here must fall back to whatever the caller
// already has (computeAcos's `price` argument, or 0 for flipkartRowRevenue), not read as 0 outright.
export async function fetchFlipkartListingPriceMap(): Promise<Map<string, number>> {
  const rows = await fetchAllRows("barm_flipkart_listings", (q) => q);
  const map = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (rows as any[]).forEach((r) => { if (r.seller_sku_id && num(r.selling_price) > 0) map.set(r.seller_sku_id, num(r.selling_price)); });
  return map;
}

// ── Meesho ───────────────────────────────────────────────────────────────────
// barm_daily_ms_barm_ads is filled by the combined upload (combinedAdSpendUpload.ts) from the
// seller's own hand-assembled workbook column names (see that file's header
// comment), and so is barm_daily_ms_barm_orders (see fetchMeeshoDailyOrderRows). A
// failed fetch doesn't take down the Amazon/Flipkart report, but it is never
// passed off as "no Meesho data" either: each failure is kept in loadErrors and
// shown on the Summary, the Meesho sheets, Notes, the dashboard and the email.
/**
 * The range's Meesho order rows for the raw "Meesho (B Arm) orders" sheet, which dumps each row's `raw`
 * (rawRowsToSheet). The source row is kept; a merged row whose raw is empty gets its flat fields instead.
 * Until 9 Dec 2026 `raw` was stripped here, so the sheet read "(no data in range)" while its leaderboard
 * listed 140 units (8 Dec workbook).
 */
export function meeshoRawSheetRows<T extends { raw?: Record<string, unknown> | null }>(rows: T[]): (T & { raw: Record<string, unknown> })[] {
  return rows.map((r) => {
    if (r.raw && typeof r.raw === "object" && Object.keys(r.raw).length) return r as T & { raw: Record<string, unknown> };
    const { raw: _raw, ...flat } = r as T & Record<string, unknown>;
    return { ...r, raw: flat as Record<string, unknown> };
  });
}

export async function fetchMeeshoProducts(
  range: { start: string; end: string },
  endDate: string
): Promise<{
  products: Map<string, ProductRow>;
  overallDay: SalesAgg;
  overallRange: SalesAgg;
  campaigns: CampaignSpendRow[];
  reportDates: Set<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adsRows: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows: any[];
  revenueRangeBySku: Map<string, number>;
  loadErrors: string[];
}> {
  const loadErrors: string[] = [];
  const loadFailed = (table: string) => (e: unknown): never[] => {
    loadErrors.push(`${table}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  };
  const [adsRows, allOrderRows] = await Promise.all([
    // barm_meesho_ads was dropped (29 Sep 2026); barm_daily_ms_barm_ads is the
    // combined upload's "MS BARM ads" copy with the same columns and rows.
    fetchAllRows("barm_daily_ms_barm_ads", (q) => q.gte("report_date", range.start).lte("report_date", endDate)).catch(loadFailed("barm_daily_ms_barm_ads")),
    // Meesho orders (9 Dec 2026): the same merged order history the Weekly and Historical reports read
    // (meesho_barm_ord + the daily upload's barm_daily_ms_barm_orders, one row per Sub Order No, latest
    // load wins, a cancellation in any copy sticks — meeshoBarmOrd.ts). The daily upload still fills
    // the recent days, as the seller chose on 30 Sep 2026; the merge only stops the two from disagreeing.
    fetchMeeshoOrderRows().catch(loadFailed("meesho_barm_ord + barm_daily_ms_barm_orders")),
  ]);
  const isCancelled = (status: unknown) => isMeeshoCancelled(status);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orderRows: any[] = meeshoRawSheetRows((allOrderRows as MeeshoOrderRow[])
    .filter((r) => r.order_date && r.order_date >= range.start && r.order_date <= endDate));

  const nameBySku = new Map<string, string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => { if (r.sku && r.product_name && !nameBySku.has(r.sku)) nameBySku.set(r.sku, r.product_name); });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adsRows.forEach((r: any) => { if (r.sku && r.product_name && !nameBySku.has(r.sku)) nameBySku.set(r.sku, r.product_name); });

  // Price (9 Dec 2026): the ONE Meesho price rule shared with the Weekly and Historical reports
  // (meeshoPriceRules.ts) — the range window's quantity-weighted Supplier Listed Price of non-cancelled
  // orders, else the latest earlier order's listed price. The scraped meesho_price_marketing price is no
  // longer used: last updated 3 Sep 2026 and 10–36% above the actual December order prices.
  const priceOf = buildMeeshoPriceIndex((allOrderRows as MeeshoOrderRow[]).map((r) => ({
    sku: r.sku, order_date: r.order_date, quantity: r.quantity, supplier_listed_price: r.supplier_listed_price, cancelled: isMeeshoCancelled(r.order_status),
  })));
  const priceBySku = new Map<string, number>();
  const priceFor = (sku: string) => {
    if (!priceBySku.has(sku)) priceBySku.set(sku, priceOf(sku, range.start, endDate).price);
    return priceBySku.get(sku) || 0;
  };

  const spendBySku = new Map<string, WindowAgg>();
  const spendBySkuDay = new Map<string, number>();
  const campaignSpendDay = new Map<string, number>();
  const ensureSpend = (sku: string): WindowAgg => {
    let a = spendBySku.get(sku);
    if (!a) { a = emptyAgg(); spendBySku.set(sku, a); }
    return a;
  };
  // Summary sheet's "Ad Sales" column for Meesho, per the seller's explicit request: "Orders by
  // ad" straight off Meesho's own ad report (its export has no ₹ sales figure the way Amazon's
  // does), multiplied by price when the Summary sheet is built below.
  const adOrdersRangeBySku = new Map<string, number>();
  const adOrdersDayBySku = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adsRows.forEach((r: any) => {
    if (!r.sku) return;
    const spend = num(r.spend);
    ensureSpend(r.sku).spend += spend;
    const adOrders = num(r.orders_by_ad);
    adOrdersRangeBySku.set(r.sku, (adOrdersRangeBySku.get(r.sku) || 0) + adOrders);
    if (r.report_date === endDate) {
      spendBySkuDay.set(r.sku, (spendBySkuDay.get(r.sku) || 0) + spend);
      if (spend > 0) campaignSpendDay.set(r.campaign_name || "", (campaignSpendDay.get(r.campaign_name || "") || 0) + spend);
      adOrdersDayBySku.set(r.sku, (adOrdersDayBySku.get(r.sku) || 0) + adOrders);
    }
  });

  const unitsBySku = new Map<string, WindowAgg>();
  const ensureUnits = (sku: string): WindowAgg => {
    let a = unitsBySku.get(sku);
    if (!a) { a = emptyAgg(); unitsBySku.set(sku, a); }
    return a;
  };
  // SKU Wise Report's "Total Sales" per the seller's explicit request: real per-order revenue
  // instead of flat Price x range units — see the Amazon/Flipkart fetch functions' matching
  // comment. Scoped to the same non-cancelled rows as unitsBySku just below.
  const revenueBySku = new Map<string, number>();
  const overallDay = emptySales();
  const overallRange = emptySales();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => {
    const qty = num(r.quantity);
    // Order Value (feeds Overall Sales QTS/Value below and revenueBySku, the
    // SKU Wise Report's "Total Sales" column) — per the seller's explicit,
    // later instruction: Quantity x this row's own "Supplier Listed Price
    // (Incl. GST + Commission)" ONLY. Deliberately NOT priceBySku (which
    // still prefers meesho_price_marketing's live price, falling back to
    // orderPriceOf's discounted-then-listed precedence) and NOT Supplier
    // Discounted Price — the seller confirmed Listed Price is the direct,
    // primary source for this one calculation, full stop, superseding the
    // earlier "prefer the live scraped price" rule that priceBySku still
    // implements for other uses below (the display "Price" column and the
    // ACOS CPC/Price fallback both still use priceBySku/meesho_price_marketing
    // as before — only this Order Value figure changed).
    const price = num(r.supplier_listed_price);
    const value = price * qty;
    overallRange.units += qty;
    overallRange.value += value;
    if (r.order_date === endDate) {
      overallDay.units += qty;
      overallDay.value += value;
    }

    // Per-SKU Orders (feeds the Ad spend report's per-product columns) stays
    // scoped to real, non-cancelled sales — a different question from the
    // Overall sales total above.
    if (!r.sku || isCancelled(r.order_status)) return;
    ensureUnits(r.sku).units += qty;
    revenueBySku.set(r.sku, (revenueBySku.get(r.sku) || 0) + value);
  });

  const skus = new Set<string>([...spendBySku.keys(), ...unitsBySku.keys()].filter(Boolean));
  const products = new Map<string, ProductRow>();
  skus.forEach((sku) => {
    products.set(sku, {
      platform: "Meesho",
      sku,
      name: resolveProductName(nameBySku.get(sku), sku) || nameBySku.get(sku) || sku,
      price: priceFor(sku),
      day: { spend: spendBySkuDay.get(sku) || 0, units: 0, revenue: 0, adOrders: adOrdersDayBySku.get(sku) || 0 },
      // revenue: real per-order Quantity x Supplier Listed Price (revenueBySku, same raw source as
      // the Order Value fix above) — per the seller's later, confirmed instruction that Meesho's
      // Total Sales (Summary/Ad spend report/SKU Wise Report) must match raw data too, not stay on
      // the flat Price(meesho_price_marketing) x Orders estimate this used to fall back to. The
      // display "Price" column (priceBySku above) and the ACOS CPC/Price fallback are unaffected —
      // both still read meesho_price_marketing as before; only Total Sales changed.
      range: { spend: spendBySku.get(sku)?.spend || 0, units: unitsBySku.get(sku)?.units || 0, revenue: revenueBySku.get(sku) || 0, adOrders: adOrdersRangeBySku.get(sku) || 0 },
    });
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  orderRows.forEach((r: any) => {
    if (!r.sku || r.order_date !== endDate || isCancelled(r.order_status)) return;
    const p = products.get(r.sku);
    if (!p) return;
    p.day.units += num(r.quantity);
    p.day.revenue = (p.day.revenue || 0) + num(r.quantity) * num(r.supplier_listed_price);
  });

  const campaigns: CampaignSpendRow[] = [...campaignSpendDay.entries()]
    .filter(([, spend]) => spend > 0)
    .map(([campaign, spend]) => ({ platform: "Meesho" as const, campaign, spend }));

  const reportDates = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adsRows.forEach((r: any) => { if (r.report_date) reportDates.add(r.report_date); });

  return { products, overallDay, overallRange, campaigns, reportDates, adsRows, orderRows, revenueRangeBySku: revenueBySku, loadErrors };
}

// ── Social Media (Meta Ads) ──────────────────────────────────────────────────
// Lightweight add-on, NOT a full `Platform` — Meta ad spend only feeds one
// extra Summary-sheet row (see the "Social Media" row built in
// buildAdSpendReportWorkbook below), not its own Ad spend report / SKU Wise
// Report / Ad Status Report / Action Sheet / Low Spend Campaigns entries —
// there's exactly one product running Meta ads today and no per-SKU campaign
// breakdown the way the three real platforms above have, so those sheets
// don't have anything meaningful to add for it (per the seller's own choice).
//
// Every uploaded row (see socialMediaReportUpload.ts) carries its own
// [report_start, report_end] window rather than a single report_date, since
// Meta's own export can be either a single day or a multi-day range — and in
// practice the same campaign can end up with BOTH a daily row (today's
// export) and a wider row covering the whole trailing week for the very same
// days (a "last 7 days" export pulled separately), which must never both be
// summed for the same campaign or the range total would double-count. So the
// range total is resolved per campaign: a row whose window exactly matches
// [range.start, endDate] is that campaign's authoritative whole-window total
// and wins outright over any narrower row for the same campaign (which is
// necessarily a subset of it); only when no such row exists does it fall
// back to summing whatever narrower (typically daily) rows that campaign has
// inside the window. The single reporting day's own figure only ever comes
// from a literal daily row for that exact date — a range row can't tell us
// one day's specific share of its total.
//
// Google Ads spend (barm_daily_google_ad_spend, see googleAdSpendRules.ts) is stored the same way
// — one row per [report_start, report_end] window and campaign — so it goes through this same
// day/range resolution, via fetchWindowedAdSpend.
async function fetchSocialMediaAdSpend(
  range: { start: string; end: string },
  endDate: string
): Promise<WindowedAdSpend> {
  // fullWindowOnly: once a whole-window (7-day) Meta export is on file, a campaign without a row in
  // it has no range spend — its daily rows are not summed in its place (same as the Edge Function).
  return fetchWindowedAdSpend("barm_daily_social_media", range, endDate, { fullWindowOnly: true });
}

// Meta campaign name → the Amazon product (master Product Name) it promotes. Meta's export has no
// SKU/product column, so the campaign name is the only link; first match wins. Several campaigns
// for the same product (e.g. a new dated campaign replacing an old one) land on one Summary row.
// A campaign matching none of these still gets its own row, under its campaign name, with no price.
const SOCIAL_MEDIA_CAMPAIGN_PRODUCTS: { match: RegExp; product: string }[] = [
  { match: /peak\s*flow/i, product: "Sonmol Peak Flow meter (without BLE)" },
  { match: /insemin/i, product: "Insemination kit (Pack of 5)" },
  // Pack-size split (24 Nov 2026): a postpartum campaign/ad naming "6 pcs" or "10 pcs" lands on that
  // kit. These two must stay before the generic postpartum rule (no pack size → the 10 pcs kit).
  { match: /post\s*pa.*(?:^|[^0-9])6\s*-?\s*(?:pcs|pc|pieces|piece)\b/i, product: "Postpartum Recovery Essentials care kit (6 pcs kit)" },
  { match: /post\s*pa.*(?:^|[^0-9])10\s*-?\s*(?:pcs|pc|pieces|piece)\b/i, product: "Postpartum Recovery Essentials care kit (10 pcs kit)" },
  { match: /post\s*pa/i, product: "Postpartum Recovery Essentials care kit (10 pcs kit)" },
];

// Google Ads campaign -> product (26 Nov 2026, seller's request: Google shown like Meta, product ->
// campaign rows -> product total). The same rules are applied to the product titles of Google Ads-click
// Shopify orders, so a product's sales land under the product its campaigns advertise.
const GOOGLE_CAMPAIGN_PRODUCTS: { match: RegExp; product: string }[] = [
  ...SOCIAL_MEDIA_CAMPAIGN_PRODUCTS,
  { match: /\bv\.?\s?d\b|dilator/i, product: "Vaginal Dilator" },
  { match: /lacto/i, product: "Lacto Spark lactate meter" },
];
function googleProductFor(name: string): string {
  const clean = name.replace(/\s+/g, " ").trim();
  return GOOGLE_CAMPAIGN_PRODUCTS.find((m) => m.match.test(clean))?.product ?? clean;
}

/** Product of a saved Meta row — an ad row ("<campaign> :: <ad>") is matched on its campaign part. */
function socialMediaProductFor(campaign: string): string {
  const campaignPart = metaCampaignPart(campaign);
  return SOCIAL_MEDIA_CAMPAIGN_PRODUCTS.find((m) => m.match.test(campaignPart))?.product ?? campaignPart;
}

/** Where a Meta ad's sales come from in the per-ad rows: Meta's own reported purchase value (the
 *  uploaded "Purchases conversion value" column). Must match the generate-ad-spend-report Edge Function. */
export const META_AD_SALES_SOURCE: "meta_reported" | "shopify" = "meta_reported";

interface WindowedCampaign {
  name: string;
  daySpend: number;
  rangeSpend: number;
  /** Ad names from a campaign-level row's raw "Ad name" (";"-separated), only for rows with spend. */
  adNames: string[];
  /** Meta-reported purchase value / purchases summed over the window's rows; null = not in the export. */
  dayMetaValue: number | null;
  rangeMetaValue: number | null;
  dayMetaPurchases: number | null;
  rangeMetaPurchases: number | null;
}

interface WindowedAdSpend {
  daySpend: number;
  rangeSpend: number;
  /** Same day/range resolution as the totals, split per campaign (spelling of the first row seen). */
  campaigns: WindowedCampaign[];
}

async function fetchWindowedAdSpend(
  table: string,
  range: { start: string; end: string },
  endDate: string,
  opts: { fullWindowOnly?: boolean } = {}
): Promise<WindowedAdSpend> {
  const rows = (await fetchAllRows(
    table,
    (q) => q.lte("report_start", endDate).gte("report_end", range.start)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ).catch(() => [])) as any[];

  // Same campaign matched ignoring case/spacing (same rule as the upload, socialMediaRules.ts),
  // so "Camp A" daily rows and a "camp a" whole-window row are never both summed.
  const campaignKey = (r: { campaign_name?: string }) => String(r.campaign_name || "").replace(/\s+/g, " ").trim().toLowerCase();
  const campaigns = new Map<string, WindowedCampaign>();
  const campaignFor = (r: { campaign_name?: string }) => {
    const key = campaignKey(r);
    const hit = campaigns.get(key) ?? {
      name: String(r.campaign_name || "").replace(/\s+/g, " ").trim(), daySpend: 0, rangeSpend: 0, adNames: [],
      dayMetaValue: null, rangeMetaValue: null, dayMetaPurchases: null, rangeMetaPurchases: null,
    };
    campaigns.set(key, hit);
    return hit;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adNamesOf = (r: any) => String(r.raw?.["Ad name"] ?? "").split(";").map((a) => a.replace(/\s+/g, " ").trim()).filter(Boolean);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawNum = (r: any, col: string): number | null => (r.raw && col in r.raw ? num(r.raw[col]) : null);
  const addNum = (a: number | null, b: number | null) => (a == null && b == null ? null : (a ?? 0) + (b ?? 0));

  rows
    .filter((r) => r.report_start === endDate && r.report_end === endDate)
    .forEach((r) => {
      const c = campaignFor(r);
      c.daySpend += num(r.spend);
      c.dayMetaValue = addNum(c.dayMetaValue, rawNum(r, "Meta purchase value"));
      c.dayMetaPurchases = addNum(c.dayMetaPurchases, rawNum(r, "Meta purchases"));
      if (num(r.spend) > 0) adNamesOf(r).forEach((a) => { if (!c.adNames.includes(a)) c.adNames.push(a); });
    });

  const byCampaign = new Map<string, typeof rows>();
  rows
    .filter((r) => r.report_start >= range.start && r.report_end <= endDate) // fully inside the window only
    .forEach((r) => {
      const key = campaignKey(r);
      const list = byCampaign.get(key) ?? [];
      list.push(r);
      byCampaign.set(key, list);
    });
  const hasFullWindowExport = !!opts.fullWindowOnly && rows.some((r) => r.report_start === range.start && r.report_end === endDate);
  byCampaign.forEach((campaignRows) => {
    const wideRows = campaignRows.filter((r) => r.report_start === range.start && r.report_end === endDate);
    if (hasFullWindowExport && !wideRows.length) return;
    const used = wideRows.length ? wideRows : campaignRows;
    const c = campaignFor(campaignRows[0]);
    c.rangeSpend += used.reduce((s, r) => s + num(r.spend), 0);
    used.forEach((r) => {
      c.rangeMetaValue = addNum(c.rangeMetaValue, rawNum(r, "Meta purchase value"));
      c.rangeMetaPurchases = addNum(c.rangeMetaPurchases, rawNum(r, "Meta purchases"));
    });
  });

  const list: WindowedCampaign[] = [...campaigns.values()]
    .map((c) => ({
      name: c.name, daySpend: round2(c.daySpend), rangeSpend: round2(c.rangeSpend), adNames: c.adNames,
      dayMetaValue: c.dayMetaValue == null ? null : round2(c.dayMetaValue),
      rangeMetaValue: c.rangeMetaValue == null ? null : round2(c.rangeMetaValue),
      dayMetaPurchases: c.dayMetaPurchases, rangeMetaPurchases: c.rangeMetaPurchases,
    }))
    .filter((c) => c.daySpend > 0 || c.rangeSpend > 0);
  return {
    daySpend: round2(list.reduce((s, c) => s + c.daySpend, 0)),
    rangeSpend: round2(list.reduce((s, c) => s + c.rangeSpend, 0)),
    campaigns: list,
  };
}

// ── Google (direct/website) orders ──────────────────────────────────────────
// Like Social Media above, a lightweight add-on, NOT a real `Platform` — this
// channel has no ad campaign export of any kind (no Spend/CPC/ACOS to show),
// only realised Orders and Sales (Quantity x Price), from the seller's own
// hand-kept "B-Arm Orders" workbook (see googleOrdersUpload.ts). Feeds one
// extra Summary-sheet row and a small Product/Quantity/Price/Sales section
// at the end of the "Ad spend report" sheet — never the SKU Wise Report, Ad
// Status Report, Action Sheet or Low Spend Campaigns, none of which have
// anything meaningful to add for a channel with no ad spend.
//
// Day + range split (fixed — this channel used to return only a single
// [range.start, range.end] total with no day/range distinction, and that
// range total was written straight into the Summary sheet's "Overall sales
// (<single day>)" column: a real SKU with 7 days of orders printed as if it
// were one day's sales, exactly the "Overall sales written as the 7-day
// range instead of the single reporting day" defect class the Ad Spend
// Report reconciliation skill already documents for the other platforms —
// Google just never got the same fix). `perProduct` stays scoped to the
// full range (unchanged) since the Ad spend report sheet's Google detail
// table is meant to list every product active across the window, not just
// today's; only the Summary sheet's own Total Orders/Total Sales (both the
// day block and the range block) and Overall Sales QTS/Value change.
//
// Shopify (24 Oct 2026, seller's approval): the website moved to Shopify, whose orders now arrive by
// webhook. Order lines = the Google card rows merged with those Shopify orders by the rules in
// googleWebsiteOrders.ts (Shopify exports and hand-typed copies of a Shopify order are left out from
// the first Shopify day; cancelled orders never count). Google Ads gets credit (Ad Sales, ACOS,
// ROAS) only for Shopify orders whose visit came from a Google Ads click.
async function fetchGoogleOrders(range: { start: string; end: string }, endDate: string): Promise<{
  perProduct: { name: string; quantity: number; price: number }[];
  // One row per (order_date, product) across the full 7-day range — for the "B Arm orders" sheet,
  // which (per the seller's later, explicit instruction) now shows Google's orders exclusively,
  // replacing the Amazon/Flipkart/Meesho merge that used to live there, spanning the full range
  // window with its own Date column rather than a single-day or a date-less range total. Kept
  // separate from `perProduct` above (still range-scoped but aggregated across every date into one
  // row per product, unchanged) since that one still feeds the Ad spend report sheet's own Google
  // detail table.
  dailyPerProduct: { name: string; date: string; quantity: number; price: number }[];
  dayUnits: number;
  dayValue: number;
  rangeUnits: number;
  rangeValue: number;
  /** Google Ads-attributed Shopify sales (line value) and order counts. */
  adDayValue: number;
  adRangeValue: number;
  adDayOrders: number;
  adRangeOrders: number;
  /** The range's Google Ads-attributed order lines (same lines as adRangeValue), for per-product sales. */
  adLines: { date: string; name: string; quantity: number; value: number; order: string | null }[];
  /** Meta Ads-attributed Shopify sales (fbclid) and order counts — see metaAdsAttributedSales. */
  metaAdDayValue: number;
  metaAdRangeValue: number;
  metaAdDayOrders: number;
  metaAdRangeOrders: number;
  /** The range's Meta-attributed Shopify orders (not cancelled), for per-product Meta sales. */
  metaAdOrders: ShopifyReportOrder[];
  /** Card rows in the range left out as Shopify duplicates (kept in the table, not counted). */
  dropped: DroppedCardRow[];
  /** Set when the Shopify orders could not be read — card rows are then used alone. */
  shopifyLoadError: string | null;
  /** First day with Shopify orders on file (null = none) — reports before it have no attribution. */
  shopifyFrom: string | null;
}> {
  const [cardRows, shopify] = await Promise.all([
    fetchAllRows("barm_daily_google_orders", (q) =>
      q.gte("order_date", range.start).lte("order_date", range.end)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ).catch(() => []) as Promise<any[]>,
    // Every real Shopify order (small), so the first Shopify day is known — see googleWebsiteOrders.ts.
    // GET: the function is read-only, and a report build must send no writes (readonly.test.ts).
    supabasePublic.rpc("barm_shopify_orders_summary", {}, { get: true }).then(
      ({ data, error }) => (error ? { orders: [] as ShopifyReportOrder[], error: error.message } : { orders: (data ?? []) as ShopifyReportOrder[], error: null }),
      (e: unknown) => ({ orders: [] as ShopifyReportOrder[], error: e instanceof Error ? e.message : String(e) })
    ),
  ]);
  const merged = mergeGoogleWebsiteOrders(cardRows, shopify.orders);
  const rows = merged.lines.filter((l) => l.date >= range.start && l.date <= range.end);
  const byProduct = new Map<string, { name: string; quantity: number; priceSum: number; priceCount: number }>();
  const byDateProduct = new Map<string, { date: string; name: string; quantity: number; priceSum: number; priceCount: number }>();
  let dayUnits = 0;
  let dayValue = 0;
  let rangeUnits = 0;
  let rangeValue = 0;
  let adDayValue = 0;
  let adRangeValue = 0;
  const adDayOrders = new Set<string>();
  const adRangeOrders = new Set<string>();
  rows.forEach((r) => {
    const name = r.name;
    // The B-Arm workbook is hand-typed: the same SKU on two lines ("10PIC KIT" 1 + "10pickit" 1)
    // must add up to one 2-unit line, not two 1-unit lines — so lines are grouped by the SKU
    // ignoring case, spaces, "-", "_" and ".", shown under the first spelling seen. Google-only rule.
    const nameKey = name.toLowerCase().replace(/[\s\-_.]+/g, "");
    const date = r.date;
    const qty = r.quantity;
    const price = r.price;
    const value = r.value;
    rangeUnits += qty;
    rangeValue += value;
    if (r.googleAds) {
      adRangeValue += value;
      if (r.order) adRangeOrders.add(r.order);
      if (r.date === endDate) {
        adDayValue += value;
        if (r.order) adDayOrders.add(r.order);
      }
    }
    const acc = byProduct.get(nameKey) || { name, quantity: 0, priceSum: 0, priceCount: 0 };
    acc.quantity += qty;
    if (price > 0) { acc.priceSum += price; acc.priceCount += 1; }
    byProduct.set(nameKey, acc);
    if (r.date === endDate) {
      dayUnits += qty;
      dayValue += value;
    }
    const dateKey = `${date}\u0000${nameKey}`;
    const dateAcc = byDateProduct.get(dateKey) || { date, name, quantity: 0, priceSum: 0, priceCount: 0 };
    dateAcc.quantity += qty;
    if (price > 0) { dateAcc.priceSum += price; dateAcc.priceCount += 1; }
    byDateProduct.set(dateKey, dateAcc);
  });
  const metaDay = metaAdsAttributedSales(shopify.orders, endDate, endDate);
  const metaRange = metaAdsAttributedSales(shopify.orders, range.start, range.end);
  const dailyPerProduct = [...byDateProduct.values()]
    .map((acc) => ({ name: acc.name, date: acc.date, quantity: acc.quantity, price: acc.priceCount ? acc.priceSum / acc.priceCount : 0 }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
  return {
    perProduct: [...byProduct.values()]
      .map((acc) => ({ name: acc.name, quantity: acc.quantity, price: acc.priceCount ? acc.priceSum / acc.priceCount : 0 }))
      .sort((a, b) => b.quantity * b.price - a.quantity * a.price),
    dailyPerProduct,
    dayUnits, dayValue: Math.round(dayValue * 100) / 100,
    rangeUnits, rangeValue: Math.round(rangeValue * 100) / 100,
    adDayValue: Math.round(adDayValue * 100) / 100,
    adRangeValue: Math.round(adRangeValue * 100) / 100,
    adDayOrders: adDayOrders.size,
    adRangeOrders: adRangeOrders.size,
    adLines: rows.filter((r) => r.googleAds).map((r) => ({ date: r.date, name: r.name, quantity: r.quantity, value: r.value, order: r.order })),
    metaAdDayValue: metaDay.value,
    metaAdRangeValue: metaRange.value,
    metaAdDayOrders: metaDay.orders,
    metaAdRangeOrders: metaRange.orders,
    metaAdOrders: shopify.orders.filter((o) => !o.is_cancelled && o.ad_channel === "meta_ads" && o.order_date >= range.start && o.order_date <= range.end),
    dropped: merged.dropped.filter((d) => d.date >= range.start && d.date <= range.end),
    shopifyLoadError: shopify.error,
    shopifyFrom: merged.shopifyFrom,
  };
}

// ── workbook ─────────────────────────────────────────────────────────────────

function styleHeader(ws: XLSX.WorkSheet, row: number, cols: number, fill: string, colStart = 0): void {
  for (let c = colStart; c < colStart + cols; c++) {
    const addr = XLSX.utils.encode_cell({ r: row, c });
    if (!ws[addr]) ws[addr] = { t: "s", v: "" };
    ws[addr].s = {
      font: { bold: true, color: { rgb: "FFFFFF" }, sz: 10 },
      fill: { fgColor: { rgb: fill } },
      alignment: { horizontal: "center", vertical: "center", wrapText: true },
    };
  }
}
function styleLabel(ws: XLSX.WorkSheet, addr: string, fill: string): void {
  if (!ws[addr]) ws[addr] = { t: "s", v: "" };
  ws[addr].s = { font: { bold: true, color: { rgb: "FFFFFF" }, sz: 11 }, fill: { fgColor: { rgb: fill } } };
}
// A thick line down the left edge of column `col` on the given rows, so the single-day block and the
// 7-day block read apart (26 Nov 2026, seller's request). Run after every other style on the sheet:
// it keeps each cell's existing style and only adds the border.
function blockDivider(ws: XLSX.WorkSheet, col: number, rows: number[]): void {
  rows.forEach((r) => {
    const addr = XLSX.utils.encode_cell({ r, c: col });
    const cell = ws[addr] ?? (ws[addr] = { t: "s", v: "" });
    cell.s = { ...(cell.s ?? {}), border: { ...(cell.s?.border ?? {}), left: { style: "thick", color: { rgb: "1F2937" } } } };
  });
}
const CURRENCY_FMT = '"₹"#,##0.00';
const PERCENT_FMT = "0.00%"; // the shared ratio format (acosTacosRules PCT_FMT)
// Every value in this workbook is written as a plain number — Excel shows it
// as a bare decimal (0.7645, 16778.91) unless a display format is set on the
// cell. Applies one to every numeric cell in the given columns, over
// [rowStart, rowEnd) — currency (₹#,##0.00) or percent (0%), matching the
// hand-built workbook's own formatting.
function applyNumberFormats(ws: XLSX.WorkSheet, rowStart: number, rowEnd: number, colFormats: Record<number, string>): void {
  for (let r = rowStart; r < rowEnd; r++) {
    for (const [colStr, fmt] of Object.entries(colFormats)) {
      const addr = XLSX.utils.encode_cell({ r, c: Number(colStr) });
      const cell = ws[addr];
      if (cell && typeof cell.v === "number") cell.z = fmt;
    }
  }
}

// Strips a ```json ... ``` fence if Gemini wrapped its answer in one — same helper as
// uploadAcosAlert.ts's extractJsonBlock, duplicated here rather than imported since that file is
// written for the browser-side upload flow (relative fetch() calls) and this one runs server-side.
function extractJsonBlock(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  return fenced ? fenced[1] : text;
}

// Direct server-side call to the Gemini API — mirrors src/app/api/gemini-insights/route.ts's
// model cascade and generationConfig exactly, but calls generativelanguage.googleapis.com
// directly instead of going through that route: this code runs inside buildAdSpendReportWorkbook,
// which has no request host to build a relative-fetch URL from (it's a plain lib function, not an
// API handler) and also runs on the unattended daily cron with no browser origin at all. Returns
// null (never throws) on any failure so a Gemini outage never breaks report generation.
async function callGeminiText(prompt: string): Promise<string | null> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  const models = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-2.0-flash"];
  for (const model of models) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 2048, temperature: 0.5, thinkingConfig: { thinkingBudget: 256 } },
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (!response.ok) continue; // 404 (retired model)/429 (rate limit)/other — try the next model
      const data = await response.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text;
    } catch {
      // Timeout or network failure on this model — try the next one.
    }
  }
  return null;
}

// Optimization suggestions (Amazon + Flipkart) — one Gemini call per platform covering every
// campaign whose trailing-7-day ACOS exceeds 14% (same threshold as the Action Sheet), then
// patches those campaigns' products' actionRows entries with the real suggestion in place of the
// generic tiered text. Amazon's version is sourced from barm_amazon_sp_advertised_product (the
// same table/fields uploadAcosAlert.ts's weekly high-ACOS email already uses), Flipkart's from
// barm_flipkart_fsn_report — both carry ad-group and SKU detail, so a suggestion can name a
// specific ad group. Neither can name an actual search term/keyword to negate: no search-term-
// level report is uploaded for Flipkart anywhere in this dashboard, and Amazon's real keyword
// data only exists live in SellerMate, which this server-side report code has no access to (only
// an interactive chat session can pull that, on request — see the Action Sheet's own comment).
const OPT_MIN_SPEND = 100;
const OPT_ACOS_THRESHOLD = 0.14;
interface OptAdGroupAgg { name: string; spend: number; revenue: number; units: number; skus: Map<string, number> }
interface OptCampaignAgg { name: string; spend: number; revenue: number; units: number; adGroups: Map<string, OptAdGroupAgg> }

// Which campaign a SKU is associated with, scanning EVERY row across the full 7-day range (not
// just one day) — deliberately separate from aggregateForOptimization's campaign-level spend/
// revenue analysis below, which must stay scoped to a single day for Amazon (see
// enrichAmazonActionRows's own comment on why summing sales_7d/orders_7d across days would
// double-count). Summing each row's own per-day `spend` field across many days is safe here since
// that field isn't a rolling window — this only decides identity ("which campaign"), not amounts.
// Without this, a SKU whose only Sponsored Products spend fell on a day other than the report's
// end date never matched any campaign at all, showing "no matching campaign found" even though a
// real one exists in the uploaded data — this is exactly that gap, closed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildSkuCampaignMap(rows: any[], f: { campaign: string; sku: string; spend: string }): Map<string, string> {
  const bySku = new Map<string, Map<string, number>>();
  rows.forEach((r) => {
    const campaignName: string = r[f.campaign];
    const sku: string = r[f.sku];
    if (!campaignName || !sku) return;
    const perCampaign = bySku.get(sku) || new Map<string, number>();
    perCampaign.set(campaignName, (perCampaign.get(campaignName) || 0) + num(r[f.spend]));
    bySku.set(sku, perCampaign);
  });
  const result = new Map<string, string>();
  bySku.forEach((perCampaign, sku) => {
    let best: string | null = null;
    let bestSpend = -1;
    perCampaign.forEach((spend, name) => { if (spend > bestSpend) { bestSpend = spend; best = name; } });
    if (best) result.set(sku, best);
  });
  return result;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function aggregateForOptimization(rows: any[], f: { campaign: string; adGroup: string; sku: string; spend: string; revenue: string; units: string[] }): Map<string, OptCampaignAgg> {
  const campaigns = new Map<string, OptCampaignAgg>();
  rows.forEach((r) => {
    const campaignName: string = r[f.campaign];
    if (!campaignName) return;
    const spend = num(r[f.spend]);
    const revenue = num(r[f.revenue]);
    const units = f.units.reduce((s, field) => s + num(r[field]), 0);
    let c = campaigns.get(campaignName);
    if (!c) { c = { name: campaignName, spend: 0, revenue: 0, units: 0, adGroups: new Map() }; campaigns.set(campaignName, c); }
    c.spend += spend; c.revenue += revenue; c.units += units;
    const agName: string = r[f.adGroup] || "(no ad group)";
    let ag = c.adGroups.get(agName);
    if (!ag) { ag = { name: agName, spend: 0, revenue: 0, units: 0, skus: new Map() }; c.adGroups.set(agName, ag); }
    ag.spend += spend; ag.revenue += revenue; ag.units += units;
    const sku = r[f.sku];
    if (sku) ag.skus.set(sku, (ag.skus.get(sku) || 0) + spend);
  });
  return campaigns;
}

async function enrichOptimizationActionRows(
  actionRows: { platform: Platform; name: string; sku: string; campaign?: string; acos: number; action: string }[],
  platform: Platform,
  campaigns: Map<string, OptCampaignAgg>,
  skuToCampaignName: Map<string, string>,
  platformLabel: string,
  searchTermTool: string,
  aiSuggestions: boolean
): Promise<void> {
  // Same sentinel convention as computeAcos/actionSheetAcos above: a real campaign/ad-group with
  // spend but zero attributed revenue is a genuinely unknown ratio, not a literal 999% — see
  // acosLabel below, which is what actually reaches the seller-visible suggestion text and the
  // Gemini prompt (an AI asked to reason about a fabricated "999%" tends to echo it back verbatim).
  const acosOf = (c: OptCampaignAgg) => (c.revenue > 0 ? c.spend / c.revenue : c.spend > 0 ? ACOS_UNDEFINED_SENTINEL : 0);
  const acosLabel = (frac: number): string => (frac === ACOS_UNDEFINED_SENTINEL ? "unavailable" : `${Math.round(frac * 100)}%`);
  const flagged = [...campaigns.values()]
    .filter((c) => c.spend >= OPT_MIN_SPEND && acosOf(c) >= OPT_ACOS_THRESHOLD)
    .sort((a, b) => b.spend - a.spend)
    .slice(0, 15); // caps prompt size/cost — the daily cron runs this unattended every day

  const suggestionByCampaign = new Map<string, string>();
  // Rule-based fallback first (same shape/spirit as uploadAcosAlert.ts's fallbackSuggestion) —
  // Gemini's answer merges on top of this below, so a Gemini outage/bad response never leaves a
  // flagged campaign with no suggestion at all.
  flagged.forEach((c) => {
    const worst = [...c.adGroups.values()].sort((a, b) => b.spend - a.spend)[0];
    const acosFrac = acosOf(c);
    // The bid-cut tier still treats "unknown" as the worst case (real spend, no signal at all) —
    // only the DISPLAYED number changes; Math.round(9.99 * 100) already clears the 90 bar below.
    const cut = Math.round(acosFrac * 100) >= 90 ? 50 : Math.round(acosFrac * 100) >= 60 ? 35 : 20;
    // Zero units sold on real spend is the worst case — call for the maximum bid cut rather than
    // saying "pause", per the seller's explicit instruction that this sheet always give a concrete
    // % to act on, never a blanket pause instruction.
    const pauseNote = worst && worst.units === 0 ? ` Cut this ad group's bids as close to 80% as the platform allows — zero units sold on ₹${round2(worst.spend)} spend.` : "";
    suggestionByCampaign.set(
      c.name,
      `Cut bids ${cut}% on ad group "${worst?.name || c.name}" (ACOS ${acosLabel(acosFrac)}, ₹${round2(worst?.spend ?? c.spend)} spend).${pauseNote} Open that ad group's search-term report in ${searchTermTool} first to add negative keywords for zero-conversion terms.`
    );
  });

  if (flagged.length && aiSuggestions) {
    const promptLines = flagged
      .map((c) => {
        const topAdGroups = [...c.adGroups.values()].sort((a, b) => b.spend - a.spend).slice(0, 5);
        const agLines = topAdGroups
          .map((ag) => {
            const agAcosFrac = ag.revenue > 0 ? ag.spend / ag.revenue : ag.spend > 0 ? ACOS_UNDEFINED_SENTINEL : 0;
            const topSkus = [...ag.skus.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([sku]) => sku);
            return `    - Ad group "${ag.name}" (top SKUs: ${topSkus.join(", ") || "n/a"}): spend ₹${round2(ag.spend)}, revenue ₹${round2(ag.revenue)}, ACOS ${acosLabel(agAcosFrac)}, units sold ${ag.units}`;
          })
          .join("\n");
        return `- Campaign "${c.name}": spend ₹${round2(c.spend)}, revenue ₹${round2(c.revenue)}, ACOS ${acosLabel(acosOf(c))}, units sold ${c.units}\n  Ad groups within this campaign:\n${agLines}`;
      })
      .join("\n");
    const prompt =
      `You are a ${platformLabel} PPC analyst. Over the trailing 7 days, these campaigns exceeded the 14% ACOS threshold, broken down by ad group and top SKU:\n\n${promptLines}\n\n` +
      `Return ONLY a JSON object, no markdown fences, no text outside the JSON, of this exact shape:\n` +
      `{"campaigns":[{"name":"<exact campaign name as given above>","suggestion":"<1-2 sentences: a specific bid or budget cut % on a named ad group — never tell the seller to pause or stop a campaign, always give a concrete % cut instead (use an aggressive cut like 70-80% for an ad group with 0 units sold); end by naming which ad group to open ${searchTermTool}'s search-term report for first to add negative keywords — never invent a specific search term or keyword, since none is available in this data>"}]}\n` +
      `Include every one of the ${flagged.length} campaigns listed above, using their exact name string.`;

    try {
      const geminiText = await callGeminiText(prompt);
      if (geminiText) {
        const parsed = JSON.parse(extractJsonBlock(geminiText));
        const entries: Array<{ name?: string; suggestion?: string }> = parsed?.campaigns || [];
        entries.forEach((e) => {
          if (e.name && e.suggestion && suggestionByCampaign.has(e.name)) suggestionByCampaign.set(e.name, e.suggestion);
        });
      }
    } catch {
      // JSON.parse or fetch failure — the rule-based suggestionByCampaign map stands as-is.
    }
  }

  actionRows.forEach((r) => {
    if (r.platform !== platform) return;
    const skus = r.sku ? r.sku.split(",").map((s) => s.trim()).filter(Boolean) : [];
    let bestCampaign: string | null = null;
    for (const sku of skus) {
      const hit = skuToCampaignName.get(sku);
      if (hit) { bestCampaign = hit; break; }
    }
    if (!bestCampaign) return; // no identity match anywhere in the range — leave the product-ACOS fallback set earlier
    r.campaign = bestCampaign;
    const suggestion = suggestionByCampaign.get(bestCampaign);
    if (suggestion) {
      r.action = suggestion;
      return;
    }
    // Campaign identified, but its own aggregate spend/ACOS didn't clear the analysis threshold
    // (or fell outside the top-15 prompt cap) — name it rather than claim no match was found.
    // r.acos is already actionSheetAcos's own value (real fallback wherever one's computable) —
    // acosLabel only still matters for the rare residual case where even that's unavailable.
    const acosPct = Math.round(r.acos * 100);
    const cut = acosPct >= 90 ? 50 : acosPct >= 60 ? 35 : 20;
    r.action = `Cut bids ~${cut}% on campaign "${bestCampaign}" (this SKU's 7-day ACOS ${acosLabel(r.acos)}). Open ${searchTermTool}'s search-term report for this campaign to add negative keywords for zero-conversion terms.`;
  });
}

async function enrichFlipkartActionRows(
  actionRows: { platform: Platform; name: string; sku: string; campaign?: string; acos: number; action: string }[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fsnRows: any[],
  aiSuggestions: boolean
): Promise<void> {
  const campaigns = aggregateForOptimization(fsnRows, {
    campaign: "campaign_name", adGroup: "adgroup_name", sku: "sku_id",
    spend: "ad_spend", revenue: "total_revenue", units: ["direct_units_sold", "indirect_units_sold"],
  });
  // fsnRows already spans the full 7-day range (see fetchFlipkartAdSpendData) — no day-filtering
  // to widen here, unlike Amazon below.
  const skuToCampaignName = buildSkuCampaignMap(fsnRows, { campaign: "campaign_name", sku: "sku_id", spend: "ad_spend" });
  await enrichOptimizationActionRows(actionRows, "Flipkart", campaigns, skuToCampaignName, "Flipkart Ads", "Flipkart Ads Manager", aiSuggestions);
}

// Amazon's sp_advertised_product carries Amazon's own trailing-7-day sales_7d/orders_7d per row
// (as of that row's report_date), not a per-day figure — summing those across multiple days'
// rows would multiply-count the same rolling window. Scoped to report_date === endDate only, so
// each campaign/ad-group/SKU's sales_7d/orders_7d is read exactly once, already representing the
// trailing 7 days as of the report's own end date (spend on that row is that single day's spend,
// same mismatched-but-intentional pairing uploadAcosAlert.ts's ACOS calc already relies on).
// SB/SD campaign reports are excluded — they carry no ad-group/SKU column (see uploadAcosAlert.ts's
// file header), so a suggestion for them couldn't name anything more specific than sp_advertised_
// product already does, and are usually the smaller share of total Amazon ad spend anyway.
async function enrichAmazonActionRows(
  actionRows: { platform: Platform; name: string; sku: string; campaign?: string; acos: number; action: string }[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  spRows: any[],
  endDate: string,
  aiSuggestions: boolean
): Promise<void> {
  const dayRows = spRows.filter((r) => r.report_date === endDate);
  const campaigns = aggregateForOptimization(dayRows, {
    campaign: "campaign_name", adGroup: "ad_group_name", sku: "advertised_sku",
    spend: "spend", revenue: "sales_7d", units: ["orders_7d"],
  });
  // Identity mapping (which campaign is this SKU in) scans the FULL spRows across all 7 days, not
  // just endDate — a SKU whose only spend fell on an earlier day in the range still resolves to
  // its real campaign this way, even though its severity/Gemini analysis above stays day-scoped.
  const skuToCampaignName = buildSkuCampaignMap(spRows, { campaign: "campaign_name", sku: "advertised_sku", spend: "spend" });
  await enrichOptimizationActionRows(actionRows, "Amazon", campaigns, skuToCampaignName, "Amazon Ads", "Amazon Ads Console", aiSuggestions);
}

// Every uploaded row keeps its original file's columns verbatim in a `raw`
// JSONB field (see *ReportUpload.ts) — dumping that, rather than the parsed
// snake_case fields, gives the seller back exactly the sheet shape they
// uploaded (their own headers, their own column order), matching the raw
// "Amazon Spend" / "Flipkart Orders" / etc. sheets in their hand-built
// workbook instead of inventing a different layout.
// Product/Quantity/Price/Sales leaderboard written one blank column to the
// right of a raw dump sheet's own columns (see rawRowsToSheet's sideBlock
// param) — matches the seller's own hand-built workbook's Meesho orders tab,
// which pairs the raw export with exactly this per-product summary on the
// same sheet rather than a separate one.
interface SideBlock {
  header: (string | number)[];
  rows: (string | number)[][];
  /** Column indexes within `rows` (0-based, relative to the block's own
   *  first column) that hold currency values — Price/Sales here — so they
   *  get the same ₹ format the rest of the report uses. */
  currencyCols: number[];
}

function rawRowsToSheet(
  wb: XLSX.WorkBook,
  sheetName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rows: any[],
  sideBlock?: SideBlock,
  emptyText = "(no data in range)"
): void {
  const rawRows: Record<string, unknown>[] = rows.map((r) => r?.raw).filter((r): r is Record<string, unknown> => !!r);
  const writeSideBlock = (ws: XLSX.WorkSheet, colStart: number) => {
    if (!sideBlock) return;
    XLSX.utils.sheet_add_aoa(ws, [sideBlock.header, ...sideBlock.rows], { origin: { r: 0, c: colStart } });
    styleHeader(ws, 0, sideBlock.header.length, "6B7280", colStart);
    applyNumberFormats(
      ws, 1, sideBlock.rows.length + 1,
      Object.fromEntries(sideBlock.currencyCols.map((c) => [colStart + c, CURRENCY_FMT]))
    );
    if (!ws["!cols"]) ws["!cols"] = [];
    const wsCols = ws["!cols"] as { wch: number }[];
    while (wsCols.length < colStart) wsCols.push({ wch: 16 });
    wsCols.push({ wch: 40 }, ...sideBlock.header.slice(1).map(() => ({ wch: 12 })));
  };
  if (!rawRows.length) {
    const ws = XLSX.utils.aoa_to_sheet([[emptyText]]);
    writeSideBlock(ws, 2);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    return;
  }
  const cols: string[] = [];
  const seen = new Set<string>();
  rawRows.forEach((r) => Object.keys(r).forEach((k) => { if (!seen.has(k)) { seen.add(k); cols.push(k); } }));

  // A column named e.g. "Date"/"Order Date"/"Start Date" whose raw value is a plain number is an
  // Excel date SERIAL (the sheet cell was typed as a date when the seller's file was uploaded,
  // and the upload parser stored that serial number as-is into this row's `raw` JSONB rather than
  // converting it) — written straight into a new cell with no date number format, it displays as
  // a bare integer like "46276" instead of a date. Amazon's own "purchase-date" is unaffected
  // (already an ISO string in `raw`, not a number) — this only fires for a genuinely numeric date
  // cell. Confirmed against this exact bug: 46276/46282 parse to 2026-09-11/2026-09-17, this
  // report's own date window, not some unrelated number that happens to share a "date" header.
  const DATE_HEADER_RE = /date/i;
  // Flipkart's "Invoice Date (mm/dd/yy)" column is a special case within that: whenever the
  // seller's uploaded file had that cell typed as a genuine Excel date (rather than left as plain
  // text like "09/13/26"), day and month come out swapped — proven by cross-checking against the
  // same row's "Dispatch by date": every single numeric-typed cell in this column, 234/234 in one
  // report, has its month matching Dispatch's DAY instead of its month once mapped this way, e.g.
  // a real 11-Sep dispatch stores as the serial for 9-Nov (day 11/month 9 read back as day 9/month
  // 11). That happens upstream, in whatever tool auto-converted the seller's ambiguous "9/11/26"
  // text into a real Date cell using day-first instead of month-first — not in our upload code,
  // which never reinterprets an already-numeric cell's value. Swapping day/month back on read (and
  // reformatting the still-plain-text cells the same way, since they're already correct as
  // stored) keeps this one column internally consistent instead of half dash-DD-MM/half
  // slash-MM-DD.
  const SWAPPED_DM_HEADER_RE = /\(mm\/dd\/yy\)/i;
  const excelSerialToDmy = (v: number, swapDayMonth: boolean): string | null => {
    // Guarded, not called blind: a formatting nicety must never crash report generation over it —
    // worse than leaving the original bare-number cell in place, which is what a null return does.
    try {
      const d = XLSX.SSF?.parse_date_code(v);
      if (!d || !d.y) return null;
      const day = swapDayMonth ? d.m : d.d;
      const month = swapDayMonth ? d.d : d.m;
      return `${String(day).padStart(2, "0")}-${String(month).padStart(2, "0")}-${d.y}`;
    } catch {
      return null;
    }
  };
  // "9/13/26" -> "13-09-2026" (already correct day/month order per this column's own MM/DD/YY
  // convention, just reformatted to match the numeric cells above and the rest of this report).
  const mdyTextToDmy = (v: string): string | null => {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(v.trim());
    if (!m) return null;
    const [, mm, dd, yy] = m;
    return `${dd.padStart(2, "0")}-${mm.padStart(2, "0")}-20${yy}`;
  };

  const aoa: (string | number | null)[][] = [cols];
  rawRows.forEach((r) => {
    aoa.push(
      cols.map((c) => {
        const v = r[c];
        if (v === null || v === undefined) return "";
        if (typeof v === "number" && DATE_HEADER_RE.test(c)) {
          const formatted = excelSerialToDmy(v, SWAPPED_DM_HEADER_RE.test(c));
          if (formatted) return formatted;
        }
        if (typeof v === "string" && SWAPPED_DM_HEADER_RE.test(c)) {
          const formatted = mdyTextToDmy(v);
          if (formatted) return formatted;
        }
        return typeof v === "number" || typeof v === "string" ? v : String(v);
      })
    );
  });
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  styleHeader(ws, 0, cols.length, "6B7280");
  ws["!views"] = [{ state: "frozen", ySplit: 1 }];
  ws["!cols"] = cols.map(() => ({ wch: 16 }));
  // Amazon's own export has ACOS/Conversion Rate/CTR as a plain fraction (0.15 for 15%), which the
  // upload parser stores as-is into `raw` — reads back here as a bare "0.15" with no format applied,
  // instead of the "15.00%" it showed in the seller's original upload. ROAS/ROI are deliberately left
  // alone: those are genuine ratios (Sales/Spend), not percentages, so "1.58" is already correct.
  const PERCENT_HEADER_RE = /ACOS|Conversion Rate|Click-?Thru Rate|\bCTR\b/i;
  const percentCols: Record<number, string> = {};
  cols.forEach((c, i) => { if (PERCENT_HEADER_RE.test(c)) percentCols[i] = "0.00%"; });
  if (Object.keys(percentCols).length) applyNumberFormats(ws, 1, aoa.length, percentCols);
  writeSideBlock(ws, cols.length + 1);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
}

const PLATFORM_FILL: Record<Platform, string> = { Amazon: "FF9900", Flipkart: "2874F0", Meesho: "9F2089" };
// Social Media and Google label fills — distinct from Flipkart's blue (26 Nov 2026, seller's request).
const META_FILL = "0E7490";
const GOOGLE_FILL = "34A853";
// listingPrice: this SKU's current live listing-table price (Amazon: barm_amazon_price_listing,
// Flipkart: barm_flipkart_listings — see fetchAmazonListingPriceMap/fetchFlipkartListingPriceMap),
// threaded through to computeAcos's own listingPrice parameter untouched. Omitted for Meesho (no
// listing table exists) and for a merged multi-SKU row whose comma-joined p.sku isn't a key in
// either map — both cases fall back to computeAcos's own `price` argument automatically.
/** Price cell: the Selling Price, or blank when none is on file (listed on the Calculation audit sheet). */
const priceCell = (price: number): number | string => (price > 0 ? price : BLANK);
const productAoaRow = (p: ProductRow, _listingPrice?: number): (string | number | null | RatioSheetCell)[] => [
  p.name, priceCell(p.price),
  round2(p.day.spend), round2(spendTax(p.day)), p.day.units, round2(computeCpc(p.day)), acosText(p.day, p.price),
  round2(p.range.spend), round2(spendTax(p.range)), p.range.units, round2(computeCpc(p.range)), acosText(p.range, p.price),
];
function round2(n: number): number { return Math.round(n * 100) / 100; }
function pct(n: number): number { return Math.round(n * 10000) / 10000; }
// User-visible ACOS / TACOS. JSON / DB fields (acosCell, tacosCell): the fraction rounded to 4 dp, or
// null when uncomputable (missing price), with the basis alongside (acosBasis / tacosBasis). Sheet cells
// (acosText, tacosText): a number formatted 0.00%, or a blank cell (ratioCell). No Spend ÷ 1 anywhere.
export function acosCell(a: WindowAgg, price: number, _listingPrice?: number): number | null {
  return ratioJson(windowAcos(a, price)).value;
}
export function tacosCell(a: WindowAgg, price: number): number | null {
  return ratioJson(windowTacos(a, price)).value;
}
export const acosBasisOf = (a: WindowAgg, price: number) => windowAcos(a, price).basis;
/** One window as the daily mail / saved summary carries it — the same figures as the sheet cells. */
export function metricBlock(a: WindowAgg, price: number, _listingPrice?: number): ProductMetricBlock {
  const ac = windowAcos(a, price), tc = windowTacos(a, price);
  return {
    spend: round2(a.spend), spendTax: round2(spendTax(a)), orders: a.units, cpc: round2(computeCpc(a)),
    acos: ratioJson(ac).value, tacos: ratioJson(tc).value, adOrders: a.adOrders ?? null,
    acosBasis: ac.basis, tacosBasis: tc.basis,
    adRevenue: round2(windowAdRevenue(a)), totalSales: round2(windowTotalSales(a, price).value),
  };
}
export const tacosBasisOf = (a: WindowAgg, price: number) => windowTacos(a, price).basis;
type RatioSheetCell = ReturnType<typeof ratioCell>;
/** Sheet cell for a ratio with no selling price (Google): actual %, 0% with no spend, else blank. */
const actualAcosCell = (spend: number, adRevenue: number): number | string => ratioCell(acosRule({ spend, adRevenue }));
const acosText = (a: WindowAgg, price: number): RatioSheetCell => ratioCell(windowAcos(a, price));
/** Denominator and basis of one window's ACOS and TACOS: [ACOS denominator, ACOS basis, TACOS denominator, TACOS basis]. */
const denomCellsOf = (w: WindowAgg, price: number): (string | number)[] => {
  const ac = windowAcos(w, price), tc = windowTacos(w, price);
  return [round2(ac.denominator ?? 0), basisLabel(ac.basis), round2(tc.denominator ?? 0), basisLabel(tc.basis)];
};
const tacosText = (a: WindowAgg, price: number): RatioSheetCell => ratioCell(windowTacos(a, price));
/** Builds a sheet from an AOA (ratio cells are plain numbers, formatted 0.00% by the caller). */
function ratioSheet(aoa: unknown[][]): { ws: XLSX.WorkSheet; est: { r: number; c: number }[] } {
  return { ws: XLSX.utils.aoa_to_sheet(aoa as (string | number | null)[][]), est: [] };
}
/** Kept for the call sites: ratio cells need no format beyond the column's 0.00%. */
function finalizeRatioSheet(_ws: XLSX.WorkSheet, _est: { r: number; c: number }[]): void {}
// "Worst ACOS first" sort ordering (the Summary sheet's per-platform shortlist, the email's top-3
// table, the Ad spend report tab's row order) — same order as the High ACOS mail: spend with no ad
// sales first (more spend first), then the highest real ACOS. A window with no spend ranks last.
export function acosSortRank(a: WindowAgg, price: number, _listingPrice?: number): number {
  const v = realAcos(a, price);
  if (v === null) return a.spend > 0 ? 1e6 + a.spend : -1;
  return v;
}

// One product's day/range Spend, Spend(with tax), Orders, CPC, ACOS — the same
// five metrics as METRIC_NAMES/productAoaRow above, just as a named object
// instead of a positional row, for the daily email summary (see
// PlatformEmailSummary below) rather than a spreadsheet cell.
export interface ProductMetricBlock {
  spend: number;
  spendTax: number;
  orders: number;
  cpc: number;
  // null when computeAcos hit the ACOS_UNDEFINED_SENTINEL (ad spend with zero
  // attributed sales) — see acosCell. Renders as a blank cell/dash, never "999%".
  acos: number | null;
  /** TACOS = Spend (without tax) ÷ Total Sales (every order); null = no spend or no sale. Absent on
   *  summaries built before TACOS existed — the mail then shows "–". */
  tacos?: number | null;
  /** The ad platform's own ad-attributed orders (mail "Ad orders" column); null = none on file. */
  adOrders?: number | null;
  /** How acos / tacos were obtained (shared rule's basis; audit only — the mail shows the number). */
  acosBasis?: RatioBasis;
  tacosBasis?: RatioBasis;
  /** The ratio inputs, so the mail and the Excel show checkable figures. */
  adRevenue?: number;
  totalSales?: number;
}
/** Platform-level ACOS / TACOS from summed spend and summed revenue — never an average of rows. */
export interface PlatformOverallWindow {
  spend: number;
  adRevenue: number;
  /** Σ ad orders × price of the rows with no actual ad revenue (Meesho: all of its ad sales). */
  derivedAdRevenue: number;
  /** @deprecated same value as derivedAdRevenue, for summaries/mails built before this field existed. */
  estimatedAdRevenue: number;
  totalSales: number;
  acos: RatioJson;
  tacos: RatioJson;
}

// Mirrors exactly the Summary sheet's per-platform block (platform totals +
// its top-N-by-range-spend product shortlist + overall sales), so the daily
// email table and the "Summary" sheet in the attached workbook always agree —
// this is captured from the very same `shortlist`/`rows` computation below,
// not recomputed separately.
export interface PlatformEmailSummary {
  platform: Platform;
  daySpend: number;
  daySpendTax: number;
  rangeSpend: number;
  rangeSpendTax: number;
  overallDayUnits: number;
  overallDayValue: number;
  overallRangeUnits: number;
  overallRangeValue: number;
  topProducts: { name: string; price: number; sellPrice?: number | null; day: ProductMetricBlock; range: ProductMetricBlock }[];
  // Every product with any range spend (not just the top-3 shortlist), sorted worst-day-ACOS-first —
  // same population and order as topProducts, just unsliced. Mirrors the full per-platform
  // "Here is the Amazon/Flipkart platform's ad spend report" tables in the manual daily mail,
  // which list every advertised product rather than only the top 3.
  allProducts: { name: string; price: number; sellPrice?: number | null; day: ProductMetricBlock; range: ProductMetricBlock }[];
  /** Overall ACOS / TACOS for the platform (absent on summaries saved before 9 Dec 2026). */
  overall?: { day: PlatformOverallWindow; range: PlatformOverallWindow };
}

// Kept as its own type instead of widening Platform/PlatformEmailSummary to include "Social Media",
// since it's deliberately not a real platform (see the comment where socialMediaRows is built in
// buildAdSpendReportWorkbook). daySpend/daySpendTax are the channel totals; `products` has one entry
// per promoted product (Meta campaigns grouped by SOCIAL_MEDIA_CAMPAIGN_PRODUCTS). product/price/
// day/range repeat the first entry, for an email function deployed before `products` existed.
/** One window of a Meta ad / product total / grand total. orders / sales are 0 when none are on file;
 *  acos null = uncomputable (spend, no sales, no price): a blank cell. ACOS = spend ÷ sales of that same
 *  row (shared rule), never an average. (Summaries saved before 9 Dec 2026 may carry null orders/sales.) */
export interface MetaAdBlock { spend: number; spendTax: number; orders: number | null; sales: number | null; acos: number | null }

export interface SocialMediaProductSummary {
  product: string;
  campaigns: string[];
  price: number;
  day: ProductMetricBlock;
  range: ProductMetricBlock;
  adNames?: string[];
  daySales?: number | null;
  rangeSales?: number | null;
  ads?: { name: string; day: MetaAdBlock; range: MetaAdBlock }[];
  total?: { day: MetaAdBlock; range: MetaAdBlock };
}

export interface SocialMediaEmailSummary {
  daySpend: number;
  daySpendTax: number;
  product: string;
  price: number;
  day: ProductMetricBlock;
  range: ProductMetricBlock;
  products: SocialMediaProductSummary[];
  /** Per-product Orders/ACOS (+ sales) on the products — the mail renders them per row when true. */
  productBreakdown?: boolean;
  /** Product → Ad name rows (products[].ads + products[].total, and grandTotal) — the mail's v3 layout. */
  adBreakdown?: boolean;
  /** Where per-ad sales come from: Meta's own reported purchase value, or Shopify. */
  adSalesSource?: "meta_reported" | "shopify";
  grandTotal?: { day: MetaAdBlock; range: MetaAdBlock };
  /** Meta channel ACOS (Spend without tax ÷ Meta-attributed Shopify sales) and those sales, per
   *  window; acos null = spend with no attributed sales (blank), 0 = no spend. Absent on a
   *  summary built before Meta ACOS existed — the email then renders the row as before. */
  dayAcos?: number | null;
  rangeAcos?: number | null;
  dayAdSales?: number | null;
  rangeAdSales?: number | null;
}

// Google — the reporting day's B-Arm orders (totalUnits/totalValue, the Summary row's Overall
// sales QTS/Value) plus its Google Ads spend for the day and the range (0 when no Google Ads
// report is on file for that window).
export interface GoogleEmailSummary {
  totalUnits: number;
  totalValue: number;
  daySpend: number;
  daySpendTax: number;
  rangeSpend: number;
  rangeSpendTax: number;
  /** False for a reporting day before the first Shopify day: no attribution exists, the ad fields
   *  below are null and the email shows the row exactly as before. */
  attributed: boolean;
  /** Google Ads-attributed Shopify sales, and Spend (without tax) ÷ / into them; null = nothing to divide by. */
  dayAdSales: number | null;
  rangeAdSales: number | null;
  dayAcos: number | null;
  rangeAcos: number | null;
  dayRoas: number | null;
  rangeRoas: number | null;
  /** Website order units over the 7-day window (mail grand total, 7-day Orders). */
  rangeUnits?: number;
  /** Shopify orders from a Google Ads click (mail "Ad orders"); null when not attributed. */
  dayAdOrders?: number | null;
  rangeAdOrders?: number | null;
  /** Product -> campaign rows -> product total, the same as the Summary sheet (27 Nov 2026). */
  products?: { product: string; campaigns: { name: string; day: { spend: number; spendTax: number }; range: { spend: number; spendTax: number } }[]; total: { day: GoogleMailBlock; range: GoogleMailBlock } }[];
}
/** A Google product total in the daily mail. acos = Spend ÷ Sales, Spend ÷ 1 with no sales; sellPrice null = no sale. */
export interface GoogleMailBlock { spend: number; spendTax: number; orders: number; sales: number; acos: number | null; sellPrice: number | null }

export interface AdSpendReportResult {
  wb: XLSX.WorkBook;
  filename: string;
  endDate: string;
  rangeStart: string;
  productCount: number;
  platformTotals: { platform: Platform; daySpendTax: number; rangeSpendTax: number }[];
  platformSummaries: PlatformEmailSummary[];
  // null when there's no Social Media spend for this window — same condition that skips the
  // Summary sheet's own "Social Media" row.
  socialMediaSummary: SocialMediaEmailSummary | null;
  // null when there's no Google Orders data on file at all — same condition that skips the
  // Summary sheet's own "Google" row.
  googleSummary: GoogleEmailSummary | null;
  unmappedAmazonSpend: number;
  /** One line per Amazon Brand/Display spend problem (unmapped campaign, campaign with no row on the
   *  reporting day) — shown in the Notes sheet, on the download message and in the email, so spend that
   *  never reached a product can't pass as ₹0. Empty when there's nothing to flag. */
  amazonSpendWarnings: string[];
  lowSpendCampaignCount: number;
  historyRowsSaved: number;
  // Every platform's own ad-spend export lags ~1 day (today's spend isn't
  // downloadable until tomorrow), so a report run same-day is silently short
  // its most recent day unless that gap is surfaced. Only populated for a
  // platform with SOME data in range but a gap inside it — a platform with
  // zero rows at all (Meesho not yet onboarded, say) is a different problem
  // and not reported here.
  incompleteDates: { platform: Platform; missingDates: string[] }[];
  // A platform table that failed to load (query/database error) — kept apart from "no data" so a
  // broken read is never mistaken for a quiet day. Only Meesho reports these today.
  dataLoadErrors: { platform: Platform; error: string }[];
}

// Persists one row per product per platform into barm_ad_spend_history (see
// scripts/ad_spend_history_table.sql) — a running record independent of any
// single downloaded .xlsx, queryable/chartable later ("how has this SKU's
// ACOS trended"). Runs on every generation, whether triggered by the Download
// page's "Generate & Download" button or the daily cron
// (src/pages/api/cron/ad-spend-history.ts), so both paths build the same
// history without duplicating this logic. Products with no activity in
// either window are skipped — no point storing an all-zero row every day.
async function saveAdSpendHistory(
  platforms: { platform: Platform; products: Map<string, ProductRow> }[],
  endDate: string,
  rangeStart: string,
  listingPriceFor: (platform: Platform, sku: string) => number | undefined
): Promise<number> {
  const rows: Record<string, unknown>[] = [];
  platforms.forEach(({ platform, products }) => {
    products.forEach((p) => {
      if (spendTax(p.range) <= 0 && p.range.units <= 0) return;
      const listingPrice = listingPriceFor(platform, p.sku);
      rows.push({
        report_date: endDate,
        range_start: rangeStart,
        platform,
        sku: p.sku,
        product_name: p.name,
        price: p.price,
        day_spend: round2(p.day.spend),
        day_spend_tax: round2(spendTax(p.day)),
        day_orders: p.day.units,
        day_cpc: round2(computeCpc(p.day)),
        day_acos: acosCell(p.day, p.price, listingPrice),
        range_spend: round2(p.range.spend),
        range_spend_tax: round2(spendTax(p.range)),
        range_orders: p.range.units,
        range_cpc: round2(computeCpc(p.range)),
        range_acos: acosCell(p.range, p.price, listingPrice),
      });
    });
  });
  if (!rows.length) return 0;
  try {
    await upsertInChunks("barm_ad_spend_history", rows, "report_date,platform,sku");
    return rows.length;
  } catch (err) {
    // A missing table (scripts/ad_spend_history_table.sql not run yet) or a
    // transient Supabase error must not break report generation — the
    // downloaded workbook is unaffected by whether its history got persisted.
    console.error("[adSpendReportExport] Failed to save ad spend history:", err);
    return 0;
  }
}

// The 30-day companion to saveAdSpendHistory, stored in barm_ad_spend_history_30d (see
// scripts/ad_spend_history_30d_table.sql) and read by acos_interval_summary_v. Summing
// barm_ad_spend_history's day_* columns can't stand in for this: a report saved before that day's
// ad data was uploaded stores Day = 0. So the same per-platform fetchers run again over the 30
// days ending on endDate, with the same name/GST resolution (resolveProducts) and the same
// spendTax/computeCpc/acosCell formulas as the 7D range. Only runs on persisted generations.
async function saveAdSpendHistory30d(
  endDate: string,
  flipkartListingPriceMap: Map<string, number>,
  resolveProducts: (products: Map<string, ProductRow>) => void,
  listingPriceFor: (platform: Platform, sku: string) => number | undefined
): Promise<number> {
  try {
    const range30 = getDateWindow(endDate, 30);
    const [amz, fk, ms] = await Promise.all([
      fetchAmazonProducts(range30, endDate),
      fetchFlipkartProducts(range30, endDate, flipkartListingPriceMap),
      fetchMeeshoProducts(range30, endDate),
    ]);
    const rows: Record<string, unknown>[] = [];
    ([["Amazon", amz.products], ["Flipkart", fk.products], ["Meesho", ms.products]] as [Platform, Map<string, ProductRow>][])
      .forEach(([platform, products]) => {
        resolveProducts(products);
        products.forEach((p) => {
          if (spendTax(p.range) <= 0 && p.range.units <= 0) return;
          rows.push({
            report_date: endDate,
            range30_start: range30.start,
            platform,
            sku: p.sku,
            product_name: p.name,
            price: p.price,
            spend: round2(p.range.spend),
            spend_tax: round2(spendTax(p.range)),
            orders: p.range.units,
            cpc: round2(computeCpc(p.range)),
            acos: acosCell(p.range, p.price, listingPriceFor(platform, p.sku)),
          });
        });
      });
    if (!rows.length) return 0;
    await upsertInChunks("barm_ad_spend_history_30d", rows, "report_date,platform,sku");
    return rows.length;
  } catch (err) {
    // Same as saveAdSpendHistory: never break report generation over the 30D history.
    console.error("[adSpendReportExport] Failed to save 30D ad spend history:", err);
    return 0;
  }
}

export async function buildAdSpendReportWorkbook(opts: AdSpendReportOpts): Promise<AdSpendReportResult> {
  const { endDate, accountName } = opts;
  const aiSuggestions = opts.aiSuggestions !== false;
  const rangeDays = opts.rangeDays && opts.rangeDays > 0 ? opts.rangeDays : 7;
  const range = getDateWindow(endDate, rangeDays);

  // Amazon/Flipkart's current live listing-table prices — fetched ahead of everything else below
  // since fetchFlipkartProducts itself now needs flipkartListingPriceMap (its Invoice-Amount-
  // missing revenue fallback, see flipkartRowRevenue's own comment) as an argument, not just this
  // function's own later computeAcos call sites (the zero-Total-Ad-Orders ACOS gate).
  const [amazonListingPriceMap, flipkartListingPriceMap] = await Promise.all([
    fetchAmazonListingPriceMap(),
    fetchFlipkartListingPriceMap(),
  ]);
  // Fetched once and shared across all three platforms — the seller's own
  // approved SKU -> product name list, checked first before falling back to
  // whatever name shows up on an order/price-listing row (see resolveName).
  const [master, masterSkuid, masterSkuidCatalog, masterSkuidsByName, productMarketing, amz, fk, ms, socialMedia, googleOrders, googleAdSpend] = await Promise.all([
    fetchProductMasterMap(),
    fetchMasterSkuidMap(),
    fetchMasterSkuidAmazonCatalog(),
    fetchMasterSkuidsByName(),
    fetchProductMarketingMap(),
    fetchAmazonProducts(range, endDate),
    fetchFlipkartProducts(range, endDate, flipkartListingPriceMap),
    fetchMeeshoProducts(range, endDate),
    fetchSocialMediaAdSpend(range, endDate),
    fetchGoogleOrders(range, endDate),
    // Google Ads spend — same windowed table shape and day/range rule as Meta's.
    fetchWindowedAdSpend("barm_daily_google_ad_spend", range, endDate),
  ]);
  // Per-platform listing-price lookup for every computeAcos call site below (via acosCell/
  // acosSortRank's own listingPrice parameter) — Meesho has no listing table, so it's omitted
  // there and computeAcos's own gate falls back to its `price` argument, unchanged from before
  // this feature. A merged multi-SKU row's comma-joined p.sku (see groupProductsByName) is never a
  // key in either map, so it degrades the same way — falls back to `price`, not a crash or a 0.
  const listingPriceOne = (platform: Platform, sku: string): number | undefined =>
    platform === "Amazon" ? amazonListingPriceMap.get(sku) : platform === "Flipkart" ? flipkartListingPriceMap.get(sku) : undefined;
  // A merged product row carries its SKUs joined ("A, B"); look each one up, first hit wins. The
  // joined string itself never matched, so a merged row fell back to its blended price and its
  // ACOS disagreed with the Summary sheet's for the same product.
  const listingPriceFor = (platform: Platform, sku: string): number | undefined => {
    const direct = listingPriceOne(platform, sku);
    if (direct !== undefined || !sku.includes(",")) return direct;
    for (const part of sku.split(",")) {
      const p = listingPriceOne(platform, part.trim());
      if (p !== undefined) return p;
    }
    return undefined;
  };
  // The master lists one SKU spelling per product (e.g. "B-BULB-...-PK5(FK)"),
  // but ad/order data carries whatever variant spelling that platform export
  // used (e.g. "B-BULB-...-PK5-1") — a real, different string, not a typo.
  // buildProductMasterResolver falls back to matching on the SKU's base (see
  // skuBase in productMasterUpload.ts) for these. This only changes which
  // NAME gets displayed — every spend/order figure stays keyed on the exact SKU.
  // master_product_marketing is the marketing team's freshest, most current master — checked
  // first; master_product_skuid and barm_product_master only fill in a SKU it doesn't have.
  const { resolveName: resolveBarmName } = buildProductMasterResolver(master);
  const { resolveName: resolveSkuidName, resolveTax: resolveSkuidTax } = buildMasterSkuidResolver(masterSkuid);
  const { resolveName: resolveMarketingName } = buildProductMarketingResolver(productMarketing);
  const resolveName = (sku: string, fallback: string) =>
    resolveMarketingName(sku, resolveSkuidName(sku, resolveBarmName(sku, fallback)));
  // sku -> master_product_skuid's own "Product Name", passed to every groupProductsByName call
  // below as its third argument so sibling SKUs of one product never split into separate report
  // rows just because only some of them have a master_product_marketing entry (see
  // groupProductsByName's skuToMasterSkuidName param comment for the full explanation).
  const skuToMasterSkuidName = new Map<string, string>([...masterSkuid.entries()].map(([sku, entry]) => [sku, entry.name]));
  // Also applied to the 30D history fetch (saveAdSpendHistory30d), so its names and GST match.
  const resolveProducts = (products: Map<string, ProductRow>) => {
    products.forEach((p) => {
      p.name = resolveName(p.sku, p.name);
      // Tagged onto both windows here, once per product, rather than looked up
      // inside spendTax on every call — the same SKU's rate never changes
      // within a single report run.
      const gst = gstMultiplierFromTax(resolveSkuidTax(p.sku));
      p.day.gstMultiplier = gst;
      p.range.gstMultiplier = gst;
    });
  };
  [amz.products, fk.products, ms.products].forEach(resolveProducts);

  // Seed a zero-activity row for every known Amazon catalog SKU with no spend/order data at all
  // this window, so "B Arm orders" (the one sheet here that isn't ad-spend-scoped — see its own
  // comment) can show what ISN'T selling, at the bottom. Flipkart/Meesho aren't seeded — there's
  // no equivalent full-catalog source for them yet. The ad-spend-scoped sheets (Ad spend report,
  // Low Spend Campaigns) deliberately still exclude these: they proved a real "purely-organic
  // rows inflate Orders" bug when zero-spend rows were included, so this doesn't touch them.
  masterSkuidCatalog.forEach((entry) => {
    if (amz.products.has(entry.sku)) return;
    amz.products.set(entry.sku, {
      platform: "Amazon",
      sku: entry.sku,
      name: resolveName(entry.sku, entry.name),
      price: 0,
      day: { spend: 0, units: 0, gstMultiplier: gstMultiplierFromTax(resolveSkuidTax(entry.sku)) },
      range: { spend: 0, units: 0, gstMultiplier: gstMultiplierFromTax(resolveSkuidTax(entry.sku)) },
    });
  });

  if (!amz.products.size && !fk.products.size && !ms.products.size) {
    throw new Error(
      `No uploaded Amazon, Flipkart or Meesho ad/order data in ${dotDate(range.start)} to ${dotDate(endDate)}. ` +
        `Upload the reports for that period on the Upload pages first.` +
        (ms.loadErrors.length ? ` Meesho data could not be loaded: ${ms.loadErrors.join("; ")}` : "")
    );
  }

  const platforms: { platform: Platform; products: Map<string, ProductRow>; overallDay: SalesAgg; overallRange: SalesAgg; campaigns: CampaignSpendRow[]; revenueRangeBySku: Map<string, number> }[] = [
    { platform: "Amazon", products: amz.products, overallDay: amz.overallDay, overallRange: amz.overallRange, campaigns: amz.campaigns, revenueRangeBySku: amz.revenueRangeBySku },
    { platform: "Flipkart", products: fk.products, overallDay: fk.overallDay, overallRange: fk.overallRange, campaigns: fk.campaigns, revenueRangeBySku: fk.revenueRangeBySku },
    { platform: "Meesho", products: ms.products, overallDay: ms.overallDay, overallRange: ms.overallRange, campaigns: ms.campaigns, revenueRangeBySku: ms.revenueRangeBySku },
  ];
  // Ad-performance view (seller's request, 26 Sep 2026): every Meesho ad metric — Summary, Ad spend
  // report, SKU Wise Report, Action Sheet and the emailed tables (platformSummaries) — counts
  // Meesho's own "Orders by ad" (WindowAgg.adOrders, 1:1 with the "Meesho (B Arm) Spend" sheet) as
  // Orders, with Total Sales = Ad Orders x Price, so CPC = Spend (with tax) ÷ Ad Orders and
  // computeAcos's CPC ÷ Price fallback uses that same CPC. NOT the orders sheet's "Order source =
  // Ad order" tag, which Meesho's two exports disagree on. Overall sales QTS/Value, the Meesho
  // orders leaderboard, the Ad Status Report and ad-spend history keep reading `platforms` (every
  // real order). Amazon/Flipkart entries pass through as the very same objects.
  const meeshoAdView = (p: ProductRow): ProductRow => {
    const view = (a: WindowAgg): WindowAgg => ({ ...a, units: a.adOrders || 0, revenue: (a.adOrders || 0) * p.price, totalSales: a.revenue ?? a.units * p.price });
    return { ...p, day: view(p.day), range: view(p.range) };
  };
  const adPlatforms = platforms.map((pl) => {
    if (pl.platform !== "Meesho") return pl;
    const products = new Map([...pl.products].map(([sku, p]) => [sku, meeshoAdView(p)] as [string, ProductRow]));
    return { ...pl, products, revenueRangeBySku: new Map([...products].map(([sku, p]) => [sku, p.range.revenue || 0] as [string, number])) };
  });

  const incompleteDates: AdSpendReportResult["incompleteDates"] = [
    { platform: "Amazon" as const, reportDates: amz.reportDates },
    { platform: "Flipkart" as const, reportDates: fk.reportDates },
    { platform: "Meesho" as const, reportDates: ms.reportDates },
  ]
    .filter(({ reportDates }) => reportDates.size > 0)
    .map(({ platform, reportDates }) => ({ platform, missingDates: missingDates(reportDates, range.start, endDate) }))
    .filter(({ missingDates }) => missingDates.length > 0);

  const amazonSpendWarnings: string[] = [
    ...amz.unmappedCampaigns.map((c) =>
      `Amazon "${c.campaign_name}": ₹${round2(c.spend).toFixed(2)} (₹${round2(c.spend * DEFAULT_GST_MULTIPLIER).toFixed(2)} with tax) of Brand/Display spend on ${c.dates.map(dotDate).join(", ")} has no SKU split and no SKU mapping — in no product's figures, but counted in the Amazon Σ spend / ACOS / TACOS totals. Map the campaign on the Upload page (or split it per SKU in AM ads), then regenerate.`),
    ...amz.campaignsMissingOnEndDate.map((c) =>
      `Amazon "${c.campaign_name}": spent ₹${round2(c.lastSpend).toFixed(2)} on ${dotDate(c.lastSpendDate)} but has no row at all for ${dotDate(endDate)} — if it was still running, that day's spend is missing (not ₹0). Upload its ${dotDate(endDate)} data (AM ads, or the Sponsored Brands/Display campaign report), then regenerate.`),
  ];

  const [historyRowsSaved] = await Promise.all([
    opts.persistHistory ? saveAdSpendHistory(platforms, endDate, range.start, listingPriceFor) : 0,
    opts.persistHistory || opts.persistHistory30dOnly
      ? saveAdSpendHistory30d(endDate, flipkartListingPriceMap, resolveProducts, listingPriceFor)
      : 0,
  ]);

  const wb = XLSX.utils.book_new();

  // Both sheets below mirror the hand-built "Ad spend report" workbook's own
  // grid exactly (see its Summary/"Ad spend report" sheets): a two-row group
  // header — a spanning date/range label over five repeated Spend/Spend(with
  // tax)/Orders/CPC/ACOS columns, once for the single day and once for the
  // range — then one row per product, with per-platform labels/totals merged
  // down the left (and, on Summary, QTS/Value merged down the right) instead
  // of repeated on every row.
  const dayLabel = dotDate(endDate);
  const rangeLabel = `${dotDate(range.start)} to ${dotDate(endDate)}`;
  const METRIC_NAMES = ["Spend", "Spend(with tax)", "Orders", "CPC", "ACOS"];

  // ── Summary sheet ──
  // 21 columns: A Platform, B/C Ad spend without/with tax (range total), D/E
  // Product/price, F-L day metrics, M-S range metrics — both blocks now
  // Spend, Spend(with tax), Total Orders, Total Sales, CPC, ACOS, Ad Sales
  // (Total Sales is real per-order revenue for Amazon/Flipkart (see
  // WindowAgg.revenue), the flat Price x Total Orders estimate for Meesho
  // per the seller's choice; Ad Sales is Amazon's own ad-attributed Sales
  // figure — computeAcos's adAttributedSales — blank for Flipkart/Meesho,
  // which have no such data; both added at the seller's explicit request,
  // in both the day and range blocks), T/U Overall sales QTS/Value (single
  // reporting day, matching the dayLabel header — NOT the 7-day range, see
  // the day-vs-range note where these cells are written below) —
  // A,B,C,T,U merge down across however many product rows that platform gets.
  const SUM_COLS = 21;
  // Both the day and range blocks get the extra Total Sales/Ad Sales columns here — the "Ad
  // spend report" sheet's day/range blocks still use the shared METRIC_NAMES/productAoaRow
  // below, unchanged, so that sheet's layout isn't affected by this Summary-only addition.
  const SUMMARY_METRIC_NAMES = ["Spend", "Spend(with tax)", "Total Orders", "Total Sales", "CPC", "ACOS", "Ad Sales"];
  const sumAoa: (string | number | null | RatioSheetCell)[][] = [
    Array(SUM_COLS).fill(""),
    ["Summary", ...Array(SUM_COLS - 1).fill("")],
    Array(SUM_COLS).fill(""),
    ["Platform", "Ad spend (without tax)", "Ad spend (with tax)", "Worst ACOS product", "", dayLabel, "", "", "", "", "", "", rangeLabel, "", "", "", "", "", "", `Overall sales (${dayLabel})`, ""],
    ["", "", "", "Product", "price", ...SUMMARY_METRIC_NAMES, ...SUMMARY_METRIC_NAMES, "QTS", "Value"],
  ];
  const sumMerges: XLSX.Range[] = [
    { s: { r: 1, c: 0 }, e: { r: 1, c: SUM_COLS - 1 } },
    { s: { r: 3, c: 0 }, e: { r: 4, c: 0 } }, { s: { r: 3, c: 1 }, e: { r: 4, c: 1 } }, { s: { r: 3, c: 2 }, e: { r: 4, c: 2 } },
    { s: { r: 3, c: 3 }, e: { r: 3, c: 4 } }, { s: { r: 3, c: 5 }, e: { r: 3, c: 11 } }, { s: { r: 3, c: 12 }, e: { r: 3, c: 18 } },
    { s: { r: 3, c: 19 }, e: { r: 3, c: 20 } },
  ];
  const sumHeaderRowsStyled = [3, 4];
  // Per-row [Sell price, day Ad orders, range Ad orders, day TACOS, range TACOS] (TACOS 7 Dec 2026;
  // Meta/Google rows leave it blank), inserted as columns once every row is built
  // (see sumCol below), so each row builder keeps its original column order.
  const sumExtras = new Map<number, (string | number | RatioSheetCell)[]>([[4, ["Sell price", "Ad orders", "Ad orders", "TACOS", "TACOS"]]]);
  // ACOS / TACOS denominator + basis per platform product row: [day x4, range x4] (see denomCellsOf).
  const sumDenom = new Map<number, (string | number)[]>();
  const SUM_DENOM_HEADERS = ["ACOS denom. (Ad Sales)", "ACOS basis", "TACOS denom. (Total Sales)", "TACOS basis", "ACOS denom. (Ad Sales)", "ACOS basis", "TACOS denom. (Total Sales)", "TACOS basis"];
  const sumLabelCells: { row: number; platform: Platform }[] = [];
  const platformTotals: AdSpendReportResult["platformTotals"] = [];
  const platformSummaries: PlatformEmailSummary[] = [];
  // Action Sheet — every product whose trailing 7-day (range) ACOS clears 14%, tiered into a
  // recommended action by how bad it is: 14-25% ACOS is early warning ("Monitor"), 25-50% is a
  // real problem ("Reduce bid"), above 50% is urgent ("Reduce bid urgently"). No tier ever says
  // "Pause" — the seller explicitly asked that every row carry a concrete bid-cut % to act on
  // instead of a blanket pause instruction (this reverses an earlier version of this sheet that
  // did use "Pause" wording for the worst tier). Range ACOS specifically (not the
  // single reporting day) per the seller's request — a one-day spike is noisy, and this sheet
  // should reflect the week-long picture (the Summary sheet nearby still shows both Day and Range
  // ACOS per product unchanged). Flipkart rows get their generic tier text replaced below with a
  // real per-campaign Gemini suggestion where one's available — see "Flipkart Optimization
  // suggestions" further down. Amazon has no automated equivalent: real keyword-level bid/negative
  // -keyword suggestions there only exist via SellerMate's live API, which this server-side report
  // code has no access to (only an interactive chat session can pull that, on request).
  const ACTION_ACOS_THRESHOLD = 0.14;
  const actionRows: { platform: Platform; name: string; sku: string; campaign?: string; price: number; spend: number; spendTax: number; orders: number; acos: number; acosRatio?: Ratio; action: string }[] = [];
  // Fallback action for a row with no matched campaign (see enrichOptimizationActionRows below,
  // which overwrites this with a campaign-specific suggestion when one is found) — still gives a
  // concrete bid-cut % based on the SKU's own 7-day ACOS, rather than leaving it a vague tier label,
  // per the seller's own request that every row carry a number.
  const bidCutPct = (acosPct: number): number => (acosPct >= 90 ? 50 : acosPct >= 60 ? 35 : 20);
  const actionFor = (acosFrac: number, basis: Ratio["basis"] = "Actual"): string => {
    const note = "No matching campaign found in the uploaded ad data to confirm which ad group/keyword to open.";
    // The residual sentinel — actionSheetAcos still returns it, but only when even the Spend/Total
    // Sales fallback's own denominator is 0 (no order data at all this window to estimate from) —
    // gets an honest "ACOS unavailable" instead of a fabricated "(7-day ACOS 999%)"; the row still
    // clears the >14% threshold and needs a bid cut, so the highest tier still applies.
    if (acosFrac === ACOS_UNDEFINED_SENTINEL) {
      return `Reduce bid urgently — cut bids ~50% (ad spend with no ad-attributed sales in 7 days and no selling price on file, so ACOS can't be calculated — see the Calculation audit sheet). ${note}`;
    }
    void basis;
    const acosPct = Math.round(acosFrac * 100);
    const cut = bidCutPct(acosPct);
    if (acosPct > 50) return `Reduce bid urgently — cut bids ~${cut}% (7-day ACOS ${acosPct}%). ${note}`;
    if (acosPct > 25) return `Reduce bid ~${cut}% (7-day ACOS ${acosPct}%). ${note}`;
    return `Monitor / review keywords — trim bids ~${cut}% (7-day ACOS ${acosPct}%). ${note}`;
  };
  const TOP_N = 3; // shortlist length — worst (highest) DAY ACOS first, matching the visible ACOS column, not range ACOS or spend
  adPlatforms.forEach(({ platform, products, overallDay, overallRange }) => {
    // All products with any spend at all — totals must include every rupee,
    // not just the ones that clear the shortlist bar below. Grouped by
    // resolved product name first, so a product's 4-5 SKU variants sum into
    // one row instead of showing up as separate near-duplicate rows.
    const rows = groupProductsByName([...products.values()], undefined, skuToMasterSkuidName).filter((p) => spendTax(p.range) > 0);
    rows.forEach((p) => {
      // 7-day ACOS by the shared rule, the same figure as the Summary / SKU Wise cells. A missing price
      // with spend sorts as the sentinel (worst first) and always needs action.
      const rangeRatio = windowAcos(p.range, p.price);
      const rangeAcos = actionSheetAcos(p.range, p.price);
      if (rangeAcos > ACTION_ACOS_THRESHOLD) {
        actionRows.push({
          platform,
          name: p.name,
          sku: p.sku,
          price: p.price,
          // Spend/Orders here are the 7-day range, matching the ACOS column's window — showing
          // the single reporting day's spend (which can be ₹0 for a SKU with no activity today
          // but real ad spend earlier in the week) produced rows reading "₹0.00 spend, 91% ACOS",
          // which looked wrong even though it wasn't. The Summary sheet nearby still has the
          // single-day figures.
          spend: round2(p.range.spend),
          spendTax: round2(spendTax(p.range)),
          orders: p.range.units,
          acos: rangeAcos === ACOS_UNDEFINED_SENTINEL ? ACOS_UNDEFINED_SENTINEL : pct(rangeAcos),
          acosRatio: rangeRatio,
          action: actionFor(rangeAcos, rangeRatio.basis),
        });
      }
    });
    // Unmapped Amazon SB/SD spend (no SKU split, no mapping) is on no product row but is real spend —
    // counted in the platform's spend totals, the same as the Historical report's GRAND TOTAL.
    const unmappedRange = platform === "Amazon" ? amz.unmappedSpend : 0;
    const unmappedDay = platform === "Amazon" ? amz.unmappedSpendDay : 0;
    const rangeSpendRaw = rows.reduce((s, p) => s + p.range.spend, 0) + unmappedRange;
    const daySpendRaw = rows.reduce((s, p) => s + p.day.spend, 0) + unmappedDay;
    // Summed from each product's own already-tax-adjusted spendTax() rather than
    // (blended raw total x one flat rate) — products on the same platform can carry
    // different real GST rates, so there's no single multiplier that applies to a
    // combined sum across all of them.
    const daySpendTaxTotal = rows.reduce((s, p) => s + spendTax(p.day), 0) + unmappedDay * DEFAULT_GST_MULTIPLIER;
    const rangeSpendTaxTotal = rows.reduce((s, p) => s + spendTax(p.range), 0) + unmappedRange * DEFAULT_GST_MULTIPLIER;
    platformTotals.push({ platform, daySpendTax: daySpendTaxTotal, rangeSpendTax: rangeSpendTaxTotal });

    // A product that's barely spent anything can show a misleadingly great
    // (or terrible) ACOS from sheer small-sample noise — one lucky/unlucky
    // sale swings the ratio wildly. Require real spend before a product is
    // eligible for "worst ACOS," so the shortlist highlights genuine problem
    // products, not noise.
    const shortlist = rows
      .filter((p) => spendTax(p.range) > ACOS_SHORTLIST_MIN_SPEND)
      .sort((a, b) => acosSortRank(b.day, b.price, listingPriceFor(platform, b.sku)) - acosSortRank(a.day, a.price, listingPriceFor(platform, a.sku)))
      .slice(0, TOP_N);
    // One product as the daily mail shows it — same figures as the Summary / Ad spend report rows,
    // plus Sell price (day) and the ad platform's own Ad orders (26-27 Nov 2026, mail = Excel layout).
    const emailProduct = (p: ProductRow) => {
      const listingPrice = listingPriceFor(platform, p.sku);
      const sell = sellPriceCell(p.day);
      return {
        name: p.name,
        price: p.price,
        sellPrice: typeof sell === "number" ? sell : null,
        day: metricBlock(p.day, p.price, listingPrice),
        range: metricBlock(p.range, p.price, listingPrice),
      };
    };
    // Overall platform ACOS / TACOS: Σ spend ÷ Σ ad revenue and Σ spend ÷ Σ total sales over every
    // product (shared overallAcos / overallTacos). Spend = the same rows as the platform totals above.
    // Total sales = every product of the platform (also those without ad spend), i.e. all its sales.
    const allPlatformProducts = [...products.values()];
    const overallWindow = (w: "day" | "range"): PlatformOverallWindow => {
      // Amazon SB/SD spend with neither a per-SKU split nor a campaign mapping belongs to no product
      // row, but it is real spend: it counts in the platform's Σ spend (so ACOS/TACOS here match the
      // Historical report's GRAND TOTAL, which carries it on its "⚠ Unmapped SB/SD campaigns" row).
      const unmapped = w === "day" ? unmappedDay : unmappedRange;
      const spend = rows.reduce((s, p) => s + p[w].spend, 0) + unmapped;
      // Σ ad sales = actual ad revenue + ad orders × price for rows with no actual revenue (shared rule);
      // never the Spend ÷ price fallback.
      const adRevenue = rows.reduce((s, p) => s + windowAdRevenue(p[w]), 0);
      const derivedAdRevenue = rows.reduce((s, p) => s + (windowAdRevenue(p[w]) > 0 ? 0 : (p[w].adOrders || 0) * (p.price > 0 ? p.price : 0)), 0);
      let totalSales = 0;
      allPlatformProducts.forEach((p) => { totalSales += windowTotalSales(p[w], p.price).value; });
      return {
        spend: round2(spend), adRevenue: round2(adRevenue), derivedAdRevenue: round2(derivedAdRevenue), estimatedAdRevenue: round2(derivedAdRevenue), totalSales: round2(totalSales),
        acos: ratioJson(overallAcosRule(spend, adRevenue, derivedAdRevenue)),
        tacos: ratioJson(overallTacosRule(spend, totalSales)),
      };
    };
    platformSummaries.push({
      platform,
      daySpend: round2(daySpendRaw),
      daySpendTax: round2(daySpendTaxTotal),
      rangeSpend: round2(rangeSpendRaw),
      rangeSpendTax: round2(rangeSpendTaxTotal),
      overallDayUnits: overallDay.units,
      overallDayValue: round2(overallDay.value),
      overallRangeUnits: overallRange.units,
      overallRangeValue: round2(overallRange.value),
      topProducts: shortlist.map(emailProduct),
      overall: { day: overallWindow("day"), range: overallWindow("range") },
      allProducts: [...rows]
        .sort((a, b) => acosSortRank(b.day, b.price, listingPriceFor(platform, b.sku)) - acosSortRank(a.day, a.price, listingPriceFor(platform, a.sku)))
        .map(emailProduct),
    });

    const blockStart = sumAoa.length;
    const blockRows = Math.max(shortlist.length, 1);
    sumLabelCells.push({ row: blockStart, platform });
    if (shortlist.length) {
      shortlist.forEach((p, i) => {
        // Total Sales, per the seller's explicit request: every platform (Amazon/Flipkart/Meesho
        // alike) uses real per-order revenue (WindowAgg.revenue — see
        // fetchAmazonProducts/fetchFlipkartProducts/fetchMeeshoProducts and groupProductsByName's
        // plain sum of it across a product's SKU variants), not a flat Price x Orders estimate.
        // Meesho's revenue is Quantity x each order row's own raw Supplier Listed Price (same
        // source as the Order Value fix), NOT priceBySku/meesho_price_marketing — per the seller's
        // later, confirmed instruction that this figure must match raw data too. The B Arm orders /
        // Meesho leaderboard sheets elsewhere in this workbook still use the flat Price x Orders
        // estimate deliberately, unaffected by this. Computed once for the day's Orders and once
        // for the range's, so each block gets its own Total Sales next to its own Orders count.
        const dayTotalSales = round2(p.day.revenue || 0);
        const rangeTotalSales = round2(p.range.revenue || 0);
        // Ad Sales, per the seller's explicit request: Amazon uses its own ad-attributed Sales
        // figure (the same adAttributedSales computeAcos uses for Amazon's ACOS); Flipkart uses
        // its own ads export's "Total Revenue" figure (WindowAgg.adSales, from fsnRows —
        // deliberately NOT the real per-order revenue used for Total Sales above, since this
        // column is meant to mirror the ad platform's own reported number, same idea as Amazon's);
        // Meesho uses its own ad report's "Orders by ad" count x Price (Meesho's ad export has no
        // ₹ sales figure the way Amazon's/Flipkart's do, only an ad-attributed order count).
        const dayAdSales =
          platform === "Amazon" ? (p.day.adAttributedSales !== undefined ? round2(p.day.adAttributedSales) : null)
          : platform === "Flipkart" ? round2(p.day.adSales || 0)
          : round2((p.day.adOrders || 0) * p.price);
        const rangeAdSales =
          platform === "Amazon" ? (p.range.adAttributedSales !== undefined ? round2(p.range.adAttributedSales) : null)
          : platform === "Flipkart" ? round2(p.range.adSales || 0)
          : round2((p.range.adOrders || 0) * p.price);
        // Summary sheet ACOS/TACOS: the same real ACOS (Spend ÷ ad sales, "No sale" without any) and
        // TACOS (Spend ÷ total sales) as every other sheet and the emailed table.
        const listingPrice = listingPriceFor(platform, p.sku);
        void listingPrice;
        const daySummaryAcos = acosText(p.day, p.price);
        const rangeSummaryAcos = acosText(p.range, p.price);
        sumExtras.set(sumAoa.length, [sellPriceCell(p.day), adOrdersCell(p.day), adOrdersCell(p.range), tacosText(p.day, p.price), tacosText(p.range, p.price)]);
        sumDenom.set(sumAoa.length, [...denomCellsOf(p.day, p.price), ...denomCellsOf(p.range, p.price)]);
        sumAoa.push([
          // "Ad spend (without/with tax)" here is the SINGLE-DAY total, matching
          // the seller's own manual workbook's Summary sheet convention — the
          // 7-day range total is still shown per-product further right, and is
          // preserved separately in platformTotals.rangeSpendTax for the
          // post-generate toast on the Download page.
          i === 0 ? platform : "", i === 0 ? round2(daySpendRaw) : "", i === 0 ? round2(daySpendTaxTotal) : "",
          p.name, priceCell(p.price),
          round2(p.day.spend), round2(spendTax(p.day)), p.day.units, dayTotalSales, round2(computeCpc(p.day)), daySummaryAcos, dayAdSales,
          round2(p.range.spend), round2(spendTax(p.range)), p.range.units, rangeTotalSales, round2(computeCpc(p.range)), rangeSummaryAcos, rangeAdSales,
          // Overall sales QTS/Value is the SINGLE reporting day's total (matches
          // the dayLabel header above), not the 7-day range — the seller's own
          // manual workbook tracks this figure daily, not as a weekly rollup.
          // The range total is still available per-platform in platformTotals /
          // platformSummaries.overallRangeUnits/-Value for the emailed summary.
          i === 0 ? overallDay.units : "", i === 0 ? round2(overallDay.value) : "",
        ]);
      });
    } else {
      sumAoa.push([platform, 0, 0, platform === "Meesho" && ms.loadErrors.length ? "⚠ Meesho data could not be loaded — see Notes" : "(no ad spend in range)", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", overallDay.units, round2(overallDay.value)]);
    }
    if (blockRows > 1) {
      [0, 1, 2, 19, 20].forEach((c) => sumMerges.push({ s: { r: blockStart, c }, e: { r: blockStart + blockRows - 1, c } }));
    }
  });

  // Social Media (Meta Ads) — one Summary row per promoted product, added only when there's
  // actually spend to show (an empty/not-yet-uploaded barm_daily_social_media leaves the Summary
  // sheet unchanged). Meta campaigns are mapped to products by campaign name
  // (SOCIAL_MEDIA_CAMPAIGN_PRODUCTS); price is looked up from the Amazon platform's own product rows
  // for that name. The channel's total day spend sits on the first row (merged down), the same shape
  // as a multi-product platform block. Overall sales QTS/Value is left blank — those sales are
  // already counted once under Amazon's own Overall Sales, so repeating them would double-count.
  let socialMediaRow: number | null = null;
  /** Summary rows of the Social Media block: product headings, and total rows (bold). */
  const socialHeadRows: number[] = [];
  const socialBoldRows: number[] = [];
  let socialMediaSummary: SocialMediaEmailSummary | null = null;
  // Meta channel ACOS = channel Spend (without tax) ÷ Shopify sales whose visit came from a Meta ad
  // click (fbclid, see metaAdsAttributedSales). Shared rule (9 Dec 2026): no spend -> 0%; spend with no
  // attributed sales -> blank (null) at channel level (Σ spend ÷ Σ ad sales, no price fallback). Sales and
  // orders read 0 when there are none on file (no Shopify orders for the window counts as none).
  // Used by the Summary sheet, the Ad spend report sheet and the email.
  const metaDayVerified = !!googleOrders.shopifyFrom && endDate >= googleOrders.shopifyFrom;
  const metaRangeVerified = !!googleOrders.shopifyFrom && range.start >= googleOrders.shopifyFrom;
  /** Product-level ACOS (shared acos(): actual sales, else ad orders × price, else Spend ÷ price). */
  const metaAcos = (verified: boolean, spend: number, adSales: number, adOrders = 0, price = 0) =>
    ratioJson(acosRule({ spend, adRevenue: verified ? adSales : 0, adOrders: verified ? adOrders : 0, sellingPrice: price })).value;
  /** Channel-level ACOS (shared overallAcos(): Σ spend ÷ Σ ad sales). */
  const metaOverallAcos = (verified: boolean, spend: number, adSales: number) => ratioJson(overallAcosRule(spend, verified ? adSales : 0)).value;
  const metaDayAcos = metaOverallAcos(metaDayVerified, socialMedia.daySpend, googleOrders.metaAdDayValue);
  const metaRangeAcos = metaOverallAcos(metaRangeVerified, socialMedia.rangeSpend, googleOrders.metaAdRangeValue);
  const metaDayAdSales = metaDayVerified ? round2(googleOrders.metaAdDayValue) : 0;
  const metaRangeAdSales = metaRangeVerified ? round2(googleOrders.metaAdRangeValue) : 0;
  // Meta-attributed orders (same orders as the Ad Sales above); 0 when none are on file.
  const metaDayOrders = metaDayVerified ? googleOrders.metaAdDayOrders : 0;
  const metaRangeOrders = metaRangeVerified ? googleOrders.metaAdRangeOrders : 0;
  // Each entry of socialMedia.campaigns is a saved row name: a campaign, or one ad ("<campaign> :: <ad>",
  // export downloaded at Ad level). `ads` keeps them for the per-ad rows of the email.
  const socialMediaProducts: { product: string; campaigns: string[]; adNames: string[]; ads: WindowedCampaign[]; price: number; dayAgg: WindowAgg; rangeAgg: WindowAgg }[] = [];
  if (socialMedia.daySpend > 0 || socialMedia.rangeSpend > 0) {
    const amazonRowsForSocial = groupProductsByName([...amz.products.values()], undefined, skuToMasterSkuidName);
    const byProduct = new Map<string, { campaigns: string[]; adNames: string[]; ads: WindowedCampaign[]; daySpend: number; rangeSpend: number }>();
    socialMedia.campaigns.forEach((c) => {
      const product = socialMediaProductFor(c.name);
      const hit = byProduct.get(product) ?? { campaigns: [], adNames: [], ads: [], daySpend: 0, rangeSpend: 0 };
      hit.campaigns.push(c.name);
      hit.ads.push(c);
      c.adNames.forEach((a) => { if (!hit.adNames.includes(a)) hit.adNames.push(a); });
      hit.daySpend += c.daySpend;
      hit.rangeSpend += c.rangeSpend;
      byProduct.set(product, hit);
    });
    byProduct.forEach((v, product) => {
      const amazonRow = amazonRowsForSocial.find((p) => p.name.trim().toLowerCase() === product.toLowerCase());
      // Orders stay 0 (shown blank), per the seller's explicit instruction: Meta's export carries
      // spend only, and these products' Amazon orders are already counted under Amazon's own rows —
      // borrowing them here double-credited the same orders to two channels.
      socialMediaProducts.push({
        product: amazonRow?.name ?? product,
        campaigns: v.campaigns,
        adNames: v.adNames,
        ads: v.ads,
        price: amazonRow?.price ?? 0,
        dayAgg: { spend: round2(v.daySpend), units: 0 },
        rangeAgg: { spend: round2(v.rangeSpend), units: 0 },
      });
    });
    socialMediaProducts.sort((a, b) => b.rangeAgg.spend - a.rangeAgg.spend || b.dayAgg.spend - a.dayAgg.spend);
    // Summary sheet + email show only the products Meta actually ran on the reporting day: a campaign
    // paused earlier in the week still has 7-day spend, but listing it with a ₹0 day reads as active
    // (seller's explicit instruction). Its spend stays on the "Ad spend report" sheet's Social Media
    // block, which keeps every product. With no daily row for the day at all (daily export not
    // uploaded), there's no way to tell who ran, so every product is kept as before.
    const socialSummaryProducts = socialMedia.daySpend > 0 ? socialMediaProducts.filter((p) => p.dayAgg.spend > 0) : socialMediaProducts;
    const dayTotalAgg: WindowAgg = { spend: socialMedia.daySpend, units: 0 };
    // Per-product Meta sales (24 Nov 2026, seller's request): the Meta-attributed Shopify orders'
    // lines whose SKU maps to this product (master product name). Same orders as metaDayAdSales etc.
    const metaSalesFor = (product: string, start: string, end: string) => {
      const key = product.trim().toLowerCase();
      let value = 0;
      let orders = 0;
      googleOrders.metaAdOrders.filter((o) => o.order_date >= start && o.order_date <= end).forEach((o) => {
        const lines = o.items.filter((i) => (skuToMasterSkuidName.get(String(i.sku ?? "").trim()) ?? "").trim().toLowerCase() === key);
        if (!lines.length) return;
        orders += 1;
        value += lines.reduce((s, i) => s + (i.line_total == null || i.line_total === "" ? num(i.quantity) * num(i.price) : num(i.line_total)), 0);
      });
      return { value: round2(value), orders };
    };
    const productMeta = new Map(socialSummaryProducts.map((p) => {
      const d = metaSalesFor(p.product, endDate, endDate);
      const r = metaSalesFor(p.product, range.start, endDate);
      return [p.product, {
        dayOrders: metaDayVerified ? d.orders : 0,
        daySales: metaDayVerified ? d.value : 0,
        dayAcos: metaAcos(metaDayVerified, p.dayAgg.spend, d.value, d.orders, p.price),
        rangeOrders: metaRangeVerified ? r.orders : 0,
        rangeSales: metaRangeVerified ? r.value : 0,
        rangeAcos: metaAcos(metaRangeVerified, p.rangeAgg.spend, r.value, r.orders, p.price),
      }];
    }));
    socialMediaRow = sumAoa.length;
    // The Summary rows are written below, once the per-ad figures exist (26 Nov 2026, seller's
    // request): the same Product → Ad → Product total → Grand total layout as the daily mail.
    // Same figures reshaped for the emailed daily digest (buildAdSpendDailyHtml in
    // supabase/functions/send-ad-spend-email/index.ts): Product → Ad name rows, a product total and a
    // grand total. An ad's sales are Meta's own reported purchase value (META_AD_SALES_SOURCE); 0 when the
    // export has none for the window. Each total's ACOS = its own spend ÷ its own sales (shared rule).
    const block = (agg: WindowAgg): ProductMetricBlock => ({ spend: round2(agg.spend), spendTax: round2(spendTax(agg)), orders: 0, cpc: 0, acos: null });
    const metaReported = META_AD_SALES_SOURCE === "meta_reported";
    // price: the product's selling price (ad rows and product totals: shared acos() with its fallbacks);
    // null for the grand total across products (shared overallAcos(): Σ spend ÷ Σ sales, blank with none).
    const adBlock = (spend: number, sales: number | null, orders: number | null, verified: boolean, price: number | null): MetaAdBlock => {
      const o = verified ? orders ?? 0 : 0;
      const sa = verified && sales != null ? sales : 0;
      return {
        spend: round2(spend),
        spendTax: round2(spendTax({ spend, units: 0 })),
        orders: o,
        sales: round2(sa),
        acos: price === null
          ? ratioJson(overallAcosRule(spend, sa)).value
          : ratioJson(acosRule({ spend, adRevenue: sa, adOrders: o, sellingPrice: price })).value,
      };
    };
    const adLabel = (c: WindowedCampaign) => {
      const i = c.name.indexOf(META_AD_SEPARATOR);
      if (i < 0) return c.adNames.length ? c.adNames.join("; ") : c.name;
      // "<ad> :: <ad set>" — the same name twice when the ad set is named after the ad: show it once.
      const parts = c.name.slice(i + META_AD_SEPARATOR.length).split(META_AD_SEPARATOR).map((x) => x.trim()).filter(Boolean);
      return [...new Set(parts)].join(META_AD_SEPARATOR);
    };
    const sumOrNull = (xs: (number | null)[]) => (xs.every((x) => x == null) ? null : xs.reduce<number>((s, x) => s + (x ?? 0), 0));
    const products: SocialMediaProductSummary[] = socialSummaryProducts.map((p) => {
      const m = productMeta.get(p.product)!;
      const ads = p.ads.slice().sort((a, b) => b.rangeSpend - a.rangeSpend || b.daySpend - a.daySpend).map((c) => ({
        name: adLabel(c),
        day: metaReported ? adBlock(c.daySpend, c.dayMetaValue, c.dayMetaPurchases, c.dayMetaValue != null, p.price) : adBlock(c.daySpend, null, null, false, p.price),
        range: metaReported ? adBlock(c.rangeSpend, c.rangeMetaValue, c.rangeMetaPurchases, c.rangeMetaValue != null, p.price) : adBlock(c.rangeSpend, null, null, false, p.price),
      }));
      const total = metaReported
        ? {
          day: adBlock(p.dayAgg.spend, sumOrNull(ads.map((a) => a.day.sales)), sumOrNull(ads.map((a) => a.day.orders)), ads.some((a) => a.day.sales != null), p.price),
          range: adBlock(p.rangeAgg.spend, sumOrNull(ads.map((a) => a.range.sales)), sumOrNull(ads.map((a) => a.range.orders)), ads.some((a) => a.range.sales != null), p.price),
        }
        : {
          day: adBlock(p.dayAgg.spend, m.daySales, m.dayOrders, m.daySales != null, p.price),
          range: adBlock(p.rangeAgg.spend, m.rangeSales, m.rangeOrders, m.rangeSales != null, p.price),
        };
      return {
        product: p.product, campaigns: p.campaigns, price: p.price,
        day: { ...block(p.dayAgg), orders: m.dayOrders ?? 0, acos: m.dayAcos },
        range: { ...block(p.rangeAgg), orders: m.rangeOrders ?? 0, acos: m.rangeAcos },
        adNames: p.adNames, daySales: m.daySales, rangeSales: m.rangeSales,
        ads, total,
      };
    });
    const grandBlock = (spend: number, totals: MetaAdBlock[]) =>
      adBlock(spend, sumOrNull(totals.map((t) => t.sales)), sumOrNull(totals.map((t) => t.orders)), totals.some((t) => t.sales != null), null);
    const grandTotal = {
      day: grandBlock(socialMedia.daySpend, products.map((p) => p.total!.day)),
      range: grandBlock(socialMedia.rangeSpend, products.map((p) => p.total!.range)),
    };
    // Summary sheet, same layout as the mail: per product a heading row, one row per ad with its own
    // Spend / Orders / Sales / ACOS, a product total row; then a grand total for all Meta products.
    // CPC stays blank (Meta's export carries none). Orders / Sales read 0 when the export has none for
    // the window; an uncomputable ACOS is a blank cell. Channel spend (B, C) and Overall sales (T, U) are
    // merged down the block.
    const metaCells = (b: MetaAdBlock) => [b.spend, b.spendTax, b.orders ?? 0, b.sales ?? 0, "", b.acos ?? BLANK, b.sales ?? 0];
    const blank7 = ["", "", "", "", "", "", ""];
    // Sell price = Meta sales ÷ Meta purchases; Ad orders = Meta-reported purchases.
    const metaExtra = (d: MetaAdBlock, r: MetaAdBlock): (string | number)[] => [
      d.sales != null && d.sales > 0 && d.orders != null && d.orders > 0 ? round2(d.sales / d.orders) : "–",
      d.orders ?? 0, r.orders ?? 0,
    ];
    const pushSocial = (label: string, price: number | "", day: (string | number)[], range: (string | number)[], extra?: (string | number)[]) => {
      if (extra) sumExtras.set(sumAoa.length, extra);
      const first = sumAoa.length === socialMediaRow;
      sumAoa.push([
        first ? "Social Media (Meta)" : "",
        first ? round2(socialMedia.daySpend) : "", first ? round2(spendTax(dayTotalAgg)) : "",
        label, price, ...day, ...range, "", "",
      ]);
    };
    products.forEach((p) => {
      socialHeadRows.push(sumAoa.length);
      pushSocial(`${p.product}${p.price ? ` · ₹${p.price.toLocaleString("en-IN")}` : ""}`, "", blank7, blank7);
      p.ads!.forEach((a, i) => pushSocial(`Ad ${i + 1}: ${a.name}`, "", metaCells(a.day), metaCells(a.range), metaExtra(a.day, a.range)));
      socialBoldRows.push(sumAoa.length);
      pushSocial(`Total – ${p.product}`, p.price || "", metaCells(p.total!.day), metaCells(p.total!.range), metaExtra(p.total!.day, p.total!.range));
    });
    socialBoldRows.push(sumAoa.length);
    pushSocial("Grand total – all Meta products", "", metaCells(grandTotal.day), metaCells(grandTotal.range), metaExtra(grandTotal.day, grandTotal.range));
    if (sumAoa.length - socialMediaRow > 1) {
      [0, 1, 2, 19, 20].forEach((c) => sumMerges.push({ s: { r: socialMediaRow!, c }, e: { r: sumAoa.length - 1, c } }));
    }
    socialMediaSummary = {
      daySpend: round2(socialMedia.daySpend),
      daySpendTax: round2(spendTax(dayTotalAgg)),
      product: products[0].product,
      price: products[0].price,
      day: products[0].day,
      range: products[0].range,
      productBreakdown: true,
      adBreakdown: true,
      adSalesSource: META_AD_SALES_SOURCE,
      grandTotal,
      products,
      dayAcos: metaDayAcos,
      rangeAcos: metaRangeAcos,
      dayAdSales: metaDayAdSales,
      rangeAdSales: metaRangeAdSales,
    };
  }

  // Google (direct/website) orders — one extra Summary row, same lightweight treatment as Social
  // Media above, added only when there's actually data on file. CPC stays blank; ACOS/Ad Sales are
  // filled from Google Ads-attributed Shopify orders only (see below and fetchGoogleOrders).
  // Total Orders/Total Sales are shown for BOTH the day block and the range block (same shape as
  // every real platform's row), and Overall Sales QTS/Value are the SINGLE reporting day's total —
  // fixed from the previous version, which put the 7-day range total in that last column, mislabeled
  // under the single-day "Overall sales (<date>)" header (see fetchGoogleOrders's own comment).
  let googleRow: number | null = null;
  /** Google per-product rows for the Ad spend report sheet (same figures as the Summary's Google block):
   *  the 13 original detail columns plus [Sell price, day Ad orders, range Ad orders]. */
  const googleDetailRows: { cells: (string | number)[]; extra: (string | number)[]; plainAcosCols: number[] }[] = [];
  /** Google per-product blocks for the daily mail (GoogleEmailSummary.products). */
  const googleMailProducts: NonNullable<GoogleEmailSummary["products"]> = [];
  let googleSummary: GoogleEmailSummary | null = null;
  //
  // Ad spend (with/without tax) comes from the Google Ads "Campaign report" upload
  // (barm_daily_google_ad_spend), resolved per window exactly like Social Media's: the day block is
  // the reporting day's own daily row, the range block the row matching the full window (else the
  // daily rows inside it). Spend with tax uses the same default GST multiplier as Meta's. CPC stays
  // blank. ACOS = Spend (without tax) ÷ Ad Sales and Ad Sales = only the Shopify orders whose visit
  // came from a Google Ads click (see fetchGoogleOrders); ACOS is blank when there are none — the
  // other website orders aren't attributed to the ads, so spend ÷ them would read as ad
  // performance it isn't. A reporting day before the first Shopify day has no attribution at all,
  // so that report is written exactly as before (old label, blank ACOS/Ad Sales, old Notes text).
  const googleDayAgg: WindowAgg = { spend: googleAdSpend.daySpend, units: 0 };
  const googleRangeAgg: WindowAgg = { spend: googleAdSpend.rangeSpend, units: 0 };
  const hasGoogleSpend = googleAdSpend.daySpend > 0 || googleAdSpend.rangeSpend > 0;
  const googleAttributed = !!googleOrders.shopifyFrom && endDate >= googleOrders.shopifyFrom;
  const googleDayRatios = googleAdsRatios(googleDayAgg.spend, googleOrders.adDayValue);
  const googleRangeRatios = googleAdsRatios(googleRangeAgg.spend, googleOrders.adRangeValue);
  const ratio4 = (v: number | null) => (v === null ? null : Math.round(v * 10000) / 10000);
  if (googleOrders.rangeUnits > 0 || googleOrders.rangeValue > 0 || hasGoogleSpend) {
    googleRow = sumAoa.length;
    // Sell price = website order value ÷ orders; Ad orders = Shopify orders from a Google Ads click.
    const googleExtra: (string | number)[] = [
      googleOrders.dayUnits > 0 ? round2(googleOrders.dayValue / googleOrders.dayUnits) : "–",
      googleAttributed ? googleOrders.adDayOrders : "", googleAttributed ? googleOrders.adRangeOrders : "",
    ];
    const googleTotals: (string | number | null)[] = [
      "Google",
      round2(googleDayAgg.spend), round2(spendTax(googleDayAgg)),
      hasGoogleSpend ? (googleAttributed ? "(Google Ads spend + website orders)" : "(Google Ads spend + B-Arm orders)") : "(Orders/Sales only — no Google Ads report for this window)", "",
      round2(googleDayAgg.spend), round2(spendTax(googleDayAgg)), googleOrders.dayUnits, round2(googleOrders.dayValue), "",
      googleAttributed ? ratioCell(overallAcosRule(googleDayAgg.spend, googleOrders.adDayValue)) : "", googleAttributed ? round2(googleOrders.adDayValue) : "",
      round2(googleRangeAgg.spend), round2(spendTax(googleRangeAgg)), googleOrders.rangeUnits, round2(googleOrders.rangeValue), "",
      googleAttributed ? ratioCell(overallAcosRule(googleRangeAgg.spend, googleOrders.adRangeValue)) : "", googleAttributed ? round2(googleOrders.adRangeValue) : "",
      googleOrders.dayUnits, round2(googleOrders.dayValue),
    ];
    if (hasGoogleSpend && googleAttributed && googleAdSpend.campaigns.length) {
      // Same layout as Social Media (26 Nov 2026, seller's request): per product a heading, one row per
      // Google Ads campaign with its spend, then a product total whose Orders / Sales / ACOS come from the
      // Google Ads-click Shopify orders of that product (googleProductFor on the line's product title).
      // A product with two campaigns can't split its sales between them (the Google export has no
      // campaign ID), so orders/sales/ACOS sit on the product total. The grand total is the Google row as
      // before, unchanged. ACOS = Spend ÷ Sales, or Spend ÷ 1 (shown as the amount) with no sales.
      type GProduct = { campaigns: WindowedCampaign[]; daySales: number; rangeSales: number; dayUnits: number; rangeUnits: number; dayOrders: Set<string>; rangeOrders: Set<string> };
      const gProducts = new Map<string, GProduct>();
      const gAcc = (product: string) => {
        const hit = gProducts.get(product) ?? { campaigns: [], daySales: 0, rangeSales: 0, dayUnits: 0, rangeUnits: 0, dayOrders: new Set<string>(), rangeOrders: new Set<string>() };
        gProducts.set(product, hit);
        return hit;
      };
      googleAdSpend.campaigns.forEach((c) => gAcc(googleProductFor(c.name)).campaigns.push(c));
      googleOrders.adLines.forEach((l) => {
        const a = gAcc(googleProductFor(l.name));
        a.rangeSales += l.value;
        a.rangeUnits += l.quantity;
        if (l.order) a.rangeOrders.add(l.order);
        if (l.date === endDate) {
          a.daySales += l.value;
          a.dayUnits += l.quantity;
          if (l.order) a.dayOrders.add(l.order);
        }
      });
      const rangeSpendOf = (p: GProduct) => p.campaigns.reduce((s, c) => s + c.rangeSpend, 0);
      const daySpendOf = (p: GProduct) => p.campaigns.reduce((s, c) => s + c.daySpend, 0);
      const ordered = [...gProducts.entries()].sort((a, b) => rangeSpendOf(b[1]) - rangeSpendOf(a[1]) || b[1].rangeSales - a[1].rangeSales);
      const blank7G = ["", "", "", "", "", "", ""];
      const spendCells = (spend: number) => [round2(spend), round2(spendTax({ spend, units: 0 })), "", "", "", "", ""];
      const totalCells = (spend: number, orders: number, sales: number) => [
        round2(spend), round2(spendTax({ spend, units: 0 })), orders, round2(sales), "",
        actualAcosCell(spend, sales), round2(sales),
      ];
      const pushGoogle = (label: string, day: (string | number | null)[], range: (string | number | null)[], extra?: (string | number)[]) => {
        if (extra) sumExtras.set(sumAoa.length, extra);
        const first = sumAoa.length === googleRow;
        sumAoa.push([
          first ? "Google" : "", first ? googleTotals[1] : "", first ? googleTotals[2] : "",
          label, "", ...day, ...range, first ? googleTotals[19] : "", first ? googleTotals[20] : "",
        ]);
      };
      ordered.forEach(([product, p]) => {
        socialHeadRows.push(sumAoa.length);
        pushGoogle(product, blank7G, blank7G);
        p.campaigns
          .slice()
          .sort((a, b) => b.rangeSpend - a.rangeSpend || b.daySpend - a.daySpend)
          .forEach((c, i) => pushGoogle(`Ad ${i + 1}: ${c.name}`, spendCells(c.daySpend), spendCells(c.rangeSpend)));
        socialBoldRows.push(sumAoa.length);
        const productExtra = [p.dayUnits > 0 ? round2(p.daySales / p.dayUnits) : "–", p.dayOrders.size, p.rangeOrders.size];
        pushGoogle(
          `Total – ${product}`,
          totalCells(daySpendOf(p), p.dayOrders.size, p.daySales),
          totalCells(rangeSpendOf(p), p.rangeOrders.size, p.rangeSales),
          productExtra,
        );
        // Ad spend report sheet: Campaign(s) | Product | Price | Spend, Spend(with tax), Orders, CPC, ACOS (x2).
        const detailBlock = (spend: number, orders: number, sales: number) => [
          round2(spend), round2(spendTax({ spend, units: 0 })), orders, "",
          actualAcosCell(spend, sales),
        ];
        googleDetailRows.push({
          cells: [
            p.campaigns.map((c) => c.name).join(", ") || "(no Google Ads campaign)", product, "",
            ...detailBlock(daySpendOf(p), p.dayOrders.size, p.daySales),
            ...detailBlock(rangeSpendOf(p), p.rangeOrders.size, p.rangeSales),
          ],
          extra: productExtra,
          // ACOS columns (original 7 = day, 12 = range) holding Spend ÷ 1: shown as the amount.
          plainAcosCols: [
            ...(daySpendOf(p) > 0 && p.daySales <= 0 ? [7] : []),
            ...(rangeSpendOf(p) > 0 && p.rangeSales <= 0 ? [12] : []),
          ],
        });
        // Daily mail: the same product block (campaign spend rows + product total).
        const mailTotal = (spend: number, orders: number, sales: number, units: number): GoogleMailBlock => ({
          spend: round2(spend), spendTax: round2(spendTax({ spend, units: 0 })), orders, sales: round2(sales),
          acos: ratioJson(acosRule({ spend, adRevenue: sales })).value,
          sellPrice: units > 0 && sales > 0 ? round2(sales / units) : null,
        });
        googleMailProducts.push({
          product,
          campaigns: p.campaigns.slice().sort((a, b) => b.rangeSpend - a.rangeSpend || b.daySpend - a.daySpend).map((c) => ({
            name: c.name,
            day: { spend: round2(c.daySpend), spendTax: round2(spendTax({ spend: c.daySpend, units: 0 })) },
            range: { spend: round2(c.rangeSpend), spendTax: round2(spendTax({ spend: c.rangeSpend, units: 0 })) },
          })),
          total: {
            day: mailTotal(daySpendOf(p), p.dayOrders.size, p.daySales, p.dayUnits),
            range: mailTotal(rangeSpendOf(p), p.rangeOrders.size, p.rangeSales, p.rangeUnits),
          },
        });
      });
      socialBoldRows.push(sumAoa.length);
      pushGoogle("Grand total – all Google", googleTotals.slice(5, 12), googleTotals.slice(12, 19), googleExtra);
      if (sumAoa.length - googleRow > 1) {
        [0, 1, 2, 19, 20].forEach((c) => sumMerges.push({ s: { r: googleRow!, c }, e: { r: sumAoa.length - 1, c } }));
      }
    } else {
      sumExtras.set(sumAoa.length, googleExtra);
      sumAoa.push(googleTotals);
    }
    // Same figures, reshaped for the emailed daily digest (see buildAdSpendDailyHtml in
    // supabase/functions/send-ad-spend-email/index.ts), which renders this as one more row
    // directly below Social Media's, per the same pattern. Day totals, matching the fix above —
    // the digest is headlined by the single reporting day, same as every other platform's summary.
    googleSummary = {
      totalUnits: googleOrders.dayUnits,
      totalValue: round2(googleOrders.dayValue),
      daySpend: round2(googleDayAgg.spend),
      daySpendTax: round2(spendTax(googleDayAgg)),
      rangeSpend: round2(googleRangeAgg.spend),
      rangeSpendTax: round2(spendTax(googleRangeAgg)),
      attributed: googleAttributed,
      dayAdSales: googleAttributed ? round2(googleOrders.adDayValue) : null,
      rangeAdSales: googleAttributed ? round2(googleOrders.adRangeValue) : null,
      dayAcos: googleAttributed ? ratioJson(overallAcosRule(googleDayAgg.spend, googleOrders.adDayValue)).value : null,
      rangeAcos: googleAttributed ? ratioJson(overallAcosRule(googleRangeAgg.spend, googleOrders.adRangeValue)).value : null,
      dayRoas: googleAttributed ? ratio4(googleDayRatios.roas) : null,
      rangeRoas: googleAttributed ? ratio4(googleRangeRatios.roas) : null,
      rangeUnits: googleOrders.rangeUnits,
      dayAdOrders: googleAttributed ? googleOrders.adDayOrders : null,
      rangeAdOrders: googleAttributed ? googleOrders.adRangeOrders : null,
      ...(googleMailProducts.length ? { products: googleMailProducts } : {}),
    };
  }

  // A Meesho table that failed to load must never pass for a quiet day (see fetchMeeshoProducts).
  let meeshoErrorRow: number | null = null;
  if (ms.loadErrors.length) {
    meeshoErrorRow = sumAoa.length + 1;
    sumAoa.push([], [`⚠ Meesho data could not be loaded (database/query error, not an empty day) — Meesho figures above are missing or incomplete: ${ms.loadErrors.join("; ")}`]);
  }

  // Optimization suggestions (Gemini) — replaces the Action Sheet's generic tiered text with a
  // real per-campaign bid-cut/negative-keyword recommendation, for both Amazon and Flipkart rows,
  // matching the seller's own request. One Gemini call per platform covers every flagged campaign
  // at once (not one call per product) to keep this affordable and fast on the unattended daily
  // cron. See enrichOptimizationActionRows's own comment for exactly what data each is sourced from.
  await enrichAmazonActionRows(actionRows, amz.spRows, endDate, aiSuggestions);
  await enrichFlipkartActionRows(actionRows, fk.fsnRows, aiSuggestions);

  // Insert Ad orders after each block's Total Orders and TACOS after each block's ACOS. The Sell price
  // column was dropped (user, 7 Dec 2026) — its extras slot is ignored. Every Summary column index from
  // here on goes through sumCol (original index -> index after the 4 inserts).
  // Final layout: day block 5-17 (Spend, Spend with tax, Units, Ad orders, Total Sales, CPC, ACOS, TACOS,
  // Ad Sales, ACOS denom., ACOS basis, TACOS denom., TACOS basis), range block 18-30 (same shape), QTS/Value 31-32.
  const sumCol = (c: number) => c + (c >= 8 ? 1 : 0) + (c >= 11 ? 1 : 0) + (c >= 15 ? 1 : 0) + (c >= 18 ? 1 : 0) + (c >= 12 ? 4 : 0) + (c >= 19 ? 4 : 0);
  sumAoa.forEach((row, r) => {
    if (row.length < 15) return;
    const [, adDay = "", adRange = "", tacosDay = "", tacosRange = ""] = sumExtras.get(r) ?? [];
    row.splice(18, 0, tacosRange);
    row.splice(15, 0, adRange);
    row.splice(11, 0, tacosDay);
    row.splice(8, 0, adDay);
    // Denominator + basis cells: the header row carries the names, product rows their values, others blank.
    const den = r === 4 ? SUM_DENOM_HEADERS : (sumDenom.get(r) ?? Array(8).fill(""));
    row.splice(23, 0, ...den.slice(4, 8));
    row.splice(14, 0, ...den.slice(0, 4));
  });
  sumMerges.forEach((m) => { m.s.c = sumCol(m.s.c); m.e.c = sumCol(m.e.c); });
  // Block captions span their denominator columns too.
  sumMerges.forEach((m) => {
    if (m.s.r === 3 && m.s.c === sumCol(5)) m.e.c = sumCol(11) + 4;
    if (m.s.r === 3 && m.s.c === sumCol(12)) m.e.c = sumCol(18) + 4;
  });
  const SUM_COLS_OUT = sumCol(SUM_COLS - 1) + 1;
  const { ws: wsSummary, est: wsSummaryEst } = ratioSheet(sumAoa);
  wsSummary["!merges"] = sumMerges;
  if (wsSummary["A2"]) wsSummary["A2"].s = { font: { bold: true, sz: 13 } };
  sumHeaderRowsStyled.forEach((row) => styleHeader(wsSummary, row, SUM_COLS_OUT, "312E81"));
  sumLabelCells.forEach(({ row, platform }) => styleLabel(wsSummary, XLSX.utils.encode_cell({ r: row, c: 0 }), PLATFORM_FILL[platform]));
  // Clicking the "Amazon"/"Flipkart"/"Meesho" platform cell opens the live
  // Daily Ad Spend dashboard page (same cross-platform data this report is
  // built from) — a hyperlink, not just a styled label, so the seller can
  // jump from the static Excel snapshot straight to the always-current view.
  sumLabelCells.forEach(({ row, platform }) => {
    const addr = XLSX.utils.encode_cell({ r: row, c: 0 });
    const cell = wsSummary[addr];
    if (!cell) return;
    cell.l = { Target: `${SITE_URL}/dashboard/daily-ad-spend`, Tooltip: `Open ${platform} in the Daily Ad Spend dashboard` };
  });
  // Social Media isn't a real `Platform` (see the comment where socialMediaRow is built), so it's
  // styled directly here instead of through sumLabelCells/PLATFORM_FILL — same bold-label
  // treatment, a Meta-blue fill, no dashboard hyperlink (there's no dedicated Social Media page).
  if (socialMediaRow !== null) styleLabel(wsSummary, XLSX.utils.encode_cell({ r: socialMediaRow, c: 0 }), META_FILL);
  // Google isn't a real `Platform` either (see the comment where googleRow is built) — same
  // treatment as Social Media above, Google's own brand blue, no dashboard hyperlink (there's no
  // dedicated Google analytics page, just the Upload page's Google Orders (B-Arm) card).
  if (googleRow !== null) styleLabel(wsSummary, XLSX.utils.encode_cell({ r: googleRow, c: 0 }), GOOGLE_FILL);
  const meeshoErrorCell = meeshoErrorRow !== null ? wsSummary[XLSX.utils.encode_cell({ r: meeshoErrorRow, c: 0 })] : undefined;
  if (meeshoErrorCell) meeshoErrorCell.s = { font: { bold: true, color: { rgb: "B91C1C" } } };
  const sumWidths = [
    { wch: 20 }, { wch: 16 }, { wch: 16 }, { wch: 60 }, { wch: 10 },
    { wch: 13 }, { wch: 13 }, { wch: 13 }, { wch: 24 }, { wch: 13 }, { wch: 13 }, { wch: 13 }, // day block: Spend, Spend(with tax), Total Orders, Total Sales (wider header), CPC, ACOS, Ad Sales
    { wch: 13 }, { wch: 13 }, { wch: 13 }, { wch: 24 }, { wch: 13 }, { wch: 13 }, { wch: 13 }, // range block: same shape
    { wch: 10 }, { wch: 14 },
  ];
  sumWidths.splice(18, 0, { wch: 11 });
  sumWidths.splice(15, 0, { wch: 11 });
  sumWidths.splice(11, 0, { wch: 11 });
  sumWidths.splice(8, 0, { wch: 11 });
  sumWidths.splice(23, 0, { wch: 13 }, { wch: 30 }, { wch: 13 }, { wch: 30 });
  sumWidths.splice(14, 0, { wch: 13 }, { wch: 30 }, { wch: 13 }, { wch: 30 });
  sumWidths[4] = { wch: 13 }; // price: wide enough for ₹2,699.00
  wsSummary["!cols"] = sumWidths;
  const sumFormats: Record<number, string> = {
    1: CURRENCY_FMT, 2: CURRENCY_FMT, 4: CURRENCY_FMT, 5: CURRENCY_FMT, 6: CURRENCY_FMT,
    8: CURRENCY_FMT, 9: CURRENCY_FMT, 10: PERCENT_FMT, 11: CURRENCY_FMT,
    12: CURRENCY_FMT, 13: CURRENCY_FMT, 15: CURRENCY_FMT, 16: CURRENCY_FMT, 17: PERCENT_FMT, 18: CURRENCY_FMT,
    20: CURRENCY_FMT,
  };
  applyNumberFormats(wsSummary, 5, sumAoa.length, {
    ...Object.fromEntries(Object.entries(sumFormats).map(([c, f]) => [sumCol(Number(c)), f])),
    [sumCol(10) + 1]: PERCENT_FMT, [sumCol(17) + 1]: PERCENT_FMT, // TACOS
    14: CURRENCY_FMT, 16: CURRENCY_FMT, 27: CURRENCY_FMT, 29: CURRENCY_FMT, // ACOS / TACOS denominators (Ad Sales / Total Sales)
  });
  // Long titles (a SKU with no product-master entry falls back to the raw
  // marketing title) need to wrap within the column instead of overflowing
  // or reading as clipped — same fix applied to the Ad spend report sheet's
  // Product Name column below.
  for (let r = 5; r < sumAoa.length; r++) {
    const addr = XLSX.utils.encode_cell({ r, c: 3 });
    if (wsSummary[addr]) wsSummary[addr].s = { alignment: { wrapText: true, vertical: "top" } };
  }
  // Social Media block: product headings on a light fill, product and grand totals in bold (cols D–S).
  const emphasise = (r: number, fill?: string) => {
    for (let c = 3; c <= sumCol(18); c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = wsSummary[addr] ?? (wsSummary[addr] = { t: "s", v: "" });
      cell.s = { ...(cell.s ?? {}), font: { ...(cell.s?.font ?? {}), bold: true }, ...(fill ? { fill: { fgColor: { rgb: fill } } } : {}) };
    }
  };
  socialHeadRows.forEach((r) => emphasise(r, "EEF2FF"));
  socialBoldRows.forEach((r) => emphasise(r));
  // Line between the single-day block and the 7-day block, header to last data row.
  blockDivider(wsSummary, sumCol(12), sumAoa.map((row, r) => (r >= 3 && row.length >= SUM_COLS_OUT ? r : -1)).filter((r) => r >= 0));
  finalizeRatioSheet(wsSummary, wsSummaryEst);
  XLSX.utils.book_append_sheet(wb, wsSummary, "Summary");

  // ── ACOS & TACOS — platform totals (Σ spend ÷ Σ revenue; CEO rule 9 Dec 2026) ──
  // Every ratio here is computed from summed spend and summed revenue (shared overallAcos /
  // overallTacos), never an average of product ACOS. Same numbers as the mail's "Overall" lines.
  {
    const ratioOf = (r: RatioJson): Ratio => ({ value: r.value, basis: r.basis });
    const totAoa: (string | number | RatioSheetCell)[][] = [
      ["ACOS & TACOS — platform totals (Spend with Tax)", "", "", "", "", "", "", "", ""],
      ["Platform", "Window", "Ad spend (without tax)", "Ad Sales (actual)", "Ad Sales (ad orders × price)", "Ad Sales (total)", "Total sales", "ACOS", "TACOS"],
    ];
    platformSummaries.forEach((ps) => {
      if (!ps.overall) return;
      ([["day", dayLabel], ["range", rangeLabel]] as const).forEach(([w, label]) => {
        const o = ps.overall![w];
        totAoa.push([ps.platform, label, o.spend, o.adRevenue, o.derivedAdRevenue, round2(o.adRevenue + o.derivedAdRevenue), o.totalSales, ratioCell(ratioOf(o.acos)), ratioCell(ratioOf(o.tacos))]);
      });
    });
    totAoa.push([]);
    totAoa.push(["ACOS = Σ Spend ÷ Σ Ad Sales (total). Ad Sales = the ad platform's actual ad revenue; for a product with none, its ad orders × selling price (Meesho always: \"Orders by ad\" × price). The Spend ÷ price figure used for a product with spend and no ad orders is never added to Ad Sales. No spend: 0%. Blank = spend with no ad sales on file (see the Calculation audit sheet)."]);
    totAoa.push(["TACOS = Σ Spend ÷ Σ total sales of every order in the same period (Flipkart lines with no Invoice Amount count listing price × units). No spend: 0%. Blank = spend with no sales on file."]);
    const { ws: wsTot, est: wsTotEst } = ratioSheet(totAoa);
    styleHeader(wsTot, 1, 9, "1E3A8A");
    wsTot["!cols"] = [{ wch: 12 }, { wch: 26 }, { wch: 20 }, { wch: 18 }, { wch: 26 }, { wch: 18 }, { wch: 16 }, { wch: 14 }, { wch: 14 }];
    applyNumberFormats(wsTot, 2, totAoa.length, { 2: CURRENCY_FMT, 3: CURRENCY_FMT, 4: CURRENCY_FMT, 5: CURRENCY_FMT, 6: CURRENCY_FMT, 7: PERCENT_FMT, 8: PERCENT_FMT });
    finalizeRatioSheet(wsTot, wsTotEst);
    XLSX.utils.book_append_sheet(wb, wsTot, "ACOS & TACOS totals");
  }

  // ── Ad spend report sheet (every advertised product, per platform) ──
  // SKU sits ahead of Product Name so a name resolved via a fallback (or one
  // that's just wrong/ambiguous) can always be traced back to the exact SKU
  // the spend/orders were keyed on.
  const DETAIL_COLS = 13;
  const detailAoa: (string | number | null | RatioSheetCell)[][] = [];
  const detailHeaderRows: number[] = [];
  const detailLabelCells: { addr: string; platform: Platform }[] = [];
  const detailMerges: XLSX.Range[] = [];
  // ACOS / TACOS denominator + basis per advertised-product row: [day x4, range x4] (see denomCellsOf).
  const detailDenom = new Map<number, (string | number)[]>();
  // Per-row [Sell price, day Ad orders, range Ad orders], inserted as columns after the rows are
  // built (see detCol below) — same columns and sources as the Summary sheet's.
  const detailExtras = new Map<number, (string | number | RatioSheetCell)[]>();
  /** ACOS cells holding Spend ÷ 1 (no sales), original column index — shown as the amount, not a %. */
  const detailPlainAcos: { r: number; c: number }[] = [];
  adPlatforms.forEach(({ platform, products }) => {
    // Sorted by day ACOS descending (worst first) — same metric/direction as the Summary
    // sheet's "Worst ACOS product" shortlist, so a reader doesn't have to reconcile two
    // different orderings for the same numbers across sheets.
    // Grouped by resolved product name first — a product's 4-5 SKU variants
    // (per the product-master table) merge into one row with summed spend/
    // orders, instead of printing once per SKU with the name repeated.
    // Scoped to products with actual ad spend in the range — same bar the
    // Summary sheet's per-platform totals already use. A product that only
    // ever sold organically (₹0 spend, real order units) previously still
    // printed here with Spend/CPC/ACOS all reading 0, which isn't an "ad"
    // row at all: against a hand-built reference report, these purely-organic
    // rows were the single biggest source of mismatch — they inflated this
    // sheet's Orders total ~40-60% above what an ad-spend-only view shows.
    const rows = groupProductsByName([...products.values()], masterSkuidsByName, skuToMasterSkuidName)
      .filter((p) => spendTax(p.range) > 0)
      .sort((a, b) => acosSortRank(b.day, b.price, listingPriceFor(platform, b.sku)) - acosSortRank(a.day, a.price, listingPriceFor(platform, a.sku)));
    detailLabelCells.push({ addr: XLSX.utils.encode_cell({ r: detailAoa.length, c: 0 }), platform });
    detailAoa.push([platform, ...Array(DETAIL_COLS - 1).fill("")]);
    detailAoa.push(Array(DETAIL_COLS).fill(""));
    const groupRow = detailAoa.length;
    detailHeaderRows.push(groupRow);
    detailAoa.push(["SKU(s)", "Product Name", "Price", dayLabel, "", "", "", "", rangeLabel, "", "", "", ""]);
    detailAoa.push(["", "", "", ...METRIC_NAMES, ...METRIC_NAMES]);
    detailMerges.push(
      { s: { r: groupRow, c: 0 }, e: { r: groupRow + 1, c: 0 } },
      { s: { r: groupRow, c: 1 }, e: { r: groupRow + 1, c: 1 } },
      { s: { r: groupRow, c: 2 }, e: { r: groupRow + 1, c: 2 } },
      { s: { r: groupRow, c: 3 }, e: { r: groupRow, c: 7 } },
      { s: { r: groupRow, c: 8 }, e: { r: groupRow, c: 12 } },
    );
    detailExtras.set(groupRow, ["Sell price", "", ""]);
    detailExtras.set(groupRow + 1, ["", "Ad orders", "Ad orders", "TACOS", "TACOS"]);
    rows.forEach((p) => {
      detailExtras.set(detailAoa.length, [sellPriceCell(p.day), adOrdersCell(p.day), adOrdersCell(p.range), tacosText(p.day, p.price), tacosText(p.range, p.price)]);
      detailDenom.set(detailAoa.length, [...denomCellsOf(p.day, p.price), ...denomCellsOf(p.range, p.price)]);
      detailAoa.push([p.sku, ...productAoaRow(p, listingPriceFor(platform, p.sku))]);
    });
    if (!rows.length) detailAoa.push(["(no advertised products with activity in range)", ...Array(DETAIL_COLS - 1).fill("")]);
    detailAoa.push([]);
  });

  // Social Media (Meta Ads) — same column layout as the platform blocks above, one row per product
  // (same rows as the Summary sheet), with the Meta campaign name(s) in the first column instead of
  // SKUs. CPC stays blank: Meta's export carries spend only. Orders and ACOS are the Meta channel's own
  // (same figure as the Summary sheet), on the first row and merged down.
  let socialDetailLabelRow: number | null = null;
  if (socialMediaProducts.length) {
    socialDetailLabelRow = detailAoa.length;
    detailAoa.push(["Social Media (Meta)", ...Array(DETAIL_COLS - 1).fill("")]);
    detailAoa.push(Array(DETAIL_COLS).fill(""));
    const groupRow = detailAoa.length;
    detailHeaderRows.push(groupRow);
    detailAoa.push(["Campaign(s)", "Product Name", "Price", dayLabel, "", "", "", "", rangeLabel, "", "", "", ""]);
    detailAoa.push(["", "", "", ...METRIC_NAMES, ...METRIC_NAMES]);
    detailMerges.push(
      { s: { r: groupRow, c: 0 }, e: { r: groupRow + 1, c: 0 } },
      { s: { r: groupRow, c: 1 }, e: { r: groupRow + 1, c: 1 } },
      { s: { r: groupRow, c: 2 }, e: { r: groupRow + 1, c: 2 } },
      { s: { r: groupRow, c: 3 }, e: { r: groupRow, c: 7 } },
      { s: { r: groupRow, c: 8 }, e: { r: groupRow, c: 12 } },
    );
    detailExtras.set(groupRow, ["Sell price", "", ""]);
    detailExtras.set(groupRow + 1, ["", "Ad orders", "Ad orders", "TACOS", "TACOS"]);
    const firstProductRow = detailAoa.length;
    socialMediaProducts.forEach((_p, i) => detailExtras.set(firstProductRow + i, ["–", i === 0 ? metaDayOrders : "", i === 0 ? metaRangeOrders : ""]));
    socialMediaProducts.forEach((p, i) => detailAoa.push([
      p.campaigns.join(", "), p.product, p.price || "",
      round2(p.dayAgg.spend), round2(spendTax(p.dayAgg)), i === 0 ? metaDayOrders : "", "", i === 0 ? metaDayAcos ?? BLANK : "",
      round2(p.rangeAgg.spend), round2(spendTax(p.rangeAgg)), i === 0 ? metaRangeOrders : "", "", i === 0 ? metaRangeAcos ?? BLANK : "",
    ]));
    if (socialMediaProducts.length > 1) {
      [5, 7, 10, 12].forEach((c) => detailMerges.push({ s: { r: firstProductRow, c }, e: { r: firstProductRow + socialMediaProducts.length - 1, c } }));
    }
    detailAoa.push([]);
  }

  // Google (direct/website) orders — appended as its own small Product/Quantity/Price/Sales
  // section, same shape as the "B Arm orders"/"Meesho (B Arm) orders" leaderboards elsewhere in
  // this workbook, rather than forced into the ad-spend column layout above: Spend/CPC/ACOS don't
  // exist for this channel, and every platform block above is filtered to spend > 0 (every Google
  // row would fail that and print as "no advertised products with activity"). Scoped to this
  // report's date/range window by order_date, same as fetchGoogleOrders's Summary-row figures.
  let googleDetailLabelRow: number | null = null;
  let googleDetailHeaderRow: number | null = null;
  if (googleDetailRows.length) {
    // Google Ads per product, same columns as Social Media above, with the single day and 7 days
    // (26 Nov 2026, seller's request). Orders / ACOS = that product's Google Ads-click Shopify orders.
    googleDetailLabelRow = detailAoa.length;
    detailAoa.push(["Google", ...Array(DETAIL_COLS - 1).fill("")]);
    detailAoa.push(Array(DETAIL_COLS).fill(""));
    const groupRow = detailAoa.length;
    detailHeaderRows.push(groupRow);
    detailAoa.push(["Campaign(s)", "Product Name", "Price", dayLabel, "", "", "", "", rangeLabel, "", "", "", ""]);
    detailAoa.push(["", "", "", ...METRIC_NAMES, ...METRIC_NAMES]);
    detailMerges.push(
      { s: { r: groupRow, c: 0 }, e: { r: groupRow + 1, c: 0 } },
      { s: { r: groupRow, c: 1 }, e: { r: groupRow + 1, c: 1 } },
      { s: { r: groupRow, c: 2 }, e: { r: groupRow + 1, c: 2 } },
      { s: { r: groupRow, c: 3 }, e: { r: groupRow, c: 7 } },
      { s: { r: groupRow, c: 8 }, e: { r: groupRow, c: 12 } },
    );
    detailExtras.set(groupRow, ["Sell price", "", ""]);
    detailExtras.set(groupRow + 1, ["", "Ad orders", "Ad orders", "TACOS", "TACOS"]);
    googleDetailRows.forEach((g) => {
      detailExtras.set(detailAoa.length, g.extra);
      g.plainAcosCols.forEach((c) => detailPlainAcos.push({ r: detailAoa.length, c }));
      detailAoa.push(g.cells);
    });
    detailAoa.push([]);
  }
  if (googleOrders.perProduct.length) {
    if (googleDetailLabelRow === null) {
      googleDetailLabelRow = detailAoa.length;
      detailAoa.push(["Google"]);
    } else {
      detailAoa.push([`All website orders, ${rangeLabel}`]);
    }
    googleDetailHeaderRow = detailAoa.length;
    detailAoa.push(["Product", "Quantity", "Price", "Sales"]);
    googleOrders.perProduct.forEach((p) => detailAoa.push([p.name, p.quantity, round2(p.price), round2(p.quantity * p.price)]));
    detailAoa.push([]);
  }

  // Insert Ad orders after each block's Orders and TACOS after each block's ACOS (original index ->
  // new; the range TACOS is the new last column). No Sell price column since 7 Dec 2026 (user).
  const detCol0 = (c: number) => c + (c >= 6 ? 1 : 0) + (c >= 8 ? 1 : 0) + (c >= 11 ? 1 : 0);
  // Final layout: day block 3-13 (..., TACOS 9, ACOS denom. 10, ACOS basis 11, TACOS denom. 12, TACOS basis 13),
  // range block 14-24 (same shape); the denominators sit after each block's TACOS.
  const detCol = (c: number) => detCol0(c) + (c >= 8 ? 4 : 0);
  detailAoa.forEach((row, r) => {
    if (row.length < DETAIL_COLS) return;
    const [, adDay = "", adRange = "", tacosDay = "", tacosRange = ""] = detailExtras.get(r) ?? [];
    row.splice(13, 0, tacosRange);
    row.splice(11, 0, adRange);
    row.splice(8, 0, tacosDay);
    row.splice(6, 0, adDay);
    // Denominator + basis cells: the metric header row carries the names, product rows their values.
    const isMetricHeader = row[3] === METRIC_NAMES[0];
    const den = isMetricHeader ? SUM_DENOM_HEADERS : (detailDenom.get(r) ?? Array(8).fill(""));
    row.splice(17, 0, ...den.slice(4, 8));
    row.splice(10, 0, ...den.slice(0, 4));
  });
  // A block's group header (day 3-7, range 8-12) also spans its TACOS and denominator columns.
  detailMerges.forEach((m) => {
    const origS = m.s.c, origE = m.e.c;
    const wide = m.s.c !== m.e.c && (m.e.c === 7 || m.e.c === 12);
    m.s.c = detCol(m.s.c);
    m.e.c = detCol(m.e.c) + (wide ? 1 : 0);
    if (origS === 3 && origE === 7) m.e.c = 13;
    if (origS === 8 && origE === 12) { m.s.c = 14; m.e.c = 24; }
  });
  const DETAIL_COLS_OUT = detCol(DETAIL_COLS - 1) + 2 + 8; // + the range TACOS and 8 denominator/basis columns
  const { ws: wsDetail, est: wsDetailEst } = ratioSheet(detailAoa);
  wsDetail["!merges"] = detailMerges;
  detailLabelCells.forEach(({ addr, platform }) => styleLabel(wsDetail, addr, PLATFORM_FILL[platform]));
  detailHeaderRows.forEach((row) => { styleHeader(wsDetail, row, DETAIL_COLS_OUT, "312E81"); styleHeader(wsDetail, row + 1, DETAIL_COLS_OUT, "312E81"); });
  if (socialDetailLabelRow !== null) styleLabel(wsDetail, XLSX.utils.encode_cell({ r: socialDetailLabelRow, c: 0 }), META_FILL);
  if (googleDetailLabelRow !== null) styleLabel(wsDetail, XLSX.utils.encode_cell({ r: googleDetailLabelRow, c: 0 }), GOOGLE_FILL);
  if (googleDetailHeaderRow !== null) styleHeader(wsDetail, googleDetailHeaderRow, 4, "312E81");
  wsDetail["!cols"] = [{ wch: 30 }, { wch: 60 }, { wch: 13 }, { wch: 13 }, ...Array.from({ length: DETAIL_COLS_OUT - 4 }, () => ({ wch: 13 }))];
  // Basis text columns (denominator basis labels) need room: day 11 / 13, range 22 / 24.
  for (const c of [11, 13, 22, 24]) wsDetail["!cols"]![c] = { wch: 30 };
  const detailFormats: Record<number, string> = {
    2: CURRENCY_FMT, 3: CURRENCY_FMT, 4: CURRENCY_FMT, 6: CURRENCY_FMT, 7: PERCENT_FMT,
    8: CURRENCY_FMT, 9: CURRENCY_FMT, 11: CURRENCY_FMT, 12: PERCENT_FMT,
  };
  applyNumberFormats(wsDetail, 0, detailAoa.length, {
    ...Object.fromEntries(Object.entries(detailFormats).map(([c, f]) => [detCol(Number(c)), f])),
    [detCol(7) + 1]: PERCENT_FMT, [detCol(12) + 1]: PERCENT_FMT, // TACOS
    10: CURRENCY_FMT, 12: CURRENCY_FMT, 21: CURRENCY_FMT, 23: CURRENCY_FMT, // ACOS / TACOS denominators (Ad Sales / Total Sales)
  });
  // (detailPlainAcos: since 27 Nov these no-sales ACOS cells are ordinary percentages — no special format.)
  // Long titles (a SKU with no product-master entry falls back to the raw
  // marketing title) need to wrap within the column instead of overflowing —
  // same for the SKU(s) column now that a merged product row can list several
  // comma-joined SKU variants.
  for (let r = 0; r < detailAoa.length; r++) {
    [0, 1].forEach((c) => {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (wsDetail[addr] && wsDetail[addr].v) wsDetail[addr].s = { ...wsDetail[addr].s, alignment: { wrapText: true, vertical: "top" } };
    });
  }
  // Line between the single-day block and the 7-day block, on every row of each block.
  blockDivider(wsDetail, detCol(8), detailAoa.map((row, r) => (row.length >= DETAIL_COLS_OUT ? r : -1)).filter((r) => r >= 0));
  finalizeRatioSheet(wsDetail, wsDetailEst);
  XLSX.utils.book_append_sheet(wb, wsDetail, "Ad spend report");

  // ── SKU Wise Report — flat, per-SKU (ungrouped) listing across all platforms ──
  // Unlike "Ad spend report" above (which merges every SKU variant of a product into one row via
  // groupProductsByName), this sheet keeps one row per actual SKU — added alongside it at the
  // seller's request, not replacing it, so a SKU's own individual numbers can be sorted/filtered
  // directly by Platform or Price. Every metric is split into its own single-day and 7-day-range
  // pair of columns (same dayLabel/rangeLabel two-row header pattern as the Ad spend report sheet
  // above), per the seller's explicit request that this sheet stop being range-only. Total Sales:
  // Amazon/Flipkart use real per-order revenue (WindowAgg.revenue — SUM(item-price x quantity) /
  // SUM(Invoice Amount) across this SKU's own non-cancelled order rows); Meesho stays on the flat
  // Price x Orders(units) estimate, at the seller's explicit choice (also still what the B Arm
  // orders / Meesho leaderboard sheets elsewhere in this workbook use). ACOS uses the same
  // computeAcos as every other sheet (Ad Spend / Ad-Attributed Sales when on file, falling back to
  // Total Sales otherwise — see computeAcos's own comment). Total Ad Sales / Total Ad Orders are
  // each platform's own ad-attributed sales/orders figures — the same ones ACOS is computed from —
  // surfaced here directly so a reader can see the ACOS denominator, not just the ratio: Amazon's
  // Sponsored Products "7 Day Total Sales"/"7 Day Total Orders" (blank when a SKU has no Sponsored
  // Products row at all, i.e. SB/SD-only spend, matching Amazon's own raw export convention);
  // Flipkart's ads-export "Total Revenue"/direct+indirect Units Sold; Meesho's ad report's own
  // "Orders by ad" count, and that count x Price for Ad Sales (Meesho's ad export has no ₹ sales
  // figure directly).
  const SKU_WISE_METRIC_NAMES = ["Spend (without tax)", "Spend (with tax)", "Orders", "Total Sales", "CPC", "ACOS", "TACOS", "Total Ad Sales", "Total Ad Orders", "ACOS denominator (Ad Sales used)", "ACOS basis", "TACOS denominator (Total Sales used)", "TACOS basis"];
  const SKU_WISE_COLS = 3 + SKU_WISE_METRIC_NAMES.length * 2;
  const skuWiseRows: (string | number | null | RatioSheetCell)[][] = [];
  adPlatforms.forEach(({ platform, products, revenueRangeBySku }) => {
    [...products.values()]
      .filter((p) => spendTax(p.range) > 0)
      .forEach((p) => {
        // Every platform (Amazon/Flipkart/Meesho alike) now uses the real per-order revenue sum —
        // see fetchMeeshoProducts's own comment on why Meesho's day.revenue/revenueRangeBySku are
        // sourced from each order row's raw Supplier Listed Price, not priceBySku. Day uses
        // p.day.revenue directly — the same field revenueRangeBySku's range figure is itself
        // sourced from, just not exposed as its own returned Map for the day window.
        // Total Sales = the TACOS denominator (windowTotalSales): real order revenue of every order.
        // Meesho's ad view keeps it in totalSales (its Orders column is ad orders, see meeshoAdView).
        void revenueRangeBySku;
        const dayTotalSales = windowTotalSales(p.day, p.price).value;
        const rangeTotalSales = windowTotalSales(p.range, p.price).value;
        const dayAdSales =
          platform === "Amazon" ? (p.day.adAttributedSales !== undefined ? round2(p.day.adAttributedSales) : null)
          : platform === "Flipkart" ? round2(p.day.adSales || 0)
          : round2((p.day.adOrders || 0) * p.price);
        const rangeAdSales =
          platform === "Amazon" ? (p.range.adAttributedSales !== undefined ? round2(p.range.adAttributedSales) : null)
          : platform === "Flipkart" ? round2(p.range.adSales || 0)
          : round2((p.range.adOrders || 0) * p.price);
        const dayAdOrders = platform === "Amazon" ? (p.day.adOrders !== undefined ? p.day.adOrders : null) : p.day.adOrders || 0;
        const rangeAdOrders = platform === "Amazon" ? (p.range.adOrders !== undefined ? p.range.adOrders : null) : p.range.adOrders || 0;
        // Denominator and basis: the exact sales each ratio divided by (windowAcos / windowTacos), so a
        // derived or fallback denominator is shown with its own basis, not hidden behind the ratio.
        const denomCells = (w: WindowAgg) => {
          const ac = windowAcos(w, p.price), tc = windowTacos(w, p.price);
          return [round2(ac.denominator ?? 0), basisLabel(ac.basis), round2(tc.denominator ?? 0), basisLabel(tc.basis)];
        };
        skuWiseRows.push([
          p.sku, platform, priceCell(p.price),
          round2(p.day.spend), round2(spendTax(p.day)), p.day.units, round2(dayTotalSales), round2(computeCpc(p.day)), acosText(p.day, p.price), tacosText(p.day, p.price), dayAdSales, dayAdOrders, ...denomCells(p.day),
          round2(p.range.spend), round2(spendTax(p.range)), p.range.units, round2(rangeTotalSales), round2(computeCpc(p.range)), acosText(p.range, p.price), tacosText(p.range, p.price), rangeAdSales, rangeAdOrders, ...denomCells(p.range),
        ]);
      });
  });
  // Highest range Total Sales first, across every platform — the point of a flat, per-SKU sheet is
  // to see top sellers regardless of which platform they're on. Index 14 = range Total Sales,
  // per SKU_WISE_METRIC_NAMES's position in the range block (cols 11-18, Total Sales is 4th).
  const SKU_WISE_RANGE_TOTAL_SALES_COL = 3 + SKU_WISE_METRIC_NAMES.length + SKU_WISE_METRIC_NAMES.indexOf("Total Sales");
  skuWiseRows.sort((a, b) => Number(b[SKU_WISE_RANGE_TOTAL_SALES_COL]) - Number(a[SKU_WISE_RANGE_TOTAL_SALES_COL]));
  const skuWiseAoa: (string | number | null | RatioSheetCell)[][] = [
    ["", "", "", dayLabel, ...Array(SKU_WISE_METRIC_NAMES.length - 1).fill(""), rangeLabel, ...Array(SKU_WISE_METRIC_NAMES.length - 1).fill("")],
    ["SKU ID", "Platform", "Price", ...SKU_WISE_METRIC_NAMES, ...SKU_WISE_METRIC_NAMES],
    ...skuWiseRows,
  ];
  const { ws: wsSkuWise, est: wsSkuWiseEst } = ratioSheet(skuWiseAoa);
  wsSkuWise["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 1, c: 0 } },
    { s: { r: 0, c: 1 }, e: { r: 1, c: 1 } },
    { s: { r: 0, c: 2 }, e: { r: 1, c: 2 } },
    { s: { r: 0, c: 3 }, e: { r: 0, c: 2 + SKU_WISE_METRIC_NAMES.length } },
    { s: { r: 0, c: 3 + SKU_WISE_METRIC_NAMES.length }, e: { r: 0, c: 2 + SKU_WISE_METRIC_NAMES.length * 2 } },
  ];
  styleHeader(wsSkuWise, 0, SKU_WISE_COLS, "312E81");
  styleHeader(wsSkuWise, 1, SKU_WISE_COLS, "312E81");
  wsSkuWise["!views"] = [{ state: "frozen", ySplit: 2 }];
  wsSkuWise["!cols"] = [
    { wch: 24 }, { wch: 10 }, { wch: 10 },
    ...Array.from({ length: SKU_WISE_METRIC_NAMES.length * 2 }, () => ({ wch: 14 })),
  ];
  const dayBlockStart = 3;
  const rangeBlockStart = 3 + SKU_WISE_METRIC_NAMES.length;
  applyNumberFormats(wsSkuWise, 2, skuWiseAoa.length, {
    2: CURRENCY_FMT,
    [dayBlockStart]: CURRENCY_FMT, [dayBlockStart + 1]: CURRENCY_FMT, [dayBlockStart + 3]: CURRENCY_FMT,
    [dayBlockStart + 4]: CURRENCY_FMT, [dayBlockStart + 5]: PERCENT_FMT, [dayBlockStart + 6]: PERCENT_FMT, [dayBlockStart + 7]: CURRENCY_FMT,
    [rangeBlockStart]: CURRENCY_FMT, [rangeBlockStart + 1]: CURRENCY_FMT, [rangeBlockStart + 3]: CURRENCY_FMT,
    [rangeBlockStart + 4]: CURRENCY_FMT, [rangeBlockStart + 5]: PERCENT_FMT, [rangeBlockStart + 6]: PERCENT_FMT, [rangeBlockStart + 7]: CURRENCY_FMT,
  });
  finalizeRatioSheet(wsSkuWise, wsSkuWiseEst);
  if (!skuWiseRows.length) XLSX.utils.sheet_add_aoa(wsSkuWise, [["(no advertised SKUs with activity in range)"]], { origin: { r: 2, c: 0 } });
  XLSX.utils.book_append_sheet(wb, wsSkuWise, "SKU Wise Report");

  // ── Ad Status Report — product name x platform, best-effort name match ──
  // No cross-platform SKU/product mapping exists in this dashboard, so a
  // product is matched across Amazon and Flipkart purely by its (lowercased,
  // trimmed) product name. Two listings with slightly different titles on the
  // two platforms will show as two separate rows rather than one. 1/0 per
  // platform means "this platform has real ad Spend (with tax) on this
  // product this range" (adStatusHasSpend, i.e. spendTax(a) > 0) — strictly
  // spend, per the seller's later, explicit instruction ("spend aakirtha 1,
  // illana 0, avlaotha"), NOT real Sales/Orders and not raw Impressions. A
  // product can have real orders on a platform with zero ad spend there that
  // window (organic sales) and correctly reads as 0 here now.
  const statusKey = (name: string) => name.trim().toLowerCase();
  const statusNames = new Map<string, string>(); // key -> display name
  const statusHasSpend: Record<Platform, Set<string>> = { Amazon: new Set(), Flipkart: new Set(), Meesho: new Set() };
  platforms.forEach(({ platform, products }) => {
    products.forEach((p) => {
      const key = statusKey(p.name);
      if (!statusNames.has(key)) statusNames.set(key, p.name);
      if (adStatusHasSpend(p.range)) statusHasSpend[platform].add(key);
    });
  });
  const statusAoa: (string | number)[][] = [["Product", "Amazon", "Flipkart", "Meesho"]];
  // Live-everywhere products first (3 platforms → 2 → 1 → 0), alphabetical within each
  // count so a reader scans down to find where a product with fewer live platforms sits,
  // rather than hunting alphabetically through all 273 rows for the ones running nowhere.
  const liveCount = (key: string) =>
    (statusHasSpend.Amazon.has(key) ? 1 : 0) + (statusHasSpend.Flipkart.has(key) ? 1 : 0) + (statusHasSpend.Meesho.has(key) ? 1 : 0);
  [...statusNames.entries()]
    .sort((a, b) => liveCount(b[0]) - liveCount(a[0]) || a[1].localeCompare(b[1]))
    .forEach(([key, name]) => {
      statusAoa.push([name, statusHasSpend.Amazon.has(key) ? 1 : 0, statusHasSpend.Flipkart.has(key) ? 1 : 0, statusHasSpend.Meesho.has(key) ? 1 : 0]);
    });
  const wsStatus = XLSX.utils.aoa_to_sheet(statusAoa);
  styleHeader(wsStatus, 0, 4, "312E81");
  wsStatus["!cols"] = [{ wch: 60 }, { wch: 10 }, { wch: 10 }, { wch: 10 }];
  wsStatus["!views"] = [{ state: "frozen", ySplit: 1 }];
  XLSX.utils.book_append_sheet(wb, wsStatus, "Ad Status Report");

  // ── Action Sheet — products over the 14% trailing-7-day ACOS threshold, worst first.
  // Spend/Orders/ACOS are ALL the 7-day range window here (unlike every other sheet's "Spend
  // (date)" columns, which are the single reporting day) — showing the single day's spend/orders
  // next to a 7-day ACOS produced rows like "₹0.00 spend, 91% ACOS" for a SKU with no activity
  // today but real spend earlier in the week, which read as wrong even though it wasn't. The
  // Summary sheet nearby is where the single-day figures still live.
  // Campaign Name + SKU ID replace the Product column (per the seller's own request) — Campaign
  // Name comes from enrichOptimizationActionRows's sku->campaign resolution above and is only
  // populated for rows that matched a real campaign in the uploaded ad-spend data; a row with no
  // match (e.g. Meesho, which has no campaign data in this app at all, or a SKU that didn't appear
  // in any campaign row) shows "-" rather than a guessed campaign name.
  const actionAoa: (string | number | RatioSheetCell)[][] = [
    ["Platform", "Campaign Name", "SKU ID", "Price", `Spend (${dotDate(range.start)} to ${dotDate(endDate)})`, `Spend with tax (${dotDate(range.start)} to ${dotDate(endDate)})`, "Orders", `ACOS (${dotDate(range.start)} to ${dotDate(endDate)})`, "Recommended Action"],
  ];
  [...actionRows]
    .sort((a, b) => b.acos - a.acos)
    .forEach((r) => actionAoa.push([
      r.platform, r.campaign || "-", r.sku, priceCell(r.price), r.spend, r.spendTax, r.orders,
      // The residual sentinel (see actionSheetAcos) blanks here instead of rendering as a literal
      // "999%" — same convention acosCell uses everywhere else in this workbook.
      r.acosRatio ? ratioCell(r.acosRatio) : r.acos === pct(ACOS_UNDEFINED_SENTINEL) ? BLANK : r.acos,
      r.action,
    ]));
  if (!actionRows.length) actionAoa.push(["(no products over the 14% 7-day ACOS threshold)", "", "", "", "", "", "", "", ""]);
  const { ws: wsAction, est: wsActionEst } = ratioSheet(actionAoa);
  styleHeader(wsAction, 0, 9, "B91C1C");
  wsAction["!cols"] = [{ wch: 12 }, { wch: 34 }, { wch: 20 }, { wch: 10 }, { wch: 14 }, { wch: 16 }, { wch: 10 }, { wch: 16 }, { wch: 32 }];
  wsAction["!views"] = [{ state: "frozen", ySplit: 1 }];
  applyNumberFormats(wsAction, 1, actionAoa.length, { 3: CURRENCY_FMT, 4: CURRENCY_FMT, 5: CURRENCY_FMT, 7: PERCENT_FMT });
  finalizeRatioSheet(wsAction, wsActionEst);
  XLSX.utils.book_append_sheet(wb, wsAction, "Action Sheet");

  // ── Low Spend Campaigns — single reporting day, both platforms ──
  const lowSpend: CampaignSpendRow[] = [...amz.campaigns, ...fk.campaigns, ...ms.campaigns]
    .filter((c) => c.spend <= LOW_SPEND_THRESHOLD)
    .sort((a, b) => a.spend - b.spend);
  const lowAoa: (string | number)[][] = [["Platform", "Campaign Name", `Spend (${dotDate(endDate)})`]];
  lowSpend.forEach((c) => lowAoa.push([c.platform, c.campaign, round2(c.spend)]));
  if (!lowSpend.length) lowAoa.push(["(no campaigns at or under the threshold)", "", ""]);
  const wsLow = XLSX.utils.aoa_to_sheet(lowAoa);
  styleHeader(wsLow, 0, 3, "6B7280");
  wsLow["!cols"] = [{ wch: 12 }, { wch: 50 }, { wch: 16 }];
  wsLow["!views"] = [{ state: "frozen", ySplit: 1 }];
  applyNumberFormats(wsLow, 1, lowAoa.length, { 2: CURRENCY_FMT });
  XLSX.utils.book_append_sheet(wb, wsLow, "Low Spend Campaigns");

  // ── Raw per-platform sheets — mirrors the hand-built workbook's own
  // Amazon Spend / Amazon orders / Flipkart Spend / Flipkart Orders /
  // Meesho (B Arm) Spend / Meesho (B Arm) orders tabs, so anyone reconciling
  // this report against the raw upload doesn't have to go find the original
  // file — it's sitting right here, unmodified. ──
  // Every ad line behind the Amazon totals (9 Dec 2026): SKU lines, SKU-less Sponsored Brands/Display lines
  // and the SB/SD card rows used, each with its Source — Σ "Spend (counted)" = the Amazon range spend.
  rawRowsToSheet(wb, "Amazon Spend", amz.spendSheet.rows);
  rawRowsToSheet(wb, "Amazon orders", amz.orderRows);
  rawRowsToSheet(wb, "Flipkart Spend", fk.fsnRows);
  rawRowsToSheet(wb, "Flipkart Orders", fk.orderRows);
  const meeshoEmptyText = (table: string): string | undefined => {
    const err = ms.loadErrors.find((e) => e.startsWith(`${table}:`));
    return err ? `⚠ Could not load Meesho data — ${err}. This is a database/query error, not an empty day: regenerate the report once it's fixed.` : undefined;
  };
  rawRowsToSheet(wb, "Meesho (B Arm) Spend", ms.adsRows, undefined, meeshoEmptyText("barm_daily_ms_barm_ads"));
  // Meesho orders also gets a Product/Quantity/Price/Sales leaderboard next to
  // the raw dump — same shape and formula (Sales = Price x range Quantity) as
  // the cross-platform "B Arm orders" sheet below, scoped to just Meesho here,
  // matching the seller's own hand-built workbook's Meesho orders tab.
  const meeshoLeaderboardRows = groupProductsByName([...ms.products.values()], undefined, skuToMasterSkuidName)
    .filter((p) => p.range.units > 0)
    .sort((a, b) => b.range.units * b.price - a.range.units * a.price)
    .map((p): (string | number)[] => [p.name, p.range.units, p.price, round2(p.price * p.range.units)]);
  rawRowsToSheet(wb, "Meesho (B Arm) orders", ms.orderRows, {
    header: ["Product", "Quantity", "Price", "Sales"],
    rows: meeshoLeaderboardRows,
    currencyCols: [2, 3],
  }, meeshoEmptyText("meesho_barm_ord + barm_daily_ms_barm_orders"));

  // ── B Arm orders — Google's own Product/Date/Quantity/Price/Sales
  // breakdown, one row per day per product across the full 7-day range —
  // per the seller's later, explicit instruction, this sheet is Google-only
  // now, replacing an earlier Amazon/Flipkart/Meesho cross-platform merge
  // that used to live here (Amazon/Flipkart/Meesho are still shown on every
  // other sheet — Ad spend report, SKU Wise Report, Summary, etc. — just not
  // here anymore). A first version of this sheet was single-day/no-date; the
  // seller then asked for the full range with a Date column instead, so a
  // reader can see exactly which day contributed what, rather than either a
  // single day or a dateless range aggregate. googleOrders.dailyPerProduct is
  // one row per (date, product) already sorted date-then-name (see
  // fetchGoogleOrders's own comment) — deliberately NOT the range-scoped,
  // per-product-only perProduct the Ad spend report sheet's separate Google
  // detail table still uses.
  const bArmAoa: (string | number)[][] = [["Product", "Date", "Quantity", "Price", "Sales"]];
  googleOrders.dailyPerProduct
    .filter((p) => p.quantity > 0)
    .forEach((p) => bArmAoa.push([p.name, dotDate(p.date), p.quantity, round2(p.price), round2(p.quantity * p.price)]));
  const wsBArm = XLSX.utils.aoa_to_sheet(bArmAoa);
  styleHeader(wsBArm, 0, 5, "6B7280");
  wsBArm["!cols"] = [{ wch: 60 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 14 }];
  wsBArm["!views"] = [{ state: "frozen", ySplit: 1 }];
  applyNumberFormats(wsBArm, 1, bArmAoa.length, { 3: CURRENCY_FMT, 4: CURRENCY_FMT });
  XLSX.utils.book_append_sheet(wb, wsBArm, "B Arm orders");

  // ── Calculation audit (internal): how every ACOS / TACOS was obtained, per SKU and window, plus the
  // platform totals. Missing prices are listed here and named on the Notes sheet. ──
  const auditRows: AuditRow[] = [];
  const auditWindows = [["day", `Day ${dayLabel}`], ["range", `Range ${rangeLabel}`]] as const;
  adPlatforms.forEach(({ platform, products }) => {
    [...products.values()]
      .filter((p) => spendTax(p.range) > 0)
      .sort((a, b) => b.range.spend - a.range.spend)
      .forEach((p) => auditWindows.forEach(([w, label]) => {
        const a = p[w];
        const actual = windowAdRevenue(a);
        auditRows.push({
          platform, window: label, sku: p.sku, name: p.name, sellingPrice: p.price, spend: a.spend,
          adSales: actual > 0 ? actual : (a.adOrders || 0) * (p.price > 0 ? p.price : 0),
          totalSales: windowTotalSales(a, p.price).value,
          acos: windowAcos(a, p.price), tacos: windowTacos(a, p.price),
        });
      }));
  });
  const auditTotalRows: AuditRow[] = [];
  platformSummaries.forEach((ps) => {
    if (!ps.overall) return;
    auditWindows.forEach(([w, label]) => {
      const o = ps.overall![w];
      const adSales = round2(o.adRevenue + o.derivedAdRevenue);
      auditTotalRows.push({
        platform: ps.platform, window: label, sku: "PLATFORM TOTAL", name: "Σ spend ÷ Σ sales", sellingPrice: 0, spend: o.spend, adSales, totalSales: o.totalSales,
        acos: { value: o.acos.value, basis: o.acos.basis, denominator: adSales }, tacos: { value: o.tacos.value, basis: o.tacos.basis, denominator: o.totalSales },
      });
    });
  });
  const missingPrice = [...new Map(missingPriceRows(auditRows).map((r) => [`${r.platform}|${r.sku}`, r] as [string, AuditRow])).values()];
  // Raw "Amazon Spend" sheet reconciliation: Σ its counted spend = the Amazon range spend on Summary / totals.
  const amazonRangeSpend = platformSummaries.find((ps) => ps.platform === "Amazon")?.rangeSpend ?? 0;
  const amazonRangeAdSales = platformSummaries.find((ps) => ps.platform === "Amazon")?.overall?.range.adRevenue ?? 0;
  const spendSheetBySource = new Map<string, number>();
  amz.spendSheet.rows.forEach((r) => { const k = String(r.raw.Source ?? ""); spendSheetBySource.set(k, (spendSheetBySource.get(k) || 0) + 1); });
  const spendSheetMatches = Math.abs(round2(amz.spendSheet.spend) - amazonRangeSpend) < 0.01;
  const amazonSpendReconLine =
    `Amazon Spend sheet (raw): ${amz.spendSheet.rows.length} lines (${[...spendSheetBySource].map(([k, v]) => `${k} ${v}`).join(", ") || "none"}) — every line the Amazon figures count: SKU lines, SKU-less Sponsored Brands/Display lines and the SB/SD campaign-card rows used, with their Source. ` +
    `Σ "Spend (counted)" ₹${round2(amz.spendSheet.spend).toFixed(2)} ${spendSheetMatches ? "=" : "≠ ⚠ (please report)"} Amazon spend for the range ₹${amazonRangeSpend.toFixed(2)} (Summary / ACOS & TACOS totals). ` +
    `Σ "Sales (counted)" ₹${round2(amz.spendSheet.sales).toFixed(2)}; Amazon Ad Sales (actual) on the totals sheet ₹${round2(amazonRangeAdSales).toFixed(2)} — the difference is the ad sales of SB/SD campaigns with no SKU mapping (₹${round2(amz.unmappedSales).toFixed(2)}, in no product) and of SKUs with no ad spend in the range.`;

  // ── Notes ──
  const wsNotes = XLSX.utils.aoa_to_sheet([
    ["Ad Spend Report — methodology"],
    [""],
    [`Generated for ${accountName || "this account"} · reporting day ${dotDate(endDate)} · range ${dotDate(range.start)} to ${dotDate(endDate)} (${rangeDays} days)`],
    [""],
    ...(amazonSpendWarnings.length
      ? [
          [
            "⚠ AMAZON BRAND/DISPLAY SPEND NOT IN THE FIGURES BELOW — " +
              `unmapped: ₹${round2(amz.unmappedSpend).toFixed(2)} over the range (₹${round2(amz.unmappedSpendDay).toFixed(2)} on ${dotDate(endDate)}), before tax. ` +
              "No product row carries it (the Amazon Σ spend, ACOS and TACOS on the ACOS & TACOS totals sheet do). Fix it and regenerate:",
          ],
          ...amazonSpendWarnings.map((w) => [`  ${w}`]),
          [""],
        ]
      : []),
    ...(incompleteDates.length
      ? [
          [
            "⚠ INCOMPLETE DATA — every platform's own ad-spend export lags about a day (today's spend isn't downloadable until tomorrow). " +
              "The figures below are understated until the missing day(s) are re-uploaded and this report is regenerated:",
          ],
          ...incompleteDates.map(({ platform, missingDates: md }) => [`  ${platform}: no ad-spend rows for ${md.map(dotDate).join(", ")}`]),
          [""],
        ]
      : []),
    ...(missingPrice.length
      ? [
          [`⚠ NO VALID SELLING PRICE — ${missingPrice.length} product(s) with ad spend and no price on file where ACOS / TACOS needs one: those cells are left blank (a price is never invented). Add the price (Amazon/Flipkart listing upload; Meesho: an order's Supplier Listed Price) and regenerate. Details on the Calculation audit sheet:`],
          [`  ${missingPrice.map((r) => `${r.platform} ${r.sku}`).join("; ")}`],
          [""],
        ]
      : []),
    ...(ms.loadErrors.length
      ? [
          ["⚠ MEESHO DATA COULD NOT BE LOADED — a database/query error, not an empty day. Every Meesho figure in this report is missing or understated until it's fixed and the report is regenerated:"],
          ...ms.loadErrors.map((e) => [`  ${e}`]),
          [""],
        ]
      : []),
    ["Spend (with tax) = raw ad spend x 1.18 (a flat 18% GST for every product), applied once after summing — never a per-row multiply."],
    ["CPC = Spend (with tax) ÷ ad orders — the ad platform's own ad-attributed orders (Amazon \"7 Day Total Orders\", Flipkart ads units sold, Meesho \"Orders by ad\"; the \"Ad orders\" columns). When there are no ad orders, CPC = Spend (with tax). (Approved B-ARM rule, 9 Dec 2026 — it used to divide by every unit sold.)"],
    ["ACOS (B-ARM rule, 9 Dec 2026 — every ACOS on the Summary, ACOS & TACOS totals, Ad spend report, SKU Wise and Action sheets, and the email; shared code src/lib/acosTacosRules.ts): spend is always Spend with Tax (raw ad spend × 1.18, GST-inclusive business metric). ACOS = Spend with Tax ÷ Ad Sales. Ad Sales = the actual ad revenue — Amazon: the AM-ads rows' Spend ÷ their \"7 Day Total Sales\" (Sponsored Products plus your per-SKU SB/SD split rows and mapped SB/SD campaigns, so spend and revenue share one scope); Flipkart: the ads export's Total Revenue. With no actual ad revenue: ad orders × selling price (Meesho always — its ads export has \"Orders by ad\" but no ₹ revenue); with no ad orders either but spend: Spend ÷ selling price. No spend: 0%. No valid selling price where one is needed: the cell is left blank and the product is listed on the Calculation audit sheet — a price is never invented. Platform ACOS (ACOS & TACOS totals sheet and the mail) = Σ Spend with Tax ÷ Σ Ad Sales (actual + ad orders × price) — never an average of product ACOS, and never including the Spend ÷ price figures."],
    ["TACOS (GST-inclusive, 10 Dec 2026): Spend with Tax ÷ total sales revenue of the product in the same window — every order, ad and organic (Amazon: item-price of non-cancelled orders; Flipkart: Invoice Amount, else listing price × units for a line without one; Meesho: every order's Supplier Listed Price × quantity). With no sales: order quantity × price, else Spend ÷ price; no spend: 0%; blank when no price is on file. Platform TACOS = Σ Spend with Tax ÷ Σ total sales of every product on the platform. Meta/Google rows have no TACOS (no per-product total sales)."],
    ["\"Orders\" = units sold of that product in the window, from the Orders/Order report, cancelled orders excluded. This is NOT ad-click-attributed units."],
    ["Meesho ad metrics count ad orders only — Summary, Ad spend report, SKU Wise Report, Action Sheet and the daily email: Orders = \"Orders by ad\" from Meesho's own Ads report (matches the Meesho (B Arm) Spend sheet 1:1 for the same SKU and date), Summary / Ad spend report Total Sales = Ad Sales (Ad Orders x Price), CPC = Spend (with tax) / Ad Orders, ACOS = Spend ÷ (Ad Orders × Price); Spend ÷ Price when there are no ad orders. Ad Sales on the SKU Wise sheet is that same ad orders × price figure. Total Sales and TACOS on the SKU Wise sheet use every Meesho order. Overall sales QTS/Value and the Meesho (B Arm) orders leaderboard still count every Meesho order. The orders sheet's \"Order source = Ad order\" tag is NOT used — Meesho's two exports don't always agree on it. Amazon/Flipkart are unaffected."],
    ["\"Day\" = the single reporting day above. \"Range\" = that day and the", rangeDays - 1, "days before it, inclusive."],
    [""],
    ["Amazon orders (9 Dec 2026, same rule as the Historical 7/30 report): each order line from the daily upload keeps its upload-day status unless a later Amazon Orders-card export, its status history or the ERP order feed (amazon_orders) has a newer last-updated-date for the same order + SKU — then the newer status is used, so an order cancelled after it was uploaded no longer counts in Orders or Total Sales. The raw \"Amazon orders\" sheet still shows the rows as uploaded."],
    ["Amazon: spend is a plain sum of your daily \"Last 7 days\" upload's AM-ads sheet (its copy in barm_daily_am_ads — since 9 Dec 2026 the Amazon Historical report reads the same rows by the same rule, amazonAdSourceRules.ts; a day the daily upload lacks falls back to the Upload-page cards), which also carries your per-SKU split of Sponsored Brands/Display spend (each campaign-day's first split row is named, the rest have a blank campaign) — that split is how Brand/Display spend reaches each product here. An SB/SD campaign-day with no such split is spread over the SKUs mapped to it on the Upload page; SB/SD spend with neither a split nor a mapping for the range window: ₹" + round2(amz.unmappedSpend) + (amz.unmappedSpend > 0 ? " — not attributed to any product below (see the ⚠ warning at the top), but counted in the Amazon Σ spend, ACOS and TACOS on the ACOS & TACOS totals sheet and in the mail, the same as the Historical report's GRAND TOTAL." : " — every SB/SD campaign row on file is split or mapped.") + " Unsplit SB/SD rows in AM ads (no Advertised SKU) are counted here per campaign, never dropped; where the SB/SD campaign report card also has that campaign-day, the copy uploaded later wins (created_at — the newest upload carries Amazon's latest restatement; a tie or a copy without an upload time keeps the card). A per-SKU split still wins over both." + (amz.campaignsMissingOnEndDate.length ? " Some Brand/Display campaigns have no row on the reporting day — see the ⚠ warning at the top." : "")],
    [amazonSpendReconLine],
    ["Flipkart: FSN report spend is per-SKU for every campaign type, so no apportioning is needed. Price comes from the SKU's own FK Orders Invoice Amount for the window (summed Invoice Amount / summed quantity, non-cancelled rows); only a SKU with no real order in the window falls back to the Listings snapshot (then the Earn more report's realised price)."],
    ["Meesho: Ads report spend is per-SKU. Orders = the merged Meesho order history (meesho_barm_ord + the daily upload, one row per Sub Order No — the same orders the Weekly and Historical reports read). Overall sales Value / Total Sales = Quantity x each order row's own Supplier Listed Price (Incl. GST + Commission). Price (display, and in Ad Sales = ad orders x price) = the range's quantity-weighted Supplier Listed Price of non-cancelled orders, else the latest earlier order's — the same rule as the Weekly and Historical reports (the scraped meesho_price_marketing price, last updated 3 Sep 2026, is no longer used). Column names come from the seller's own workbook, not a native Meesho export seen directly — see src/lib/meeshoReportUpload.ts if a real export's headers turn out to differ."],
    ["Social-media (Meta) spend appears as its own Summary-sheet block when uploaded, separate from the three marketplace platforms: one row per promoted product (Meta campaigns are matched to products by campaign name), with each campaign listed in the Ad spend report sheet's Social Media section. Google Ads spend (the Google Ads \"Campaign report\" uploaded on the Upload page's Google card) fills the Google row's Ad spend columns: the day block from that day's own export, the range block from an export covering exactly the range, else the daily exports inside it. ₹0 there means no Google Ads report is on file for that window, not ₹0 spent." +
      " Social Media Orders / Total Sales / Ad Sales / ACOS: per ad, Meta's own reported purchases and purchase value; per product and channel, only the Shopify orders whose visit came from a Meta ad click (fbclid on the landing URL), cancelled orders excluded. Orders and Sales read 0 when none are on file for the window (also when Shopify orders are not on file for the whole window). ACOS = Meta Spend (without tax) ÷ Ad Sales, by the same rule as the marketplaces (per product: ad orders × price, else Spend ÷ price when there are no sales); no spend: 0%; blank when spend has no sales and no price to use. CPC stays blank." +
      (googleAttributed
        ? " The Google row's Orders/Sales are the website orders: the Google card's B-Arm orders plus the Shopify orders received by webhook, cancelled and test orders excluded. From the first day Shopify orders are on file, Google card rows from a Shopify \"Total sales by product\" export, and B-Arm lines that are the same sale as a Shopify order (same date, unit price and quantity), are left out so nothing is counted twice; no row is deleted. Google Ads Ad Sales = only the Shopify orders whose visit came from a Google Ads click (gclid / gbraid / wbraid / gad_* on the landing URL) — Google Ads' own export reports 0 conversions. ACOS = Spend (without tax) / Ad Sales, blank when there are no Ad Sales or no Google Ads report; ROAS = Ad Sales / Spend (without tax). CPC stays blank."
        : " The Google row's Orders/Sales are the B-Arm orders; its CPC/ACOS stay blank since those orders are not attributed to the ads.")],
    ...(googleAttributed
      ? [[
          `Google, this report: ROAS ${googleDayRatios.roas === null ? "—" : googleDayRatios.roas.toFixed(2)} on ${dotDate(endDate)} (Ad Sales ₹${round2(googleOrders.adDayValue).toFixed(2)}, ${googleOrders.adDayOrders} order(s)), ` +
            `${googleRangeRatios.roas === null ? "—" : googleRangeRatios.roas.toFixed(2)} over the range (Ad Sales ₹${round2(googleOrders.adRangeValue).toFixed(2)}, ${googleOrders.adRangeOrders} order(s)).` +
            (googleOrders.dropped.length
              ? ` Left out as Shopify duplicates: ${googleOrders.dropped.map((d) => `${d.invoice} (₹${round2(d.value).toFixed(2)}${d.matchedOrder ? ` = ${d.matchedOrder}` : ""})`).join("; ")}.`
              : ""),
        ]]
      : []),
    ...(googleOrders.shopifyLoadError
      ? [[`⚠ SHOPIFY ORDERS COULD NOT BE LOADED (${googleOrders.shopifyLoadError}) — the Google row uses the Google card rows alone, so Shopify orders are missing and Ad Sales/ACOS/ROAS read as 0 until it's fixed and the report is regenerated.`]]
      : []),
    [""],
    ["Ad Status Report matches products across Amazon, Flipkart and Meesho by product NAME only (no cross-platform SKU mapping exists) — two listings with different titles for the same physical product will show as separate rows."],
    ["Action Sheet lists every SKU whose trailing 7-day ACOS is above 14%, worst first (identified by Campaign Name + SKU ID, not product name; Spend/Spend with tax/Orders/ACOS are all the 7-day range here, unlike every other sheet's single-day figures). Every row carries a concrete bid-cut %: rows matched to a real campaign in the uploaded Amazon/Flipkart ad data get one sized to that campaign's own ad-group/SKU performance (AI-assisted); unmatched rows (e.g. Meesho, which has no campaign data in this app, or a SKU that matched no campaign) get one computed from the SKU's own 7-day ACOS instead (20%/35%/50% cut for 14-60%/60-90%/90%+ ACOS). No specific search-term/keyword name is ever invented — that data isn't captured anywhere in this app; only a live SellerMate pull (Amazon only, on request) has real keyword-level detail."],
    [`Low Spend Campaigns lists every campaign spending ₹${LOW_SPEND_THRESHOLD} or less on the single reporting day above, across all platforms, ascending by spend.`],
    [""],
    [opts.persistHistory
      ? `Every product with activity in the range window above was also upserted into the barm_ad_spend_history table (Spend/Orders/CPC/ACOS, day and range) — a running history independent of this file, keyed on (report_date, platform, sku). Rows saved this run: ${historyRowsSaved}.`
      : "Preview build — nothing was saved to the barm_ad_spend_history table."],
  ]);
  wsNotes["!cols"] = [{ wch: 110 }];
  if (wsNotes["A1"]) wsNotes["A1"].s = { font: { bold: true, sz: 13 } };
  XLSX.utils.book_append_sheet(wb, wsNotes, "Notes");

  // Internal audit sheet, last in the workbook (shared format: auditAoa / AUDIT_SHEET_NAME).
  const auditSheetAoa = auditAoa([...auditTotalRows, ...auditRows]);
  const wsAudit = XLSX.utils.aoa_to_sheet(auditSheetAoa);
  styleHeader(wsAudit, 0, auditSheetAoa[0].length, "6B7280");
  wsAudit["!views"] = [{ state: "frozen", ySplit: 1 }];
  wsAudit["!cols"] = [{ wch: 10 }, { wch: 30 }, { wch: 26 }, { wch: 40 }, ...Array.from({ length: auditSheetAoa[0].length - 4 }, () => ({ wch: 16 }))];
  applyNumberFormats(wsAudit, 1, auditSheetAoa.length, { 4: CURRENCY_FMT, 5: CURRENCY_FMT, 6: CURRENCY_FMT, 7: CURRENCY_FMT, 8: PERCENT_FMT, 10: CURRENCY_FMT, 11: PERCENT_FMT, 13: CURRENCY_FMT });
  XLSX.utils.book_append_sheet(wb, wsAudit, AUDIT_SHEET_NAME);

  const filename = `Ad_Spend_Report_${endDate}.xlsx`;
  return {
    wb,
    filename,
    endDate,
    rangeStart: range.start,
    productCount: amz.products.size + fk.products.size + ms.products.size,
    platformTotals,
    platformSummaries,
    socialMediaSummary,
    googleSummary,
    unmappedAmazonSpend: round2(amz.unmappedSpend),
    amazonSpendWarnings,
    lowSpendCampaignCount: lowSpend.length,
    historyRowsSaved,
    incompleteDates,
    dataLoadErrors: ms.loadErrors.map((error) => ({ platform: "Meesho" as const, error })),
  };
}

export async function exportAdSpendReport(opts: AdSpendReportOpts): Promise<Omit<AdSpendReportResult, "wb">> {
  const { wb, ...stats } = await buildAdSpendReportWorkbook(opts);
  XLSX.writeFile(wb, stats.filename, { bookSST: true, compression: true });
  return stats;
}
