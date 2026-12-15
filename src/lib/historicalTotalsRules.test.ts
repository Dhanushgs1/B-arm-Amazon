import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeGrandTotals, buildAcosTacosSheet, skuAcos, findBannedWords, netSalesValue,
  ACOS_TACOS_SHEET_NAME, ACOS_TACOS_COLS, AT, PLATFORM_TOTAL_LABEL, UNMAPPED_SHEET_LABEL,
  type GrandPairInput, type GrandSkuInput, type AcosTacosSkuInput, type AcosTacosWindow,
} from "./historicalTotalsRules.ts";
import { auditAoa, AUDIT_SHEET_NAME } from "./acosTacosRules.ts";

const close = (a: number | null | undefined, b: number, eps = 1e-9) => assert.ok(a !== null && a !== undefined && Math.abs(a - b) < eps, `${a} ≈ ${b}`);

// ── Analysis report GRAND TOTAL ────────────────────────────────────────────────────────────
// SKU A is advertised by TWO campaigns (C1, C2), so its SKU-grain figures repeat on both rows.
// SKU B is advertised by one campaign (C1). Naive row sums would count A's orders/returns/units twice.
const pairs: GrandPairInput[] = [
  { sku: "A", spend: 100, spendTax: 118, advUnits: 5, adRevenue: 1000, price: 200 }, // C1 x A — actual
  { sku: "A", spend: 50, spendTax: 59, advUnits: 3, adRevenue: 0, price: 200 },      // C2 x A — derived 3 × 200
  { sku: "B", spend: 250, spendTax: 295, advUnits: 2, adRevenue: 600, price: 250 },  // C1 x B — actual
];
const skus: GrandSkuInput[] = [
  { sku: "A", totalUnits: 30, orderUnits: 10, returns: 2, totalRevenue: 5000, price: 200 },
  { sku: "B", totalUnits: 6, orderUnits: 4, returns: 0, totalRevenue: 1000, price: 250 },
];

test("Orders and Returns are counted once per SKU, not once per campaign row", () => {
  const t = computeGrandTotals(pairs, skus);
  assert.equal(t.orderUnits, 14);
  assert.equal(t.returns, 2);
  assert.equal(t.totalUnits, 36);
  assert.equal(t.totalRevenue, 6000);
});

test("Ad Sales total = actual + derived (ad orders × price) per campaign row", () => {
  const t = computeGrandTotals(pairs, skus);
  assert.equal(t.actualAdRevenue, 1600);
  assert.equal(t.derivedAdRevenue, 600);
  assert.equal(t.adRevenue, 2200);
});

test("Net Sales = gross − returned units × price (Price = gross ÷ orders, as the Weekly report); gross is unchanged", () => {
  const t = computeGrandTotals(pairs, skus);
  assert.equal(t.totalRevenue, 6000);
  assert.equal(t.netRevenue, 6000 - 2 * (5000 / 10)); // SKU A: gross 5000 over 10 orders → 500 a unit
  assert.equal(netSalesValue(1000, 3, 0), 1000); // no orders, no price → no deduction (no invented value)
  assert.equal(netSalesValue(0, 2, 250, 0), -500); // returns with no orders in the window → selling price
  assert.equal(netSalesValue(1200, 1, 999, 4), 900); // orders present → gross ÷ orders, not the selling price
});

test("Final is Orders minus Returns, unclamped", () => {
  assert.equal(computeGrandTotals(pairs, skus).final, 12);
  assert.equal(computeGrandTotals([], [{ sku: "C", totalUnits: 0, orderUnits: 0, returns: 5, totalRevenue: 0 }]).final, -5);
});

test("total ACOS = Σ Spend with Tax ÷ Σ ad sales — not an average, not raw ex-GST spend", () => {
  const t = computeGrandTotals(pairs, skus);
  close(t.acos.value, (400 * 1.18) / 2200);
  assert.equal(t.acos.basis, "Actual");
  assert.notEqual(t.acos.value, 400 / 2200);
});

test("total TACOS = Σ spend ÷ Σ gross total sales", () => {
  close(computeGrandTotals(pairs, skus).tacos.value, (400 * 1.18) / 6000);
});

