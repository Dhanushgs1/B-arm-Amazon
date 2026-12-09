import test from "node:test";
import assert from "node:assert/strict";
import { isSpCardRow, isCampaignCardRow, dailyAmAdsReportRows, allocateCampaignSpend, amazonCardSpendRows, amazonSpendRowsWithDailyFill, amazonSpendWithDailyFillIn, brandDisplayAdRows, spRowsToAdRows, SKU_LESS_SOURCE } from "./amazonAdSourceRules.ts";
import { spCampaignDays, isSplitCoveredCampaignRow } from "./amazonSpendRules.ts";

test("campaign spend is spread by weight; no weights means equal shares (₹300 over 3 SKUs = ₹100 each)", () => {
  const map = [
    { campaign_name: "Brand A", sku: "S1" }, { campaign_name: "Brand A", sku: "S2", weight: 0 }, { campaign_name: "Brand A", sku: "S3", weight: "" },
    { campaign_name: "Brand B", sku: "S1", weight: 2 }, { campaign_name: "Brand B", sku: "S4", weight: 1 },
  ];
  const { allocations, unmapped } = allocateCampaignSpend(
    [
      { report_date: "2026-10-22", campaign_name: "Brand A", spend: 300 },
      { report_date: "2026-10-22", campaign_name: "Brand B", spend: 90 },
      { report_date: "2026-10-22", campaign_name: "Display C", spend: 12.34 },
      { report_date: "2026-10-22", campaign_name: "Brand A", spend: 0 },
    ],
    map,
  );
  assert.deepEqual(allocations.filter((a) => a.campaign_name === "Brand A").map((a) => [a.sku, a.spend]), [["S1", 100], ["S2", 100], ["S3", 100]]);
  assert.deepEqual(allocations.filter((a) => a.campaign_name === "Brand B").map((a) => [a.sku, a.spend]), [["S1", 60], ["S4", 30]]);
  assert.deepEqual(unmapped, [{ report_date: "2026-10-22", campaign_name: "Display C", spend: 12.34 }]);
  // nothing lost: allocated + unmapped = every positive row's spend
  const allocated = allocations.reduce((s, a) => s + a.spend, 0);
  assert.equal(Math.round((allocated + unmapped[0].spend) * 100), Math.round((300 + 90 + 12.34) * 100));
});

test("SP card rows carry Amazon's own Date column; combined-upload rows carry Start Date", () => {
  assert.equal(isSpCardRow({ raw: { Date: "Oct 11, 2026", Spend: "₹7.65" } }), true);
  assert.equal(isSpCardRow({ raw: { "Start Date": 46288, "End Date": 46288 } }), false);
  assert.equal(isSpCardRow({ raw: { "Start Date": 46320, "Ad Type": "SD" } }), false);
  // a card upload that merged several lines on one key stores them as an array
  assert.equal(isSpCardRow({ raw: [{ Date: "Oct 11, 2026" }, { Date: "Oct 11, 2026" }] }), true);
  assert.equal(isSpCardRow({ raw: null }), false);
  assert.equal(isSpCardRow({}), false);
});

test("weekly spend sums only SP card rows when the SP table also holds combined-upload rows", () => {
  // Mirrors the stored table: both writers upsert on the same key, so the SP table can hold
  // combined "Start Date" rows beside card "Date" rows, and the card rows alone must be summed.
  const stored = [
    { report_date: "2026-10-09", campaign_name: "SP A", advertised_sku: "S1", spend: 100, raw: { Date: "Oct 9, 2026" } },
    { report_date: "2026-10-09", campaign_name: "SP A", advertised_sku: "S2", spend: 50, raw: [{ Date: "Oct 9, 2026" }, { Date: "Oct 9, 2026" }] },
    { report_date: "2026-10-10", campaign_name: "", advertised_sku: "S1", spend: 200, raw: { "Start Date": 46300 } },
    { report_date: "2026-10-10", campaign_name: "", advertised_sku: "S3", spend: 30, raw: null },
  ];
  const spend = (rows: { spend: number }[]) => rows.reduce((s, r) => s + r.spend, 0);
  assert.equal(spend(stored), 380);
  assert.equal(spend(stored.filter(isSpCardRow)), 150);
});

