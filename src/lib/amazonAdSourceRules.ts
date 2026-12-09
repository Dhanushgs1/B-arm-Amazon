// Which uploaded rows each Amazon report may read (user rule, 27 Oct 2026): ONLY the 7-Day Ad Spend
// Report uses the daily combined "Last 7 days" upload. Every other report and shared loader reads the
// dedicated Upload-page cards alone — Sponsored Products — Advertised Product (SP), Sponsored Brands —
// Campaign report (SB), Sponsored Display — Campaign report (SD).
//
// Until that rule, the combined upload also wrote into the SP/SB/SD card tables on the same key the
// cards use, so whichever upload ran last overwrote the other's row and every report read a mix. The
// combined upload now writes only its own barm_daily_* copies; the helpers here keep the two apart:
//   - isSpCardRow / isCampaignCardRow pick out card rows, so rows the combined upload left in the card
//     tables before the split are never read as card data;
//   - dailyAmAdsReportRows rebuilds, from barm_daily_am_ads, the SP/SB/SD row sets the Ad Spend Report
//     used to read from the card tables.
// Kept to one sibling import so it can be unit tested directly and copied for the Edge job
// (supabase/functions/_shared/deps/amazonAdSourceRules.ts — keep the two identical).

import { collectSkuLessSpend, spCampaignDays, isSplitCoveredCampaignRow, type AmAdsSpendRow } from "./amazonSpendRules.ts";

/** raw.source on a Brand/Display campaign row the combined upload saved without an Advertised SKU. */
export const SKU_LESS_SOURCE = "AM ads (no Advertised SKU)";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

/** The stored source row — an array when the SP card merged several lines sharing one key. */
function firstRaw(r: Row): Row | null {
  const raw = Array.isArray(r?.raw) ? r.raw[0] : r?.raw;
  return raw && typeof raw === "object" ? (raw as Row) : null;
}

/** A barm_amazon_sp_advertised_product row written by the SP card: Amazon's Advertised Product export
 *  has a "Date" column, while the combined upload's "AM ads" sheet has "Start Date"/"End Date". */
export function isSpCardRow(r: Row): boolean {
  const raw = firstRaw(r);
  return !!raw && Object.prototype.hasOwnProperty.call(raw, "Date");
}

/** A barm_amazon_sb_campaign / _sd_campaign row from its card, not a SKU-less row the combined upload saved. */
export function isCampaignCardRow(r: Row): boolean {
  return firstRaw(r)?.source !== SKU_LESS_SOURCE;
}

/**
 * Sponsored Brands / Display campaign spend spread over the SKUs mapped to each campaign on the Upload
 * page, in proportion to their weights — a missing or non-positive weight counts as 1, so a campaign
 * mapped to 3 SKUs with no weights gives each a third (₹300 → ₹100 each). The same rule the Ad Spend
 * and Historical reports use. Spend of a campaign with no mapping is returned in `unmapped`, never
 * dropped; rows with no positive spend are skipped.
 */
export function allocateCampaignSpend(
  campaignRows: Row[],
  mapRows: Row[],
): { allocations: { report_date: string; campaign_name: string; sku: string; spend: number }[]; unmapped: { report_date: string; campaign_name: string; spend: number }[] } {
  const weights = new Map<string, { sku: string; weight: number }[]>();
  for (const m of mapRows) {
    const c = String(m.campaign_name ?? "");
    const sku = String(m.sku ?? "").trim();
    if (!c || !sku) continue;
    const w = Number(m.weight);
    const list = weights.get(c) || [];
    list.push({ sku, weight: Number.isFinite(w) && w > 0 ? w : 1 });
    weights.set(c, list);
  }
  const allocations: { report_date: string; campaign_name: string; sku: string; spend: number }[] = [];
  const unmapped: { report_date: string; campaign_name: string; spend: number }[] = [];
  for (const r of campaignRows) {
    const spend = num(r.spend);
    if (spend <= 0) continue;
    const report_date = String(r.report_date ?? "").slice(0, 10);
    const campaign_name = String(r.campaign_name ?? "");
    const list = weights.get(campaign_name);
    const total = list ? list.reduce((s, e) => s + e.weight, 0) : 0;
    if (!list || total <= 0) {
      unmapped.push({ report_date, campaign_name, spend });
      continue;
    }
    for (const e of list) allocations.push({ report_date, campaign_name, sku: e.sku, spend: (spend * e.weight) / total });
  }
  return { allocations, unmapped };
}