test("spend with no ad sales anywhere: total ACOS is blank-valued (NoDenominator), never Est./N/A", () => {
  const t = computeGrandTotals([{ sku: "A", spend: 300, spendTax: 354, advUnits: 0, adRevenue: 0 }], skus);
  assert.equal(t.acos.value, null);
  assert.equal(t.acos.basis, "NoDenominator");
});

test("CPC total = Spend with GST ÷ ad orders; Spend with GST when there are none (never N/A)", () => {
  close(computeGrandTotals(pairs, skus).cpc, 472 / 10);
  assert.equal(computeGrandTotals([{ sku: "X", spend: 100, spendTax: 118, advUnits: 0, adRevenue: 0 }], []).cpc, 118);
  assert.equal(computeGrandTotals([], []).cpc, 0);
});

test("empty input yields zero sums and 0% (NoSpend) ratios", () => {
  const t = computeGrandTotals([], []);
  assert.equal(t.spend, 0);
  assert.equal(t.acos.basis, "NoSpend");
  assert.equal(t.tacos.basis, "NoSpend");
});

// ── ACOS & TACOS sheet ─────────────────────────────────────────────────────────────────────
const win = (o: Partial<AcosTacosWindow>): AcosTacosWindow => ({
  spend: 0, spendTax: 0, adOrders: 0, actualAdSales: 0, derivedAdSales: 0, orders: 0, returns: 0, totalSales: 0, ...o,
});
const sheetSkus: AcosTacosSkuInput[] = [
  // Actual ad revenue + actual sales.
  { sku: "A", asin: "B0A", name: "Alpha", price: 200,
    w30: win({ spend: 100, spendTax: 118, adOrders: 4, actualAdSales: 800, orders: 10, returns: 2, totalSales: 2000 }),
    w7: win({ spend: 20, spendTax: 23.6, adOrders: 1, actualAdSales: 200, orders: 2, returns: 0, totalSales: 400 }) },
  // Ad orders but no ad revenue: derived ad sales 3 × 150.
  { sku: "B", asin: "B0B", name: "Beta", price: 150,
    w30: win({ spend: 90, spendTax: 106.2, adOrders: 3, derivedAdSales: 450, orders: 5, returns: 1, totalSales: 750 }),
    w7: win({}) },
  // Spend, no ad orders, no sales, no price → both ratios blank (MissingPrice).
  { sku: "C", asin: "", name: "Gamma", price: 0,
    w30: win({ spend: 50, spendTax: 59 }),
    w7: win({ spend: 10, spendTax: 11.8 }) },
];
const unmapped = { w30: win({ spend: 30, spendTax: 35.4 }), w7: win({}) };
const sheet = buildAcosTacosSheet(sheetSkus, unmapped, { label30: "Last 30 days (x)", label7: "Last 7 days (y)" });

test("sheet name is 'ACOS & TACOS' and the audit sheet is 'Calculation audit'", () => {
  assert.equal(ACOS_TACOS_SHEET_NAME, "ACOS & TACOS");
  assert.equal(AUDIT_SHEET_NAME, "Calculation audit");
});

test("columns are exactly the specified set, in order, for both window blocks", () => {
  assert.deepEqual([...ACOS_TACOS_COLS], [
    "SKU", "ASIN", "Product Name", "Selling Price", "Ad Spend without GST", "Ad Spend with GST", "Ad Orders",
    "Ad Sales", "Total Orders", "Returns", "Final Orders", "Total Sales (gross)", "Net Sales", "CPC", "ACOS", "TACOS",
    "ACOS denominator (Ad Sales used)", "ACOS basis", "TACOS denominator (Total Sales used)", "TACOS basis",
  ]);
  assert.equal(sheet.headerRows.length, 2);
  for (const r of sheet.headerRows) assert.deepEqual(sheet.aoa[r], [...ACOS_TACOS_COLS]);
  assert.equal(sheet.aoa[sheet.captionRows[0]][0], "Last 30 days (x)");
  assert.equal(sheet.aoa[sheet.captionRows[1]][0], "Last 7 days (y)");
});