test("approved SP+SB+SD rule: SP card rows plus SB/SD card rows; split-row duplicate-skip uses card rows only", () => {
  const spCard = [{ report_date: "2026-10-22", campaign_name: "SP Camp", advertised_sku: "S1", spend: 100, raw: { Date: "Oct 22, 2026" } }];
  // A legacy combined split row for "Brand A" must not make the Brand A campaign-day look split by SP card rows.
  const spLegacy = [{ report_date: "2026-10-22", campaign_name: "Brand A", advertised_sku: "S9", spend: 999, raw: { "Start Date": 46320 } }];
  const sbSd = [
    { report_date: "2026-10-22", campaign_name: "Brand A", spend: 40, raw: { Date: "Oct 22, 2026" } },
    { report_date: "2026-10-22", campaign_name: "Brand B", spend: 60, raw: { Date: "Oct 22, 2026" } },
    // A campaign-day the SP card already splits per SKU is a duplicate and must be skipped.
    { report_date: "2026-10-22", campaign_name: "SP Camp", spend: 5, raw: { Date: "Oct 22, 2026" } },
  ];
  const map = [{ campaign_name: "Brand A", sku: "S1" }, { campaign_name: "Brand B", sku: "S2", weight: 3 }, { campaign_name: "Brand B", sku: "S3", weight: 1 }];
  const sp = [...spCard, ...spLegacy].filter(isSpCardRow);
  const splitDays = spCampaignDays(sp);
  const { allocations, unmapped } = allocateCampaignSpend(
    sbSd.filter(isCampaignCardRow).filter((r) => !isSplitCoveredCampaignRow(r, splitDays)),
    map,
  );
  assert.equal(unmapped.length, 0);
  assert.deepEqual(allocations.filter((a) => a.campaign_name === "Brand B").map((a) => [a.sku, a.spend]), [["S2", 45], ["S3", 15]]);
  assert.equal(
    sp.reduce((s, r) => s + r.spend, 0) + allocations.reduce((s, a) => s + a.spend, 0),
    100 + 40 + 60,
  );
});

test("amazonCardSpendRows: legacy combined rows never count, and never mark a campaign-day as split", () => {
  const sp = [
    { report_date: "2026-10-22", campaign_name: "SP Camp", advertised_sku: "S1", spend: 100, raw: { Date: "Oct 22, 2026" } },
    // legacy split row for "Brand A" — must not be counted, and must not make Brand A look split by the card
    { report_date: "2026-10-22", campaign_name: "Brand A", advertised_sku: "S9", spend: 999, raw: { "Start Date": 46320 } },
    { report_date: "2026-10-22", campaign_name: "", advertised_sku: "S9", spend: 888, raw: { "Start Date": 46320 } },
  ];
  const sb = [
    { report_date: "2026-10-22", campaign_name: "Brand A", spend: 40, raw: { Date: "Oct 22, 2026" } },
    { report_date: "2026-10-22", campaign_name: "SP Camp", spend: 5, raw: { Date: "Oct 22, 2026" } },
  ];
  const sd = [{ report_date: "2026-10-22", campaign_name: "Display C", spend: 7, raw: { source: SKU_LESS_SOURCE, ad_type: "SD" } }];
  const { spRows, campaignRows } = amazonCardSpendRows(sp, sb, sd);
  assert.deepEqual(spRows.map((r) => r.spend), [100]);
  // SP Camp is split by the card's own row, so its SB row is skipped; Brand A is kept; the SKU-less SD row is excluded
  assert.deepEqual(campaignRows.map((r) => [r.campaign_name, r.spend]), [["Brand A", 40]]);
});

test("brandDisplayAdRows: campaign spend goes to mapped SKUs by weight; unmapped campaigns are not returned", () => {
  const campaignRows = [
    { report_date: "2026-10-22", campaign_name: "Brand B", spend: 60 },
    { report_date: "2026-10-22", campaign_name: "Unmapped X", spend: 20 },
  ];
  const map = [{ campaign_name: "Brand B", sku: "S2", weight: 3 }, { campaign_name: "Brand B", sku: "S3", weight: 1 }];
  const asin: Record<string, string> = { S2: "ASIN2" };
  const rows = brandDisplayAdRows(campaignRows, map, (sku) => asin[sku]);
  assert.deepEqual(rows.map((r) => [r.advertised_sku, r.advertised_asin, r.spend, r.sales_7d, r.orders_7d]), [["S2", "ASIN2", 45, 0, 0], ["S3", "", 15, 0, 0]]);
});