const dayCampaign = (date: unknown, campaign: unknown) => `${String(date ?? "").slice(0, 10)}|${String(campaign ?? "").trim()}`;
const num = (v: unknown) => Number(v) || 0;
/** created_at as epoch ms, or null when absent / unparsable. */
const createdMs = (r: Row): number | null => {
  const t = Date.parse(String(r?.created_at ?? ""));
  return Number.isFinite(t) ? t : null;
};

/**
 * The 7-Day Ad Spend Report's Amazon ad rows, from the daily combined upload's own copy
 * (barm_daily_am_ads) — the same three sets the report read from the card tables before:
 *   spRows   every "AM ads" line with an Advertised SKU: Sponsored Products, the seller's per-SKU split
 *            of Brand/Display spend, and Sponsored Display lines carrying a SKU.
 *   sbRows / sdRows  the SB/SD card rows, plus one row per Brand/Display campaign-day that reached
 *            "AM ads" with no SKU. When a card row has the same campaign-day too, the copy uploaded
 *            LATER (created_at) wins — the newest upload carries Amazon's latest restatement (9 Dec 2026:
 *            2 Dec "Chewy Tube - Brand ad", card saved 4 Dec ₹127.04 / ₹682.86 vs the daily upload saved
 *            9 Dec ₹182.44 / ₹455.24 — the daily upload's figures count). On a tie, or when either copy
 *            has no created_at, the card row stays (the earlier rule). A card row is still used for any
 *            campaign-day the daily upload lacks.
 * The report then drops SB/SD rows already split per SKU (isSplitCoveredCampaignRow), as before, so a
 * per-SKU split still wins over both copies. The SKU-less rows built here carry `created_at` (the newest
 * of their source lines) and raw.source = SKU_LESS_SOURCE.
 */
export function dailyAmAdsReportRows(dailyRows: Row[], cardSbRows: Row[], cardSdRows: Row[]): { spRows: Row[]; sbRows: Row[]; sdRows: Row[] } {
  const spRows: Row[] = [];
  const skuLessInput: AmAdsSpendRow[] = [];
  for (const r of dailyRows) {
    const sku = String(r.sku ?? "").trim();
    const report_date = r.report_date ? String(r.report_date).slice(0, 10) : null;
    if (sku) {
      spRows.push({
        report_date,
        campaign_name: String(r.campaign_name ?? ""),
        ad_group_name: String(r.ad_group_name ?? ""),
        advertised_sku: sku,
        advertised_asin: String(r.asin ?? ""),
        impressions: num(r.impressions),
        clicks: num(r.clicks),
        spend: num(r.spend),
        sales_7d: num(r.sales_7d),
        orders_7d: num(r.orders_7d),
        units_7d: num(r.units_7d),
        ...(r.created_at ? { created_at: r.created_at } : {}),
        raw: r.raw,
      });
    } else {
      skuLessInput.push({
        report_date,
        campaign_name: String(r.campaign_name ?? ""),
        ad_type: String(firstRaw(r)?.["Ad Type"] ?? ""),
        advertised_sku: "",
        spend: num(r.spend),
      });
    }
  }
  // Ad sales of the SKU-less rows, per campaign-day, carried on the row built below (additive field
  // `sales`) so a report that spreads this spend over SKUs can spread the same campaign-day's sales
  // with the same share (9 Dec 2026, consistent ACOS scope).
  const skuLessSales = new Map<string, number>();
  const skuLessCreated = new Map<string, number>();
  for (const r of dailyRows) {
    if (String(r.sku ?? "").trim()) continue;
    const k = dayCampaign(r.report_date ? String(r.report_date).slice(0, 10) : null, String(r.campaign_name ?? ""));
    skuLessSales.set(k, (skuLessSales.get(k) || 0) + num(r.sales_7d));
    const t = createdMs(r);
    if (t !== null && t > (skuLessCreated.get(k) ?? -Infinity)) skuLessCreated.set(k, t);
  }
  const sbCard = cardSbRows.filter(isCampaignCardRow);
  const sdCard = cardSdRows.filter(isCampaignCardRow);
  // Newest created_at of the card rows per campaign-day; NaN marks a campaign-day where a card row has none.
  const cardCreated = new Map<string, number>();
  for (const r of [...sbCard, ...sdCard]) {
    const k = dayCampaign(r.report_date, r.campaign_name);
    const t = createdMs(r);
    const prev = cardCreated.get(k);
    if (t === null || Number.isNaN(prev as number)) cardCreated.set(k, NaN);
    else if (prev === undefined || t > prev) cardCreated.set(k, t);
  }
  const extraSb: Row[] = [];
  const extraSd: Row[] = [];
  const replacedOnCard = new Set<string>();
  for (const d of collectSkuLessSpend(skuLessInput).campaignDays) {
    const k = dayCampaign(d.report_date, d.campaign_name);
    if (cardCreated.has(k)) {
      const cardT = cardCreated.get(k) as number;
      const dailyT = skuLessCreated.get(k);
      // Daily upload replaces the card only when both have a created_at and the daily copy is strictly newer.
      if (Number.isNaN(cardT) || dailyT === undefined || !(dailyT > cardT)) continue;
      replacedOnCard.add(k);
    }
    const created = skuLessCreated.get(k);
    const row = {
      report_date: d.report_date, campaign_name: d.campaign_name, spend: d.spend, sales: skuLessSales.get(k) || 0,
      ...(created !== undefined ? { created_at: new Date(created).toISOString() } : {}),
      raw: { source: SKU_LESS_SOURCE, ad_type: d.ad_type, rows: d.rows },
    };
    (d.ad_type === "SD" ? extraSd : extraSb).push(row);
  }
  const keepCard = (r: Row) => !replacedOnCard.has(dayCampaign(r.report_date, r.campaign_name));
  const sbRows = [...sbCard.filter(keepCard), ...extraSb];
  const sdRows = [...sdCard.filter(keepCard), ...extraSd];
  return { spRows, sbRows, sdRows };
}

