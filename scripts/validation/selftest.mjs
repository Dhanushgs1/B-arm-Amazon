// Self-test of the weekly/monthly calculation fixes against SYNTHETIC data (selftest-fixtures.mjs) in
// an in-memory fake database — no network, no real data, nothing written anywhere.
//
//   APP_ROOT=$PWD node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/selftest.mjs
//
// Point APP_ROOT at an older checkout (git worktree) to see the same figures from the old code: it
// prints every figure, then fails on each one that is not the planted right answer.
process.env.NEXT_PUBLIC_SUPABASE_URL ||= "http://fake.supabase.local";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= "anon";
const { installFakeDb } = await import("./fake-db.mjs");
const { tables } = await import("./selftest-fixtures.mjs");
installFakeDb(tables);
const ROOT = process.env.APP_ROOT || process.cwd();
const L = (p) => import(`${ROOT}/src/lib/${p}.ts`);
const r0 = (n) => Math.round(n * 100) / 100;
const TW = { start: "2026-11-23", end: "2026-11-29" }, LW = { start: "2026-11-16", end: "2026-11-22" };

const got = {};
const { loadAmazonSkuPeriodData } = await L("amazonSkuPeriodData");
const { weeklyPeriods } = await L("weeklySalesExport");
const a = await loadAmazonSkuPeriodData({ periods: weeklyPeriods(TW, LW), includeAds: false });
const [aL, aT] = a.periodTotals;
got["Amazon last week units"] = aL.orders;
got["Amazon last week Total Sales"] = r0(aL.totalSales);
got["Amazon this week units (26 Nov missing from MIS → filled from daily upload)"] = aT.orders;
got["Amazon this week Total Sales"] = r0(aT.totalSales);
const sku = (s) => a.visibleRows.find((p) => p.sku === s)?.periods[aT.label];
got["Amazon SCG-B-2 this week units (order at 01:30 IST 23 Nov, stored with +00:00)"] = sku("SCG-B-2")?.orders ?? 0;
got["Amazon SCG-B-3 this week Total Sales (return, no orders this week)"] = r0(sku("SCG-B-3")?.totalSales ?? 0);
got["Amazon GSB01 this week Total Sales (FBA return, no orders in either week)"] = r0(sku("GSB01")?.totalSales ?? 0);

const cs = await L("channelSummary");
const fk = await cs.fetchFlipkartOrderSummary(TW.start, TW.end);
got["Flipkart this week units (lines loaded 3x; 2 cancelled later; partial return 2+1; 28 Nov + one 24 Nov line from daily upload)"] = fk.current.units;
got["Flipkart this week distinct orders"] = fk.current.orders;
got["Flipkart this week INVOICED sales (ERP MIS input; return events not sales)"] = fk.current.sales;
got["Flipkart this week units without invoice data (flagged, not estimated)"] = fk.current.missingUnits;
got["Flipkart this week returns (3 returns, 3 date formats, 1 loaded twice)"] = fk.current.allReturns;
got["Flipkart last week units (clean data — must not change)"] = fk.previous.units;
const { buildFlipkartWeeklySalesWorkbook } = await L("flipkartWeeklySalesExport");
const wb = (await buildFlipkartWeeklySalesWorkbook({ thisWeek: TW, lastWeek: LW })).wb;
const text = Object.values(wb.Sheets["Executive Dashboard"]).map((c) => (c && typeof c === "object" && "v" in c ? String(c.v) : "")).join("\n");
got["Flipkart weekly AOV text"] = (/average order value of (₹[\d,]+)/.exec(text) || [])[1] ?? "not found";

const ms = await cs.fetchMeeshoSummary(TW.start, TW.end);
got["Meesho this week units (2 cancelled; stale copy loaded later)"] = ms.current.units;
got["Meesho this week gross sales"] = ms.current.sales;

const web = await cs.fetchBarmSummary("2026-10-23", "2026-10-29");
got["Website 23-29 Oct units (Shopify live; cancelled/voided and uploaded files ignored)"] = web.current.units;
got["Website 23-29 Oct orders (Shopify order numbers)"] = web.current.orders;
got["Website 23-29 Oct sales"] = web.current.sales;
got["Website 16-22 Oct sales (WooCommerce history — must not change)"] = web.previous.sales;

const sm = await L("searchTermMonthly");
const mailOn = (d) => (sm.periodAwaitingMail ? sm.periodAwaitingMail(d)?.label : sm.periodDueOn(d)?.label) ?? "—";
got["Search Term mail on 31 Oct (month not over)"] = mailOn("2026-10-31");
got["Search Term mail on 3 Nov"] = mailOn("2026-11-03");

const want = {
  "Amazon last week units": 16,
  "Amazon last week Total Sales": 9000,
  "Amazon this week units (26 Nov missing from MIS → filled from daily upload)": 15,
  "Amazon this week Total Sales": 6500,
  "Amazon SCG-B-2 this week units (order at 01:30 IST 23 Nov, stored with +00:00)": 1,
  "Amazon SCG-B-3 this week Total Sales (return, no orders this week)": -1000,
  "Amazon GSB01 this week Total Sales (FBA return, no orders in either week)": -300,
  "Flipkart this week units (lines loaded 3x; 2 cancelled later; partial return 2+1; 28 Nov + one 24 Nov line from daily upload)": 20,
  "Flipkart this week distinct orders": 10,
  "Flipkart this week INVOICED sales (ERP MIS input; return events not sales)": 3640,
  "Flipkart this week units without invoice data (flagged, not estimated)": 7,
  "Flipkart this week returns (3 returns, 3 date formats, 1 loaded twice)": 3,
  "Flipkart last week units (clean data — must not change)": 5,
  "Flipkart weekly AOV text": "₹800",
  "Meesho this week units (2 cancelled; stale copy loaded later)": 5,
  "Meesho this week gross sales": 1750,
  "Website 23-29 Oct units (Shopify live; cancelled/voided and uploaded files ignored)": 14,
  "Website 23-29 Oct sales": 37786,
  "Website 23-29 Oct orders (Shopify order numbers)": 7,
  "Website 16-22 Oct sales (WooCommerce history — must not change)": 13495,
  "Search Term mail on 31 Oct (month not over)": "Sep 2026",
  "Search Term mail on 3 Nov": "Oct 2026",
};
let fails = 0;
for (const [k, v] of Object.entries(want)) {
  const ok = String(got[k]) === String(v);
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${k}: ${got[k]}${ok ? "" : `   (expected ${v})`}`);
}
console.log(`\n${Object.keys(want).length - fails} passed, ${fails} failed`);
process.exitCode = fails ? 1 : 0;