test("Live wiring (fixtures): SP card and Brand/Display rows become ASIN-keyed ad rows; ASIN-less SKUs and legacy rows drop out", () => {
  const sp = [
    { report_date: "2026-10-22", campaign_name: "SP Camp", advertised_sku: "S1", advertised_asin: "A1", spend: 100, sales_7d: 300, units_7d: 2, raw: { Date: "Oct 22, 2026" } },
    // blank campaign card row: still counts, ASIN comes from the universe
    { report_date: "2026-10-22", campaign_name: "", advertised_sku: "S2", advertised_asin: "", spend: 50, raw: { Date: "Oct 22, 2026" } },
    // legacy combined row: never counted
    { report_date: "2026-10-22", campaign_name: "", advertised_sku: "S1", advertised_asin: "A1", spend: 999, raw: { "Start Date": 46320 } },
  ];
  const sb = [{ report_date: "2026-10-22", campaign_name: "Brand B", spend: 60, raw: { Date: "Oct 22, 2026" } }];
  const map = [{ campaign_name: "Brand B", sku: "S2" }, { campaign_name: "Brand B", sku: "S3" }];
  const asin: Record<string, string> = { S1: "A1", S2: "A2" };
  const asinForSku = (sku: string) => asin[sku];

  const { spRows, campaignRows } = amazonCardSpendRows(sp, sb, []);
  const rows = [
    ...spRowsToAdRows(spRows, asinForSku),
    ...spRowsToAdRows(brandDisplayAdRows(campaignRows, map, asinForSku), asinForSku),
  ];
  // S3 has no ASIN in the universe, so its 30 of Brand B is dropped; the legacy 999 never appears
  assert.equal(rows.reduce((s, r) => s + r.spend, 0), 100 + 50 + 30);
  const byAsin: Record<string, number> = {};
  for (const r of rows) byAsin[r.adAsin] = (byAsin[r.adAsin] || 0) + r.spend;
  assert.deepEqual(byAsin, { A1: 100, A2: 80 });
  // Brand/Display rows carry spend only: no sales or units
  assert.deepEqual(rows.filter((r) => r.adSku === "S2").map((r) => [r.spend, r.sales, r.orders]), [[50, 0, 0], [30, 0, 0]]);
});

test("SB/SD card rows exclude only the SKU-less rows the combined upload saved", () => {
  assert.equal(isCampaignCardRow({ raw: { Date: "Oct 23, 2026", Spend: "₹100" } }), true);
  assert.equal(isCampaignCardRow({ raw: { source: SKU_LESS_SOURCE, ad_type: "SB", rows: 2 } }), false);
  // rows of unknown origin (no source tag) stay card rows, so no card spend is ever dropped
  assert.equal(isCampaignCardRow({ raw: { Campaign: "x" } }), true);
  assert.equal(isCampaignCardRow({}), true);
});

const daily = [
  // Sponsored Products line
  { report_date: "2026-10-22", campaign_name: "KT", ad_group_name: "AG", sku: "A004-4", asin: "B0", spend: 100, sales_7d: 500, orders_7d: 2, units_7d: 3, impressions: 900, clicks: 9, raw: { "Ad Type": "SP" } },
  // seller's per-SKU split of a Brand campaign: named first row, then blank campaign rows
  { report_date: "2026-10-22", campaign_name: "Brand X", ad_group_name: "", sku: "S1", spend: 60, raw: { "Ad Type": "SB" } },
  { report_date: "2026-10-22", campaign_name: "", ad_group_name: "", sku: "S2", spend: 40, raw: { "Ad Type": "SB" } },
  // unsplit Brand campaign with no SKU — two lines, one campaign-day
  { report_date: "2026-10-22", campaign_name: "Brand Y", ad_group_name: "", sku: "", spend: 30, raw: { "Ad Type": "SB" } },
  { report_date: "2026-10-22", campaign_name: "Brand Y", ad_group_name: "", sku: null, spend: 20, raw: { "Ad Type": "SB" } },
  // unsplit Display campaign with no SKU
  { report_date: "2026-10-22", campaign_name: "Display Z", sku: "", spend: 12.5, raw: { "Ad Type": "SD" } },
  // unsplit Brand campaign the SB card already has for that day — the card stays the source
  { report_date: "2026-10-22", campaign_name: "Brand Card", sku: "", spend: 70, raw: { "Ad Type": "SB" } },
  // spend with neither SKU nor campaign — never attributable, so not turned into a campaign row
  { report_date: "2026-10-22", campaign_name: "", sku: "", spend: 5, raw: {} },
];