test("each block has one row per SKU, the unmapped row when it has spend, then a platform total row", () => {
  assert.equal(sheet.totalRows.length, 2);
  assert.equal(sheet.aoa[sheet.totalRows[0]][0], PLATFORM_TOTAL_LABEL);
  assert.equal(sheet.unmappedRows.length, 1); // 7-day unmapped has no spend → no row
  assert.equal(sheet.aoa[sheet.unmappedRows[0]][0], UNMAPPED_SHEET_LABEL);
  assert.deepEqual(sheet.aoa.slice(sheet.headerRows[0] + 1, sheet.headerRows[0] + 4).map((r) => r[0]), ["A", "B", "C"]);
});

test("CPC = Spend with GST ÷ AD orders (not final orders); Spend with GST when ad orders = 0", () => {
  const rowA = sheet.aoa[sheet.headerRows[0] + 1];
  close(rowA[AT.cpc] as number, 118 / 4, 0.006); // final orders would be 8 → 14.75
  const rowC = sheet.aoa[sheet.headerRows[0] + 3];
  assert.equal(rowC[AT.cpc], 59);
});

test("missing price → ACOS and TACOS cells are blank, flagged MissingPrice on the audit rows", () => {
  const rowC = sheet.aoa[sheet.headerRows[0] + 3];
  assert.equal(rowC[AT.acos], "");
  assert.equal(rowC[AT.tacos], "");
  assert.equal(rowC[AT.price], "");
  const auditC = sheet.auditRows.find((r) => r.sku === "C" && r.window === "Last 30 days")!;
  assert.equal(auditC.acos.basis, "MissingPrice");
  assert.equal(auditC.tacos.basis, "MissingPrice");
});

test("derived ad sales: Ad Sales = ad orders × price, ACOS on it, basis AdOrdersXPrice", () => {
  const rowB = sheet.aoa[sheet.headerRows[0] + 2];
  assert.equal(rowB[AT.adSales], 450);
  close(rowB[AT.acos] as number, 0.236); // 90 × 1.18 / 450
  assert.equal(skuAcos(sheetSkus[1].w30, 150).basis, "AdOrdersXPrice");
});

test("ratio cells are numbers (fractions), never text", () => {
  const rowA = sheet.aoa[sheet.headerRows[0] + 1];
  assert.equal(typeof rowA[AT.acos], "number");
  close(rowA[AT.acos] as number, 0.1475);
  close(rowA[AT.tacos] as number, 0.059);
});

test("Total Sales stays gross; Net Sales = gross − returns × price", () => {
  const rowA = sheet.aoa[sheet.headerRows[0] + 1];
  assert.equal(rowA[AT.totalSales], 2000);
  assert.equal(rowA[AT.netSales], 2000 - 2 * 200);
  assert.equal(rowA[AT.final], 8);
});

test("platform total row: Σ of the rows (incl. unmapped spend), ratios Σ ÷ Σ — not an average", () => {
  const t = sheet.totals.w30;
  assert.equal(t.spend, 100 + 90 + 50 + 30);
  assert.equal(t.adSales, 800 + 450);
  assert.equal(t.totalSales, 2750);
  assert.equal(t.netSales, 1600 + 600 + 0);
  close(t.acos.value, (270 * 1.18) / 1250);
  close(t.tacos.value, (270 * 1.18) / 2750);
  const avg = (0.125 + 0.2) / 2;
  assert.notEqual(t.acos.value, avg);
  const row = sheet.aoa[sheet.totalRows[0]];
  assert.equal(row[AT.spend], 270);
  close(row[AT.acos] as number, Math.round(((270 * 1.18) / 1250) * 10000) / 10000);
  close(row[AT.cpc] as number, Math.round(((118 + 106.2 + 59 + 35.4) / 7) * 100) / 100);
});

test("7-day block totals use only the 7-day figures", () => {
  const t = sheet.totals.w7;
  assert.equal(t.spend, 30);
  assert.equal(t.adSales, 200);
  close(t.acos.value, (30 * 1.18) / 200);
});

test("no 'Est.', 'Estimated' or 'N/A' anywhere in the sheet AOA or the audit AOA", () => {
  assert.deepEqual(findBannedWords(sheet.aoa), []);
  // The audit sheet's basis words are allowed there, but still never Est./N/A.
  assert.deepEqual(findBannedWords(auditAoa(sheet.auditRows)), []);
  assert.equal(findBannedWords([["12.5% (Est.)", "N/A", "Estimated"]]).length, 3);
});

