import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The report modules import through the "@/" alias, so load them the same way the other report tests
// do. The Meesho / Shopify loaders (Supabase) are swapped for in-memory fakes via a more specific alias.
const SRC_POSIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const FAKE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chist-")).replace(/\\/g, "/");
fs.writeFileSync(
  `${FAKE_DIR}/meeshoSkuPeriodData.ts`,
  `export async function loadMeeshoSkuPeriodData(opts) { const f = globalThis.__fakeMeesho; f.calls.push(opts); return f.build(opts.periods[0]); }\n`,
);
fs.writeFileSync(
  `${FAKE_DIR}/shopifySkuPeriodData.ts`,
  `export async function loadShopifySkuPeriodData(opts) { return globalThis.__fakeShopify.build(opts.periods[0]); }\n`,
);
const jiti = createJiti(import.meta.url, {
  alias: {
    "@/lib/meeshoSkuPeriodData": `${FAKE_DIR}/meeshoSkuPeriodData.ts`,
    "@/lib/shopifySkuPeriodData": `${FAKE_DIR}/shopifySkuPeriodData.ts`,
    "@/": `${SRC_POSIX}/`,
  },
});
const sheetMod = await jiti.import(`${SRC_POSIX}/lib/historicalAcosTacosSheet.ts`) as typeof import("./historicalAcosTacosSheet.ts");
const chMod = await jiti.import(`${SRC_POSIX}/lib/channelHistoricalReportExport.ts`) as typeof import("./channelHistoricalReportExport.ts");
const ratios = await jiti.import(`${SRC_POSIX}/lib/historicalReportRatios.ts`) as typeof import("./historicalReportRatios.ts");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const XLSX = await jiti.import("xlsx-js-style") as any;
const { buildAcosTacosAoa, acosTacosHeader, ACOS_TACOS_SHEET_NAME, AUDIT_SHEET_NAME, UNMAPPED_SKU_LABEL } = sheetMod;

const FORBIDDEN = /Est\.|Estimat|N\/A/;
const col = (name: string) => acosTacosHeader("FSN").indexOf(name);
const close = (a: unknown, b: number) => assert.ok(typeof a === "number" && Math.abs(a - b) < 1e-4, `${a} ≈ ${b}`);

const win = (o: Partial<{ spend: number; adOrders: number; adRevenue: number; orders: number; returns: number; totalSales: number; price: number }>) => ({
  spend: 0, adOrders: 0, adRevenue: 0, orders: 0, returns: 0, price: 0, ...o,
});

test("ACOS & TACOS sheet: header columns, both windows, total row = Σ SKU rows", () => {
  const res = buildAcosTacosAoa({
    platform: "Flipkart", idHeader: "FSN", label30: "Last 30 days", label7: "Last 7 days",
    skus: [
      { sku: "A", productId: "FSN1", name: "Alpha", w30: win({ spend: 100, adOrders: 2, adRevenue: 800, orders: 10, returns: 2, price: 200 }), w7: win({ spend: 30, adRevenue: 200, orders: 3, price: 200 }) },
      { sku: "B", productId: "", name: "Beta", w30: win({ spend: 50, adOrders: 1, orders: 4, returns: 1, price: 100 }), w7: win({ price: 100 }) },
    ],
    unmapped: { w30: { spend: 20 } },
  });
  assert.deepEqual(acosTacosHeader("FSN"), [
    "SKU", "FSN", "Product Name", "Selling Price", "Ad Spend without GST", "Ad Spend with GST", "Ad Orders", "Ad Sales",
    "Total Orders", "Returns", "Final Orders", "Total Sales (gross)", "Net Sales", "CPC", "ACOS", "TACOS",
    "ACOS denominator (Ad Sales used)", "ACOS basis", "TACOS denominator (Total Sales used)", "TACOS basis",
  ]);
  assert.equal(res.headerRows.length, 2);
  assert.equal(res.totalRows.length, 2);
  // 30-day block: A, B, unmapped, total.
  const [h30, h7] = res.headerRows;
  assert.equal(res.aoa[h30 + 1][0], "A");
  assert.equal(res.aoa[h30 + 3][0], UNMAPPED_SKU_LABEL);
  const total30 = res.aoa[res.totalRows[0]];
  for (const c of ["Ad Spend without GST", "Ad Spend with GST", "Ad Orders", "Ad Sales", "Total Orders", "Returns", "Final Orders", "Total Sales (gross)", "Net Sales"]) {
    const sum = [1, 2, 3].reduce((s, i) => s + Number(res.aoa[h30 + i][col(c)] || 0), 0);
    close(total30[col(c)], sum);
  }
  close(total30[col("Ad Spend without GST")], 170);
  // Ratios from sums: ACOS = 170 ÷ (800 + 1×100), TACOS = 170 ÷ (10×200 + 4×100).
  close(total30[col("ACOS")], Math.round((170 * 1.18 / 900) * 10000) / 10000);
  close(total30[col("TACOS")], Math.round((170 * 1.18 / 2400) * 10000) / 10000);
  // 7-day block exists with its own total; B had no spend → 0%.
  assert.equal(res.aoa[h7 + 2][0], "B");
  assert.equal(res.aoa[h7 + 2][col("ACOS")], 0);
  assert.equal(res.aoa[h7 + 2][col("TACOS")], 0);
  assert.equal(res.totals7.spend, 30);
});