test("daily copy → SP rows: every line with an Advertised SKU, in the SP table's field names", () => {
  const { spRows } = dailyAmAdsReportRows(daily, [], []);
  assert.deepEqual(spRows.map((r) => r.advertised_sku), ["A004-4", "S1", "S2"]);
  const sp = spRows[0];
  assert.equal(sp.campaign_name, "KT");
  assert.equal(sp.ad_group_name, "AG");
  assert.equal(sp.advertised_asin, "B0");
  assert.equal(sp.spend, 100);
  assert.equal(sp.sales_7d, 500);
  assert.equal(sp.orders_7d, 2);
  assert.equal(sp.units_7d, 3);
  assert.deepEqual(sp.raw, { "Ad Type": "SP" });
  assert.equal(spRows.reduce((s, r) => s + r.spend, 0), 200);
});

test("daily copy → SB/SD rows: SKU-less campaign-days added, card rows kept and preferred", () => {
  const cardSb = [
    { report_date: "2026-10-22", campaign_name: "Brand Card", spend: 71, raw: { Date: "Oct 22, 2026" } },
    // an older SKU-less copy the combined upload saved in the card table: ignored, rebuilt from the daily copy
    { report_date: "2026-10-22", campaign_name: "Brand Y", spend: 50, raw: { source: SKU_LESS_SOURCE } },
  ];
  const cardSd = [{ report_date: "2026-10-21", campaign_name: "Display Q", spend: 9, raw: { Date: "Oct 21, 2026" } }];
  const { sbRows, sdRows } = dailyAmAdsReportRows(daily, cardSb, cardSd);
  assert.deepEqual(sbRows.map((r) => [r.campaign_name, r.spend]), [["Brand Card", 71], ["Brand Y", 50]]);
  assert.equal(sbRows[1].raw.source, SKU_LESS_SOURCE);
  assert.equal(sbRows[1].raw.rows, 2);
  assert.deepEqual(sdRows.map((r) => [r.campaign_name, r.spend]), [["Display Q", 9], ["Display Z", 12.5]]);
  // totals: card 71 (not the daily 70) + Brand Y 50 + SD 9 + 12.5; the unattributable 5 is never a campaign row
  const total = [...sbRows, ...sdRows].reduce((s, r) => s + r.spend, 0);
  assert.equal(total, 142.5);
});

test("a campaign-day on either card table blocks the SKU-less row, whatever its ad type", () => {
  const { sbRows, sdRows } = dailyAmAdsReportRows(
    [{ report_date: "2026-10-22", campaign_name: "Moved", sku: "", spend: 10, raw: { "Ad Type": "SB" } }],
    [],
    [{ report_date: "2026-10-22", campaign_name: "Moved", spend: 11, raw: { Date: "Oct 22, 2026" } }],
  );
  assert.deepEqual(sbRows, []);
  assert.deepEqual(sdRows.map((r) => r.spend), [11]);
});

