import test from "node:test";
import assert from "node:assert/strict";
import { weekAdKpis, roasOf, acosPctOf, productMapForPeriod } from "./weeklyEmailKpis.ts";

const days = ["2026-09-11", "2026-09-12", "2026-09-13", "2026-09-14", "2026-09-15", "2026-09-16", "2026-09-17"];

test("weekAdKpis sums SP sales_7d over every day of the week, not just the end date", () => {
  const sp = days.map((d) => ({ report_date: d, spend: 100, sales_7d: 400 }));
  const { spend, adSales } = weekAdKpis(sp, [], [], "2026-09-11", "2026-09-17");
  assert.equal(spend, 700);
  assert.equal(adSales, 2800); // the old end-date-only reading gave 400
  assert.equal(acosPctOf({ spend, adSales }).toFixed(2), "29.50"); // GST-inclusive: 700 × 1.18 ÷ 2800
  assert.equal(roasOf({ spend, adSales }).toFixed(4), (4 / 1.18).toFixed(4));
});

test("weekAdKpis sums SB sales and SD sales_14d over every in-range day and ignores out-of-range rows", () => {
  const sb = [{ report_date: "2026-09-10", spend: 999, sales: 999 }, { report_date: "2026-09-11", spend: 10, sales: 50 }, { report_date: "2026-09-17", spend: 10, sales: 50 }];
  const sd = [{ report_date: "2026-09-12", spend: 5, sales_14d: 20 }, { report_date: "2026-09-16", spend: 5, sales_14d: 20 }, { report_date: "2026-09-18", spend: 999, sales_14d: 999 }];
  assert.deepEqual(weekAdKpis([], sb, sd, "2026-09-11", "2026-09-17"), { spend: 30, adSales: 140, adOrders: 0 });
});

test("weekAdKpis includes both boundary days and skips rows with no date", () => {
  const sp = [{ report_date: "2026-09-11", spend: 1, sales_7d: 2 }, { report_date: "2026-09-17", spend: 1, sales_7d: 2 }, { spend: 50, sales_7d: 50 }];
  assert.deepEqual(weekAdKpis(sp, [], [], "2026-09-11", "2026-09-17"), { spend: 2, adSales: 4, adOrders: 0 });
});

test("weekAdKpis applies the SP spend divisor to spend only, never to sales", () => {
  const sp = [{ report_date: "2026-09-12", spend: 90, sales_7d: 300 }];
  assert.deepEqual(weekAdKpis(sp, [], [], "2026-09-11", "2026-09-17", () => 3), { spend: 30, adSales: 300, adOrders: 0 });
});

test("ROAS/ACOS are 0, not NaN/Infinity, with no spend or no sales", () => {
  assert.equal(roasOf({ spend: 0, adSales: 100 }), 0);
  assert.equal(acosPctOf({ spend: 100, adSales: 0 }), 0);
});

test("productMapForPeriod uses the workbook's net Total Sales and gross Orders per SKU", () => {
  const products = [
    { sku: "A", name: "Alpha", category: "Gynecology", periods: { W2: { orders: 4, totalSales: 0 } } }, // fully returned
    { sku: "B", name: "Beta", category: "Pediatrics", periods: { W1: { orders: 2, totalSales: 500 } } },
  ];
  const w2 = productMapForPeriod(products, "W2");
  assert.equal(w2.size, 1);
  assert.deepEqual(w2.get("A"), { name: "Alpha", sku: "A", category: "Gynecology", sales: 0, units: 4 });
});

// ── 9 Dec 2026 spec: platform KPIs shared by the workbook sheet and the mail ─────────────────
import { weeklyKpis, weeklyCompareRows, weeklyKpiSheetRows, weekSalesTotals, GST_MULTIPLIER } from "./weeklyEmailKpis.ts";

const base = { units: 10, allReturns: 2, customerReturns: 1, returnsTracked: true, grossSales: 10000, netSales: 8000 };

test("weekAdKpis counts SP units_7d as ad orders and reads SD sales when sales_14d is absent", () => {
  const sp = [{ report_date: "2026-09-12", spend: 100, sales_7d: 400, units_7d: 3 }];
  const sd = [{ report_date: "2026-09-12", spend: 10, sales: 50 }];
  assert.deepEqual(weekAdKpis(sp, [], sd, "2026-09-11", "2026-09-17"), { spend: 110, adSales: 450, adOrders: 3 });
});

test("weeklyKpis: GST x1.18, CPC on spend with GST / ad orders, ACOS on ad sales, TACOS on GROSS", () => {
  const k = weeklyKpis({ ...base, hasAds: true, spend: 1000, adSales: 4000, adOrders: 5 });
  assert.equal(k.spendInclGst, 1000 * GST_MULTIPLIER);
  assert.equal(k.cpc, 1180 / 5);
  assert.equal(k.acos.value!.toFixed(6), (0.25 * 1.18).toFixed(6));
  assert.equal(k.tacos.value!.toFixed(6), (0.1 * 1.18).toFixed(6)); // 1000 × 1.18 / gross 10000, never net 8000
  const noOrders = weeklyKpis({ ...base, hasAds: true, spend: 1000, adSales: 0, adOrders: 0 });
  assert.equal(noOrders.cpc, 1180);
});