test("Flipkart: Total Sales is GROSS (ordered units × price); Net Sales deducts returns; CPC ÷ ad orders", () => {
  const res = buildAcosTacosAoa({
    platform: "Flipkart", idHeader: "FSN", label30: "30", label7: "7",
    skus: [{ sku: "A", productId: "F", name: "A", w30: win({ spend: 403.28, adOrders: 3, adRevenue: 1668, orders: 7, returns: 1, price: 556 }), w7: win({}) }],
  });
  const row = res.aoa[res.headerRows[0] + 1];
  assert.equal(row[col("Total Sales (gross)")], 556 * 7);
  assert.equal(row[col("Net Sales")], 556 * 6);
  close(row[col("CPC")], Math.round(((403.28 * 1.18) / 3) * 100) / 100);
  close(row[col("TACOS")], Math.round((403.28 * 1.18 / (556 * 7)) * 10000) / 10000);
  // Same figures as the shared Flipkart rule.
  const fk = ratios.flipkartWindowRatios({ spend: 403.28, adRevenue: 1668, adUnits: 3, price: 556, orderUnits: 7, returns: 1 });
  assert.equal(fk.totalSales, 556 * 7);
  assert.equal(fk.netSales, 556 * 6);
  close(row[col("ACOS")], Math.round((fk.acos.value as number) * 10000) / 10000);
});

test("Meesho: ACOS = spend ÷ (ad orders × price); no ad orders → spend ÷ price; CPC with no ad orders = spend with GST", () => {
  const res = buildAcosTacosAoa({
    platform: "Meesho", idHeader: "Product ID", label30: "30", label7: "7",
    skus: [
      { sku: "M1", name: "M1", w30: win({ spend: 120, adOrders: 4, orders: 10, totalSales: 3000, price: 300 }), w7: win({}) },
      { sku: "M2", name: "M2", w30: win({ spend: 60, adOrders: 0, orders: 0, price: 250 }), w7: win({}) },
    ],
  });
  const h = res.headerRows[0];
  const m1 = res.aoa[h + 1], m2 = res.aoa[h + 2];
  assert.equal(m1[col("Ad Sales")], 1200);
  close(m1[col("ACOS")], 0.118);
  close(m1[col("TACOS")], 0.0472);
  close(m2[col("ACOS")], Math.round((60 * 1.18 / 250) * 10000) / 10000);
  assert.equal(m2[col("Ad Sales")], 0); // price fallback never enters Ad Sales
  assert.equal(m2[col("Total Sales (gross)")], 0); // …nor Total Sales
  close(m2[col("CPC")], 70.8);
  assert.equal(res.audit.find((a) => a.sku === "M2" && a.window === "Last 30 days")?.acos.basis, "PriceFallback");
});