test("audit rows: every SKU × window plus each platform total and the unmapped row", () => {
  assert.equal(sheet.auditRows.length, 3 + 1 + 1 + 3 + 0 + 1);
});

// ── Source-level checks on the Amazon Historical export (it needs Supabase, so it is scanned) ──
const SRC = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "historicalAnalysisReportExport.ts"), "utf8");

test("export source: no Est. / Estimated / N/A string anywhere (cells, Notes, payload)", () => {
  assert.ok(!/\bEst\.|Estimated|N\/A/.test(SRC), "banned word found in historicalAnalysisReportExport.ts");
});

test("export source: orders are read from the ERP table only", () => {
  assert.match(SRC, /fetchMisAmazonOrders\([^\n]*\{ erpOnly: true \}\)/);
});

test("export source: the stale-data note no longer says ad spend is not gated by the ERP range (15 Dec 2026)", () => {
  assert.ok(!/aren't gated by this/.test(SRC));
  assert.match(SRC, /counted only through that same last ERP order day/);
});

test("export source: the old 'TACOS' sheet name is gone; ACOS & TACOS and the audit sheet are appended", () => {
  assert.ok(!SRC.includes('"TACOS")'));
  assert.ok(SRC.includes("book_append_sheet(wb, wsAt, ACOS_TACOS_SHEET_NAME)"));
  assert.ok(SRC.includes("book_append_sheet(wb, wsAudit, AUDIT_SHEET_NAME)"));
  assert.ok(!SRC.includes("cpcPerNetOrder"));
});

test("Flipkart / Meesho floor (seller rule): Final = max(0, Orders − Returns), Net = price × that; Amazon unclamped", () => {
  const w = (orders: number, returns: number, totalSales: number): AcosTacosWindow => ({ spend: 0, spendTax: 0, adOrders: 0, actualAdSales: 0, derivedAdSales: 0, orders, returns, totalSales });
  const skus: AcosTacosSkuInput[] = [
    { sku: "R", asin: "", name: "returns only", price: 670, w30: w(0, 1, 0), w7: w(0, 1, 0) },
    { sku: "S", asin: "", name: "sold", price: 100, w30: w(3, 1, 300), w7: w(3, 1, 300) },
  ];
  const fk = buildAcosTacosSheet(skus, null, { label30: "30", label7: "7" }, { platform: "Flipkart", floorFinalAtZero: true });
  assert.equal(fk.totals.w30.final, 2);       // 0 + 2, not 2 − 1
  assert.equal(fk.totals.w30.netSales, 200);  // R adds 0, S 300 − 100
  assert.equal(fk.totals.w30.returns, 2);     // returns column still shows every return
  const am = buildAcosTacosSheet(skus, null, { label30: "30", label7: "7" });
  assert.equal(am.totals.w30.final, 1);
  assert.equal(am.totals.w30.netSales, 200 - 670);
});

test("denominator columns show the exact sales used for ACOS and TACOS, with the basis of each", () => {
  const numeric = sheet.aoa.filter((r) => typeof r[AT.acos] === "number");
  assert.ok(numeric.length > 0);
  for (const r of numeric) {
    assert.equal(typeof r[AT.acosDen], "number");
    assert.equal(typeof r[AT.tacosDen], "number");
    assert.ok(typeof r[AT.acosBasis] === "string" && typeof r[AT.tacosBasis] === "string");
    if (r[AT.acosBasis] === "Actual revenue") assert.equal(r[AT.acosDen], r[AT.adSales]);
    if (r[AT.tacosBasis] === "Actual revenue") assert.equal(r[AT.tacosDen], r[AT.totalSales]);
  }
  // Totals: the ACOS denominator is Σ Ad Sales and the TACOS denominator is Σ Total Sales (gross).
  const t = sheet.aoa[sheet.totalRows[0]];
  assert.equal(t[AT.acosDen], t[AT.adSales]);
  assert.equal(t[AT.tacosDen], t[AT.totalSales]);
});