test("SB/SD campaign-day in both card and daily upload: the LATER created_at wins (9 Dec 2026, Chewy Tube 2 Dec)", () => {
  const card = [{ report_date: "2026-12-02", campaign_name: "Chewy Tube - Brand ad", spend: 127.04, sales: 682.86, created_at: "2026-12-04T05:58:00Z", raw: { Date: "Dec 2, 2026" } }];
  const dailySkuLess = [
    { report_date: "2026-12-02", campaign_name: "Chewy Tube - Brand ad", sku: "", spend: 182.44, sales_7d: 455.24, created_at: "2026-12-09T03:52:00Z", raw: { "Ad Type": "SB" } },
  ];
  const newer = dailyAmAdsReportRows(dailySkuLess, card, []);
  assert.equal(newer.sbRows.length, 1);
  assert.equal(newer.sbRows[0].raw.source, SKU_LESS_SOURCE);
  assert.equal(newer.sbRows[0].spend, 182.44);
  assert.equal(newer.sbRows[0].sales, 455.24);
  assert.equal(newer.sbRows[0].created_at, "2026-12-09T03:52:00.000Z");
  // card re-uploaded after the daily upload: the card wins
  const cardLater = dailyAmAdsReportRows(dailySkuLess, [{ ...card[0], created_at: "2026-12-09T04:00:00Z" }], []);
  assert.deepEqual(cardLater.sbRows.map((r) => [r.spend, r.sales]), [[127.04, 682.86]]);
  // same instant, or a copy with no created_at: the card stays (earlier rule)
  assert.deepEqual(dailyAmAdsReportRows(dailySkuLess, [{ ...card[0], created_at: "2026-12-09T03:52:00Z" }], []).sbRows.map((r) => r.spend), [127.04]);
  assert.deepEqual(dailyAmAdsReportRows(dailySkuLess, [{ ...card[0], created_at: undefined }], []).sbRows.map((r) => r.spend), [127.04]);
  assert.deepEqual(dailyAmAdsReportRows([{ ...dailySkuLess[0], created_at: undefined }], card, []).sbRows.map((r) => r.spend), [127.04]);
  // an SD card row of the same campaign-day is replaced too (type-agnostic key), and other card days stay
  const mixed = dailyAmAdsReportRows(dailySkuLess, [{ report_date: "2026-12-03", campaign_name: "Chewy Tube - Brand ad", spend: 90, created_at: "2026-12-04T05:58:00Z", raw: {} }], card);
  assert.deepEqual(mixed.sdRows, []);
  assert.deepEqual(mixed.sbRows.map((r) => [r.report_date, r.spend]), [["2026-12-03", 90], ["2026-12-02", 182.44]]);
});

test("newer SKU-less copy replaces the card, but a per-SKU split of that campaign-day still wins", async () => {
  const { amazonAdRowsForReports } = await import("./amazonAdSourceRules.ts");
  const sbCard = [{ report_date: "2026-12-02", campaign_name: "B", spend: 100, sales: 500, created_at: "2026-12-04T00:00:00Z", raw: {} }];
  const daily = [
    { id: 1, report_date: "2026-12-02", campaign_name: "B", ad_group_name: "", sku: "", spend: 120, sales_7d: 300, created_at: "2026-12-09T00:00:00Z", raw: { "Ad Type": "SB" } },
    { id: 2, report_date: "2026-12-02", campaign_name: "B", ad_group_name: "", sku: "S1", spend: 60, sales_7d: 0, created_at: "2026-12-09T00:00:00Z", raw: { "Ad Type": "SB" } },
  ];
  const r = amazonAdRowsForReports([], sbCard, [], daily);
  assert.deepEqual(r.sbRows.map((x) => x.spend), [120], "newer daily copy replaces the older card row");
  const split = spCampaignDays(r.spRows);
  assert.deepEqual(r.sbRows.filter((x) => !isSplitCoveredCampaignRow(x, split)), [], "split per SKU: the SB row is dropped as before");
});

test("daily fill: card days keep the card, days without SP card rows come from the daily upload", () => {
  const sp = [{ report_date: "2026-10-29", campaign_name: "SP1", advertised_sku: "S1", spend: 100, raw: { Date: "29 Oct" } }];
  const sb = [{ report_date: "2026-11-18", campaign_name: "Brand", spend: 70, raw: {} }];
  const daily = [
    { report_date: "2026-10-29", campaign_name: "SP1", sku: "S1", spend: 999, raw: {} }, // card has this day: ignored
    { report_date: "2026-11-18", campaign_name: "SP1", sku: "S1", spend: 40, sales_7d: 200, raw: {} },
    { report_date: "2026-11-18", campaign_name: "Display", sku: "", spend: 25, raw: { "Ad Type": "SD" } },
  ];
  const { spRows, campaignRows } = amazonSpendRowsWithDailyFill(sp, sb, [], daily);
  const total = (rows: Record<string, unknown>[]) => rows.reduce((a: number, r) => a + Number(r.spend), 0);
  assert.equal(total(spRows), 140);
  assert.deepEqual(campaignRows.map((r) => [r.campaign_name, r.spend]).sort(), [["Brand", 70], ["Display", 25]]);
  // no daily rows: exactly the card result
  assert.deepEqual(amazonSpendRowsWithDailyFill(sp, sb, [], []), amazonCardSpendRows(sp, sb, []));
});