test("missing price → blank ratio cell, flagged; never a fabricated number", () => {
  const res = buildAcosTacosAoa({
    platform: "Flipkart", idHeader: "FSN", label30: "30", label7: "7",
    skus: [{ sku: "B-VD-TPE-PK5-2", name: "x", w30: win({ spend: 57.16, orders: 3, price: 0 }), w7: win({}) }],
  });
  const row = res.aoa[res.headerRows[0] + 1];
  assert.equal(row[col("Selling Price")], "");
  assert.equal(row[col("ACOS")], "");
  assert.equal(row[col("TACOS")], "");
  assert.deepEqual(res.missingPrice, [{ sku: "B-VD-TPE-PK5-2", window: "Last 30 days" }]);
});

test("Shopify (no ads): ACOS / TACOS 0.00% on rows and totals, spend 0", () => {
  const res = buildAcosTacosAoa({
    platform: "Shopify", idHeader: "Product ID", label30: "30", label7: "7", noAds: true,
    skus: [{ sku: "S", name: "S", w30: win({ spend: 99, orders: 2, totalSales: 1000, price: 500 }), w7: win({ orders: 1, totalSales: 500, price: 500 }) }],
  });
  const t = res.aoa[res.totalRows[0]];
  assert.equal(t[col("Ad Spend without GST")], 0);
  assert.equal(t[col("ACOS")], 0);
  assert.equal(t[col("TACOS")], 0);
  assert.deepEqual(res.totals30.json.acos, { value: 0, basis: "NoSpend" });
});

test("data-availability warning: shown when the range runs past ERP data, never mentions N/A", () => {
  assert.equal(chMod.dataAvailabilityWarning({ platform: "Meesho", table: "meesho_barm_ord", dataThrough: "2026-12-08", endDate: "2026-12-08", staleDays: 0 }), null);
  const w = chMod.dataAvailabilityWarning({ platform: "Meesho", table: "meesho_barm_ord", dataThrough: "2026-11-26", endDate: "2026-12-08", staleDays: 12 });
  assert.match(String(w), /^⚠ Data availability: Meesho orders \(meesho_barm_ord\) only reach 26\.11\.2026/);
  assert.doesNotMatch(String(w), FORBIDDEN);
});

// ── end-to-end with fake loaders (no Supabase) ──
type P = { label: string; start: string; end: string };
function fakeData(p: P, o: { stale?: number; withAds: boolean }) {
  const is30 = p.label === "Last 30 days";
  const rows = [
    { sku: "M1", name: "Kit One", periods: { [p.label]: { orders: is30 ? 10 : 3, allReturns: is30 ? 2 : 0, returns: 0, totalOrders: 0, price: 300, totalSales: 0, grossSales: is30 ? 3000 : 900 } }, grandTotalSales: 1, hasActivity: true },
    { sku: "M2", name: "Kit Two", periods: { [p.label]: { orders: is30 ? 4 : 0, allReturns: 0, returns: 0, totalOrders: 0, price: 0, totalSales: 0, grossSales: is30 ? 1000 : 0 } }, grandTotalSales: 1, hasActivity: true },
  ];
  const ads: Record<string, { spend: number; adUnits: number }> = o.withAds
    ? { [`M1|${p.label}`]: { spend: is30 ? 120 : 40, adUnits: is30 ? 4 : 1 }, [`M9|${p.label}`]: { spend: is30 ? 50 : 10, adUnits: 0 } }
    : {};
  const ids = new Map<string, Set<string>>([[`M1|${p.label}`, new Set(["o1", "o2"])], [`M2|${p.label}`, new Set(["o2"])]]);
  return {
    dataPulledAt: "2026-12-09T00:00:00Z",
    dataThrough: o.stale ? "2026-11-26" : p.end,
    staleDays: o.stale ?? 0,
    returnCoverageWarnings: [],
    visibleRows: rows,
    rowsByCategory: rows,
    catBySku: new Map([["M1", "Kits"], ["M2", "Kits"]]),
    categoryAgg: new Map(),
    periodTotals: [],
    stockOf: () => undefined,
    adsOf: (sku: string, label: string) => ads[`${sku}|${label}`],
    hasAdData: o.withAds,
    orderCountOf: (sku: string, label: string) => ids.get(`${sku}|${label}`)?.size || 0,
    orderIdsBySkuPeriod: ids,
    ...(o.withAds
      ? { priceOf: (sku: string) => ({ price: sku === "M1" ? 300 : sku === "M2" ? 250 : 0, source: "test" }), adSkus: ["M1", "M9"] }
      : {}),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function allCells(wb: any): string[] {
  const out: string[] = [];
  for (const name of wb.SheetNames) {
    for (const row of XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: "" }) as unknown[][]) {
      for (const c of row) if (typeof c === "string") out.push(c);
    }
  }
  return out;
}

