import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Weekly / Monthly / Historical reports and their end date read weekly-upload tables only. These daily-upload
// ORDER tables may stay in operational code (Overall page, forecasting, ad-spend) but never here.
const DAILY = ["barm_daily_am_orders", "barm_daily_fk_orders", "barm_daily_ms_barm_orders"];
const REPORT_FILES = [
  "weeklySalesExport", "flipkartWeeklySalesExport", "meeshoWeeklySalesExport", "shopifyWeeklySalesExport", "barmWeeklySalesExport",
  "channelHistoricalReportExport", "historicalAnalysisReportExport", "flipkartHistoricalReportExport", "historicalEndDate",
  "amazonSkuPeriodData", "flipkartSkuPeriodData", "meeshoSkuPeriodData", "shopifySkuPeriodData",
].map((f) => `src/lib/${f}.ts`);

test("report modules never name a daily-upload order table", () => {
  for (const f of REPORT_FILES) {
    const src = readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    for (const t of DAILY) assert.equal(src.includes(t), false, `${f} reads ${t}`);
  }
});
test("Amazon daily fill is opt-in and guarded before the daily fetch", () => {
  const src = readFileSync("src/lib/misAdapters.ts", "utf8");
  const guard = src.indexOf("if (!opts.fillFromDailyUpload) return rows;");
  assert.ok(guard > 0);
  assert.ok(guard < src.indexOf('fetchAllRows("barm_daily_am_orders"'));
});
test("Meesho daily merge is opt-in and Weekly/Historical callers do not opt in", () => {
  const ord = readFileSync("src/lib/meeshoBarmOrd.ts", "utf8");
  assert.ok(ord.includes("opts.includeDaily === true"));
  assert.ok(ord.includes("includeDaily ? fetchAllRows(MEESHO_DAILY_ORDERS_TABLE"));
  for (const f of ["meeshoWeeklySalesExport", "channelHistoricalReportExport", "historicalEndDate"]) {
    assert.equal(readFileSync(`src/lib/${f}.ts`, "utf8").includes("includeDaily: true"), false, f);
  }
});