/**
 * Exact re-uploads in barm_daily_am_ads: the same "AM ads" line (date, campaign, ad group, SKU, ASIN,
 * ad type) saved twice with identical figures — e.g. the 7 Nov 2026 day written twice by one upload
 * two seconds apart (100 pairs, ₹157.53 counted twice). One copy is kept (the highest id). Lines that
 * share the key but differ in any figure are NOT treated as duplicates; they are counted in `conflicts`.
 */
export function dedupeDailyAmAdsRows(rows: Row[]): { rows: Row[]; duplicates: number; duplicateSpend: number; conflicts: number } {
  const key = (r: Row) => [String(r.report_date ?? "").slice(0, 10), String(r.campaign_name ?? "").trim(), String(r.ad_group_name ?? "").trim(),
    String(r.sku ?? "").trim(), String(r.asin ?? "").trim(), String(firstRaw(r)?.["Ad Type"] ?? "")].join("|");
  const figures = (r: Row) => [num(r.spend), num(r.sales_7d), num(r.clicks), num(r.impressions), num(r.orders_7d), num(r.units_7d)].join("|");
  const byKey = new Map<string, Row[]>();
  for (const r of rows) {
    const k = key(r);
    const list = byKey.get(k);
    if (list) list.push(r); else byKey.set(k, [r]);
  }
  const kept: Row[] = [];
  let duplicates = 0, duplicateSpend = 0, conflicts = 0;
  for (const list of byKey.values()) {
    const seen = new Map<string, Row>();
    for (const r of list) {
      const f = figures(r);
      const prev = seen.get(f);
      if (!prev) { seen.set(f, r); continue; }
      duplicates++;
      duplicateSpend += num(r.spend);
      if (num(r.id) > num(prev.id)) seen.set(f, r);
    }
    if (seen.size > 1) conflicts += seen.size - 1;
    kept.push(...seen.values());
  }
  return { rows: kept, duplicates, duplicateSpend, conflicts };
}

/**
 * The ONE Amazon ad-row source for the Daily Ad Spend and Historical 7/30 reports (9 Dec 2026, so the two
 * agree on every day they share): per day, the daily combined upload (barm_daily_am_ads, exact duplicates
 * removed) built as the Ad Spend Report always built it (dailyAmAdsReportRows — the seller's per-SKU split
 * and the SB/SD card rows); a day with no daily-upload rows at all falls back to the Upload-page cards
 * (SP card rows + SB/SD card rows). SB/SD rows are returned unfiltered: each caller drops campaign-days
 * already split per SKU (isSplitCoveredCampaignRow), as before. `dailyDays` / `cardDays` say which source
 * each day came from, for the reports' data-coverage notes.
 */