test("Meesho workbook: ERP + daily upload loader, renamed sheet, audit last, unmapped-SKU spend included, no Est./N/A", async () => {
  const calls: unknown[] = [];
  (globalThis as Record<string, unknown>).__fakeMeesho = { calls, build: (p: P) => fakeData(p, { stale: 12, withAds: true }) };
  const built = await chMod.buildChannelHistoricalReportWorkbook({ channel: "meesho", endDate: "2026-12-08" });
  assert.ok(calls.length === 2 && calls.every((c) => !(c as { erpOnly?: boolean }).erpOnly));
  assert.deepEqual(built.wb.SheetNames, ["Analysis Report", ACOS_TACOS_SHEET_NAME, "Notes", AUDIT_SHEET_NAME]);
  const at = XLSX.utils.sheet_to_json(built.wb.Sheets[ACOS_TACOS_SHEET_NAME], { header: 1, defval: "" }) as unknown[][];
  const head = acosTacosHeader("Product ID");
  assert.deepEqual(at[1], head);
  // M9 had spend but no order: it still gets a row, so Σ spend = 120 + 50.
  assert.ok(at.some((r) => r[0] === "M9"));
  assert.equal(built.totals30.spend, 170);
  assert.equal(built.totals30.adRevenue, 1200); // Σ ad sales = 4 × 300
  assert.equal(built.totals30.totalRevenue, 4000);
  assert.equal(built.totals30.netSales, 4000 - 2 * 300);
  assert.deepEqual(built.totals30.tacos, { value: Math.round((170 * 1.18 / 4000) * 10000) / 10000, basis: "Actual" });
  // Stale data: TACOS is still computed; a data-availability warning is returned and written to Notes.
  assert.equal(built.dataAvailabilityWarnings.length, 1);
  assert.match(built.dataAvailabilityWarnings[0], /^⚠ Data availability/);
  const cells = allCells(built.wb);
  assert.ok(cells.some((c) => c.startsWith("⚠ Data availability")));
  assert.ok(cells.some((c) => /meesho_barm_ord merged with the daily upload/.test(c)));
  const bad = cells.filter((c) => FORBIDDEN.test(c));
  assert.deepEqual(bad, []);
  assert.doesNotMatch(JSON.stringify({ t30: built.totals30, t7: built.totals7, w: built.topWorstAcos, d: built.dataAvailabilityWarnings }), FORBIDDEN);
});

test("Shopify workbook: no ads → 0.00% ratios (not blank), no Est./N/A anywhere", async () => {
  (globalThis as Record<string, unknown>).__fakeShopify = { build: (p: P) => fakeData(p, { withAds: false }) };
  const built = await chMod.buildChannelHistoricalReportWorkbook({ channel: "shopify", endDate: "2026-12-08" });
  assert.deepEqual(built.totals30.acos, { value: 0, basis: "NoSpend" });
  assert.equal(built.totals30.tacos.value, 0);
  assert.equal(built.noAds, true);
  const ws = built.wb.Sheets["Analysis Report"];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" }) as unknown[][];
  const acosIdx = (rows[1] as string[]).indexOf("ACOS");
  assert.equal(rows[2][acosIdx], 0);
  assert.deepEqual(allCells(built.wb).filter((c) => FORBIDDEN.test(c)), []);
  assert.ok(allCells(built.wb).some((c) => /No ad spend data for Shopify/.test(c)));
});