test("weeklyKpis: ROAS = ad sales ÷ Spend with Tax (spend × 1.18), same basis as ACOS; sheet row says so", () => {
  const k = weeklyKpis({ ...base, hasAds: true, spend: 1000, adSales: 4000, adOrders: 5 });
  assert.equal(k.roas.toFixed(6), (4000 / 1180).toFixed(6)); // 3.389831, not 4.000000 (ex-GST)
  assert.equal((k.roas * k.acos.value!).toFixed(6), "1.000000"); // ROAS × ACOS = 1 on one basis
  assert.equal(weeklyKpis({ ...base, hasAds: true, spend: 0, adSales: 4000, adOrders: 0 }).roas, 0);
  const sheet = weeklyKpiSheetRows("last", "this", { last: k, now: k }).aoa;
  assert.ok(sheet.some((r) => String(r[0]) === "ROAS (ad sales ÷ spend with Tax)"));
  assert.equal(weeklyKpis({ ...base, hasAds: false, spend: 5, adSales: 9, adOrders: 1 }).roas, 0);
});

test("weeklyKpis: a platform with no ad data reads 0 spend and 0.00% ratios", () => {
  const k = weeklyKpis({ ...base, hasAds: false, spend: 999, adSales: 999, adOrders: 9 });
  assert.equal(k.spend, 0);
  assert.equal(k.acos.value, 0);
  assert.equal(k.tacos.value, 0);
  const rows = weeklyCompareRows({ last: k, now: k });
  assert.equal(rows.find((r) => r.label.startsWith("ACOS"))!.thisStr, "0.00%");
  assert.equal(rows.find((r) => r.label.startsWith("TACOS"))!.thisStr, "0.00%");
});

test("mail compare rows: Gross + Net + spend without/with GST + Ad Sales + CPC + ACOS + TACOS, never Est./N/A", () => {
  const last = weeklyKpis({ ...base, hasAds: true, spend: 1000, adSales: 4000, adOrders: 5 });
  const now = weeklyKpis({ ...base, hasAds: true, spend: 500, adSales: 0, adOrders: 0, grossSales: 0, netSales: 0 }); // uncomputable ratios
  const rows = weeklyCompareRows({ last, now });
  const labels = rows.map((r) => r.label);
  for (const want of ["Gross Sales", "Net Sales", "Ad Spend (without GST)", "Ad Spend (with GST)", "Ad Sales", "CPC", "ACOS", "TACOS"]) {
    assert.ok(labels.some((l) => l.startsWith(want)), want);
  }
  const text = JSON.stringify(rows);
  assert.doesNotMatch(text, /Est\.|Estimated|N\/A/);
  assert.equal(rows.find((r) => r.label.startsWith("ACOS"))!.thisStr, "—");
  assert.equal(rows.find((r) => r.label.startsWith("ACOS"))!.lastStr, "29.50%");
});

test("workbook KPI sheet rows: numeric ratio cells, blank when uncomputable, no Est./N/A", () => {
  const last = weeklyKpis({ ...base, hasAds: true, spend: 1000, adSales: 4000, adOrders: 5 });
  const now = weeklyKpis({ ...base, hasAds: true, spend: 500, adSales: 0, adOrders: 0, grossSales: 0, netSales: 0 });
  const { aoa, formats } = weeklyKpiSheetRows("W1", "W2", { last, now });
  assert.equal(aoa.length, formats.length);
  const acosRow = aoa.find((r) => String(r[0]).startsWith("ACOS"))!;
  assert.equal(acosRow[1], 0.295);
  assert.equal(acosRow[2], "");
  assert.doesNotMatch(JSON.stringify(aoa), /Est\.|Estimated|N\/A/);
  assert.ok(aoa.some((r) => String(r[0]).startsWith("Gross Sales")) && aoa.some((r) => String(r[0]).startsWith("Net Sales")));
});

test("weekSalesTotals splits gross (grossSales, else price x orders) from net (totalSales)", () => {
  const rows = [
    { periods: { W: { orders: 4, allReturns: 1, returns: 1, totalSales: 300, grossSales: 400, price: 100 } } },
    { periods: { W: { orders: 2, allReturns: 0, returns: 0, totalSales: 100, price: 50 } } }, // no grossSales: 2 x 50
  ];
  assert.deepEqual(weekSalesTotals(rows, "W"), { units: 6, allReturns: 1, customerReturns: 1, grossSales: 500, netSales: 400 });
});