test("summary card spend: daily upload fills days after the SP card, per period, with first/last for coverage", () => {
  const sp = [{ report_date: "2026-10-29", campaign_name: "SP1", advertised_sku: "S1", spend: 100, raw: { Date: "29 Oct" } }];
  const daily = [
    { report_date: "2026-11-20", campaign_name: "SP1", sku: "S1", spend: 50, raw: {} },
    { report_date: "2026-11-21", campaign_name: "SP1", sku: "S1", spend: 30, raw: {} },
    { report_date: "2026-11-21", campaign_name: "SP2", sku: "S2", spend: 12, raw: {} },
  ];
  assert.deepEqual(amazonSpendWithDailyFillIn(sp, [], [], daily, "2026-11-21", "2026-11-21"), { spend: 42, first: "2026-11-21", last: "2026-11-21" });
  assert.deepEqual(amazonSpendWithDailyFillIn(sp, [], [], daily, "2026-11-20", "2026-11-20"), { spend: 50, first: "2026-11-20", last: "2026-11-20" });
  // card days still come from the card only
  assert.deepEqual(amazonSpendWithDailyFillIn(sp, [], [], daily, "2026-10-29", "2026-10-29"), { spend: 100, first: "2026-10-29", last: "2026-10-29" });
  // nothing anywhere: no coverage
  assert.deepEqual(amazonSpendWithDailyFillIn(sp, [], [], [], "2026-11-21", "2026-11-21"), { spend: 0, first: null, last: null });
});

test("dedupeDailyAmAdsRows: an exact re-upload counts once; a same-key line with other figures is kept", async () => {
  const { dedupeDailyAmAdsRows } = await import("./amazonAdSourceRules.ts");
  const base = { report_date: "2026-11-07", campaign_name: "C", ad_group_name: "G", sku: "S", asin: "A", spend: 27.37, sales_7d: 0, clicks: 4, impressions: 280, raw: { "Ad Type": "SP" } };
  const r = dedupeDailyAmAdsRows([{ ...base, id: 1 }, { ...base, id: 2 }, { ...base, id: 3, spend: 5 }]);
  assert.equal(r.rows.length, 2);
  assert.equal(r.duplicates, 1);
  assert.equal(Math.round(r.duplicateSpend * 100), 2737);
  assert.equal(r.conflicts, 1);
  assert.ok(r.rows.some((x) => x.id === 2), "keeps the newest copy");
});

test("amazonAdRowsForReports: daily upload per day, SP/SB/SD cards only for days the daily upload lacks", async () => {
  const { amazonAdRowsForReports } = await import("./amazonAdSourceRules.ts");
  const spCard = [
    { report_date: "2026-12-03", campaign_name: "SP1", advertised_sku: "X", spend: 100, sales_7d: 400, raw: { Date: "x" } },
    { report_date: "2026-12-04", campaign_name: "SP1", advertised_sku: "X", spend: 999, sales_7d: 1, raw: { Date: "x" } },
  ];
  const sbCard = [
    { report_date: "2026-12-03", campaign_name: "SB1", spend: 50, sales: 200, raw: {} },
    { report_date: "2026-12-04", campaign_name: "SB1", spend: 60, sales: 240, raw: {} },
  ];
  const daily = [
    { id: 1, report_date: "2026-12-04", campaign_name: "SP1", ad_group_name: "g", sku: "X", spend: 90, sales_7d: 300, raw: { "Ad Type": "SP" } },
    { id: 2, report_date: "2026-12-04", campaign_name: "SP1", ad_group_name: "g", sku: "X", spend: 90, sales_7d: 300, raw: { "Ad Type": "SP" } },
  ];
  const r = amazonAdRowsForReports(spCard, sbCard, [], daily);
  assert.deepEqual(r.dailyDays, ["2026-12-04"]);
  assert.deepEqual(r.cardDays, ["2026-12-03"]);
  assert.equal(r.duplicates, 1);
  const sp = (d: string) => r.spRows.filter((x) => x.report_date === d).reduce((t, x) => t + x.spend, 0);
  assert.equal(sp("2026-12-03"), 100, "card SP on a day with no daily upload");
  assert.equal(sp("2026-12-04"), 90, "daily SP wins over the card that day, counted once");
  assert.equal(r.sbRows.length, 2, "SB card rows on both days (daily days keep them, as the Ad Spend report did)");
});