export function amazonAdRowsForReports(spCard: Row[], sbCard: Row[], sdCard: Row[], daily: Row[]): {
  spRows: Row[]; sbRows: Row[]; sdRows: Row[];
  dailyDays: string[]; cardDays: string[];
  duplicates: number; duplicateSpend: number; conflicts: number;
} {
  const day = (r: Row) => String(r.report_date ?? "").slice(0, 10);
  const d = dedupeDailyAmAdsRows(daily);
  const dailyDaySet = new Set(d.rows.map(day).filter(Boolean));
  const onDaily = (r: Row) => dailyDaySet.has(day(r));
  const built = dailyAmAdsReportRows(d.rows, sbCard.filter(onDaily), sdCard.filter(onDaily));
  const cardSp = spCard.filter(isSpCardRow).filter((r) => !onDaily(r));
  const cardSb = sbCard.filter(isCampaignCardRow).filter((r) => !onDaily(r));
  const cardSd = sdCard.filter(isCampaignCardRow).filter((r) => !onDaily(r));
  const cardDays = new Set([...cardSp, ...cardSb, ...cardSd].map(day).filter(Boolean));
  return {
    spRows: [...built.spRows, ...cardSp],
    sbRows: [...built.sbRows, ...cardSb],
    sdRows: [...built.sdRows, ...cardSd],
    dailyDays: [...dailyDaySet].sort(),
    cardDays: [...cardDays].sort(),
    duplicates: d.duplicates, duplicateSpend: d.duplicateSpend, conflicts: d.conflicts,
  };
}

/** "Source" values on the Daily Ad Spend report's raw "Amazon Spend" sheet. */
export const SPEND_SHEET_SOURCE = { daily: "Daily upload", spCard: "SP card", sbCard: "SB card", sdCard: "SD card" } as const;

/**
 * Every Amazon ad line behind the Daily Ad Spend report's Amazon totals, for its raw "Amazon Spend" sheet
 * (9 Dec 2026: the sheet used to list only the lines with an Advertised SKU, so SKU-less Sponsored Brands
 * lines and the SB/SD card rows the totals use were missing — 8 Dec: ₹16,243.44 listed vs ₹18,282.38
 * counted). Each line keeps its uploaded columns (raw) behind leading columns: Source ("Daily upload",
 * "SP card", "SB card", "SD card"), Report date, Campaign, Advertised SKU, Spend (counted), Sales (counted)
 * and Uploaded at (created_at). Σ Spend (counted) = the report's Amazon range spend.
 *   spRows        the report's per-SKU rows (daily upload lines with a SKU; SP card rows on a card-only day).
 *   sbRows/sdRows amazonAdRowsForReports' SB/SD rows; only those `counted` (not already split per SKU) are
 *                 listed. A SKU-less row built from the daily upload is listed as its original daily lines.
 *   dailyRows     the day-range's barm_daily_am_ads rows, exact duplicates already removed.
 */