test("missingDays lists the window days with no ad data", async () => {
  const { missingDays } = await import("./amazonAdSourceRules.ts");
  assert.deepEqual(missingDays("2026-12-01", "2026-12-04", ["2026-12-01", "2026-12-03"]), ["2026-12-02", "2026-12-04"]);
});

test("amazonSpendSheetRows: lists every line the totals count — SKU lines, SKU-less SB lines and SB/SD card rows — so Σ sheet = total", async () => {
  const { amazonAdRowsForReports, amazonSpendSheetRows, dedupeDailyAmAdsRows, SPEND_SHEET_SOURCE } = await import("./amazonAdSourceRules.ts");
  const daily = [
    { id: 1, report_date: "2026-12-08", campaign_name: "SP1", ad_group_name: "g", sku: "S1", spend: 100, sales_7d: 400, created_at: "2026-12-09T03:00:00Z", raw: { "Ad Type": "SP", "Spend": 100 } },
    // a split campaign-day: per-SKU line wins, the SB card row of that campaign-day is not counted
    { id: 2, report_date: "2026-12-08", campaign_name: "Split", ad_group_name: "", sku: "S2", spend: 30, sales_7d: 0, created_at: "2026-12-09T03:00:00Z", raw: { "Ad Type": "SB" } },
    // SKU-less Sponsored Brands lines (two lines, one with 0 spend but sales)
    { id: 3, report_date: "2026-12-08", campaign_name: "Brand NoSku", ad_group_name: "a", sku: "", spend: 50, sales_7d: 200, created_at: "2026-12-09T03:00:00Z", raw: { "Ad Type": "SB" } },
    { id: 4, report_date: "2026-12-08", campaign_name: "Brand NoSku", ad_group_name: "b", sku: "", spend: 0, sales_7d: 20, created_at: "2026-12-09T03:00:00Z", raw: { "Ad Type": "SB" } },
    // no SKU and no campaign: in no total, so not listed
    { id: 5, report_date: "2026-12-08", campaign_name: "", ad_group_name: "", sku: "", spend: 7, sales_7d: 0, raw: { "Ad Type": "SB" } },
  ];
  const sbCard = [
    { report_date: "2026-12-08", campaign_name: "Split", spend: 31, sales: 90, created_at: "2026-12-08T00:00:00Z", raw: { Date: "x" } },
    { report_date: "2026-12-08", campaign_name: "Card Only", spend: 12, sales: 60, created_at: "2026-12-08T00:00:00Z", raw: { Date: "x", "Campaign Name": "Card Only" } },
  ];
  const sdCard = [{ report_date: "2026-12-07", campaign_name: "Display", spend: 9, sales_14d: 0, raw: { Date: "y" } }];
  const src = amazonAdRowsForReports([], sbCard, sdCard, daily);
  const split = spCampaignDays(src.spRows);
  const counted = (r: Record<string, unknown>) => !isSplitCoveredCampaignRow(r, split);
  const sheet = amazonSpendSheetRows(src.spRows, src.sbRows, src.sdRows, counted, dedupeDailyAmAdsRows(daily).rows);
  const totalSpend = src.spRows.reduce((t, r) => t + r.spend, 0) + [...src.sbRows, ...src.sdRows].filter(counted).reduce((t, r) => t + r.spend, 0);
  assert.equal(sheet.spend, totalSpend);
  assert.equal(sheet.spend, 100 + 30 + 50 + 12 + 9);
  assert.equal(sheet.sales, 400 + 0 + 220 + 60 + 0);
  assert.deepEqual(sheet.rows.map((r) => [r.raw.Source, r.raw.Campaign, r.raw["Spend (counted)"]]), [
    [SPEND_SHEET_SOURCE.daily, "SP1", 100],
    [SPEND_SHEET_SOURCE.daily, "Split", 30],
    [SPEND_SHEET_SOURCE.sbCard, "Card Only", 12],
    [SPEND_SHEET_SOURCE.daily, "Brand NoSku", 50],
    [SPEND_SHEET_SOURCE.daily, "Brand NoSku", 0],
    [SPEND_SHEET_SOURCE.sdCard, "Display", 9],
  ]);
  // the uploaded columns ride along behind the leading columns
  assert.equal(sheet.rows[0].raw["Ad Type"], "SP");
  assert.equal(sheet.rows[2].raw["Campaign Name"], "Card Only");
  assert.equal(sheet.rows[0].raw["Uploaded at"], "2026-12-09T03:00:00Z");
});