export function amazonSpendSheetRows(spRows: Row[], sbRows: Row[], sdRows: Row[], counted: (r: Row) => boolean, dailyRows: Row[]): { rows: { raw: Row }[]; spend: number; sales: number } {
  const out: { raw: Row }[] = [];
  let spend = 0, sales = 0;
  const push = (source: string, r: Row, sku: string, sp: number, sa: number, rawRow: Row | null) => {
    spend += sp;
    sales += sa;
    out.push({ raw: {
      "Source": source,
      "Report date": String(r.report_date ?? "").slice(0, 10),
      "Campaign": String(r.campaign_name ?? ""),
      "Advertised SKU": sku,
      "Spend (counted)": Math.round(sp * 100) / 100,
      "Sales (counted)": Math.round(sa * 100) / 100,
      "Uploaded at": String(r.created_at ?? ""),
      ...(rawRow ?? {}),
    } });
  };
  for (const r of spRows) {
    const sku = String(r.advertised_sku ?? "").trim();
    if (!sku) continue; // the report skips a line with no SKU
    push(isSpCardRow(r) ? SPEND_SHEET_SOURCE.spCard : SPEND_SHEET_SOURCE.daily, r, sku, num(r.spend), num(r.sales_7d), firstRaw(r));
  }
  const adTypeOf = (r: Row) => (/^(sd|sponsored display)$/i.test(String(firstRaw(r)?.["Ad Type"] ?? "").trim()) ? "SD" : "SB");
  const skuLessLines = new Map<string, Row[]>();
  for (const r of dailyRows) {
    if (String(r.sku ?? "").trim() || !String(r.campaign_name ?? "").trim()) continue;
    const k = `${adTypeOf(r)}|${dayCampaign(r.report_date, r.campaign_name)}`;
    const list = skuLessLines.get(k);
    if (list) list.push(r); else skuLessLines.set(k, [r]);
  }
  const campaignRow = (r: Row, cardSource: string) => {
    if (!counted(r)) return;
    const sp = num(r.spend);
    const sa = num(r.sales ?? r.sales_14d);
    if (sp <= 0 && sa <= 0) return; // the report skips these too
    if (r.raw?.source === SKU_LESS_SOURCE) {
      const lines = skuLessLines.get(`${r.raw.ad_type === "SD" ? "SD" : "SB"}|${dayCampaign(r.report_date, r.campaign_name)}`) ?? [];
      // The built row's spend sums the lines with positive spend; its sales sum every line of the campaign-day.
      for (const l of lines) push(SPEND_SHEET_SOURCE.daily, l, "", Math.max(num(l.spend), 0), num(l.sales_7d), firstRaw(l));
      return;
    }
    push(cardSource, r, "", sp, sa, firstRaw(r));
  };
  for (const r of sbRows) campaignRow(r, SPEND_SHEET_SOURCE.sbCard);
  for (const r of sdRows) campaignRow(r, SPEND_SHEET_SOURCE.sdCard);
  return { rows: out, spend, sales };
}

/** Days in [start, end] (inclusive, YYYY-MM-DD) that are not in `have` — the ad-data coverage check. */
export function missingDays(start: string, end: string, have: Iterable<string>): string[] {
  const set = new Set(have);
  const out: string[] = [];
  for (let t = Date.parse(start + "T00:00:00Z"), e = Date.parse(end + "T00:00:00Z"); t <= e; t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (!set.has(d)) out.push(d);
  }
  return out;
}

/**
 * Amazon ad-spend rows for every consumer except the 7-Day Ad Spend Report (27 Oct 2026 rule): the SP
 * card rows, plus each SB/SD card row whose campaign-day the SP card doesn't already split per SKU
 * (24 Sep 2026 duplicate-skip). Legacy combined-upload rows in the SP table are never counted, and they
 * never mark a campaign-day as split.
 */
export function amazonCardSpendRows(sp: Row[], sb: Row[], sd: Row[]): { spRows: Row[]; campaignRows: Row[] } {
  const spRows = sp.filter(isSpCardRow);
  const splitDays = spCampaignDays(spRows);
  const campaignRows = [...sb, ...sd].filter(isCampaignCardRow).filter((r) => !isSplitCoveredCampaignRow(r, splitDays));
  return { spRows, campaignRows };
}

/**
 * amazonCardSpendRows for the days the SP card has rows; every other day from the daily combined
 * upload (barm_daily_am_ads, built as the Ad Spend Report builds it — dailyAmAdsReportRows). The SP
 * card stopped at 29 Oct 2026 while the daily upload goes on, so without this the Overall page showed
 * Amazon ad spend ₹0 for every later day (user, 19 Nov 2026). Card data still wins where it exists.
 */
export function amazonSpendRowsWithDailyFill(sp: Row[], sb: Row[], sd: Row[], daily: Row[]): { spRows: Row[]; campaignRows: Row[] } {
  const day = (r: Row) => String(r.report_date ?? "").slice(0, 10);
  const card = amazonCardSpendRows(sp, sb, sd);
  const cardDays = new Set(card.spRows.map(day));
  const fillDaily = daily.filter((r) => !cardDays.has(day(r)));
  if (!fillDaily.length) return card;
  const fillDays = new Set(fillDaily.map(day));
  const onFill = (r: Row) => fillDays.has(day(r));
  const d = dailyAmAdsReportRows(fillDaily, sb.filter(onFill), sd.filter(onFill));
  const splitDays = spCampaignDays(d.spRows);
  const fillCampaigns = [...d.sbRows, ...d.sdRows].filter((r) => !isSplitCoveredCampaignRow(r, splitDays));
  return {
    spRows: [...card.spRows, ...d.spRows],
    // card SB/SD rows on fill days are re-judged against the daily split above, so drop them from the card set
    campaignRows: [...card.campaignRows.filter((r) => !onFill(r)), ...fillCampaigns],
  };
}

/**
 * Amazon ad spend (before GST) for [start, end] from amazonSpendRowsWithDailyFill (card rows, plus the daily
 * upload for days the SP card lacks), with the first and last day that has spend rows, for the "covers both
 * periods" check. The Overview summary card uses it so it counts the same spend as the Advertising section;
 * before this it read the card tables only and showed ₹0 for every day after 29 Oct 2026 (user, 23 Nov 2026).
 */
export function amazonSpendWithDailyFillIn(sp: Row[], sb: Row[], sd: Row[], daily: Row[], start: string, end: string): { spend: number; first: string | null; last: string | null } {
  const day = (r: Row) => String(r.report_date ?? "").slice(0, 10);
  const within = (rows: Row[]) => rows.filter((r) => { const d = day(r); return d >= start && d <= end; });
  const { spRows, campaignRows } = amazonSpendRowsWithDailyFill(within(sp), within(sb), within(sd), within(daily));
  const rows = [...spRows, ...campaignRows];
  const days = rows.map(day).filter(Boolean).sort();
  return { spend: rows.reduce((t, r) => t + (Number(r.spend) || 0), 0), first: days[0] ?? null, last: days[days.length - 1] ?? null };
}

/**
 * Brand/Display campaign-day spend from amazonCardSpendRows, spread over the mapped SKUs (allocateCampaignSpend)
 * and returned as spend-only SP-shaped rows, so a consumer can aggregate them like SP rows. The SB/SD cards carry
 * no per-SKU sales or units, so those stay 0. Unmapped campaign spend is not returned. A SKU with no ASIN keeps an
 * empty advertised_asin; the Live aggregation drops it, as it does for SP rows.
 */
export function brandDisplayAdRows(campaignRows: Row[], map: Row[], asinForSku: (sku: string) => string | undefined): Row[] {
  const { allocations } = allocateCampaignSpend(campaignRows, map);
  return allocations.map((a) => ({
    report_date: a.report_date,
    campaign_name: a.campaign_name,
    advertised_sku: a.sku,
    advertised_asin: asinForSku(a.sku) ?? "",
    spend: a.spend,
    sales_7d: 0,
    advertised_sku_sales_7d: 0,
    units_7d: 0,
    orders_7d: 0,
  }));
}

// Ad spend/units per ASIN, from the uploaded SP advertised-product report —
// same table historicalAnalysisReportExport.ts reads (there, keyed by SKU;
// here, by the row's own advertised_asin since this report is ASIN-grain).
// SB/SD (campaign-level, no ASIN column) aren't included here, same as the
// live get_advertised_product_performance call this replaces — that endpoint
// only ever covered Sponsored Products too.
//
// A blank-ASIN row is the seller's per-SKU split of Brand/Display spend (each campaign-day's first
// split row is named, the rest have a blank campaign; all have 0 units). That split is how the seller
// wants Brand/Display spend counted (24 Sep 2026), so it is kept — plain sum, like every SP row — by
// resolving the ASIN from the row's SKU.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function spRowsToAdRows(spRows: any[], asinForSku: (sku: string) => string | undefined): any[] {
  return spRows
    .map((r) => ({ r, asin: r.advertised_asin || asinForSku(r.advertised_sku || "") }))
    .filter(({ asin }) => !!asin)
    .map(({ r, asin }) => ({
      adAsin: asin,
      // This SP row's own SKU — GST is a per-SKU rate (see aggregateWindow),
      // so it must travel with the row even though ProductRow itself is keyed
      // by ASIN, not SKU.
      adSku: r.advertised_sku || "",
      spend: r.spend || 0,
      sales: r.advertised_sku_sales_7d || r.sales_7d || 0,
      // "7 Day Total Units" (units_7d), NOT advertised_sku_units_7d — the column the seller's own
      // workbook uses for Advertised SKU Units, verified in historicalAnalysisReportExport.ts. Reading
      // the other one first understated units (1,696 vs 2,062 over 30 days) and inflated CPC/ACOS.
      orders: r.units_7d || 0,
    }));
}
