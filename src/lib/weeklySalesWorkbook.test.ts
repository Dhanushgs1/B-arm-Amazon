import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Smoke test of the shared weekly workbook renderer with a fixture: every channel gets Gross and Net
// columns, a "Sales & Ads Summary" first sheet built from the same KPIs the mail uses, and no
// Est. / Estimated / N/A anywhere in the workbook.
process.env.NEXT_PUBLIC_SUPABASE_URL ||= "http://localhost:54321";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= "test-anon-key";
const SRC_POSIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const jiti = createJiti(import.meta.url, { alias: { "@/": `${SRC_POSIX}/` } });
const { renderWeeklySalesWorkbook, weeklyPeriods } = await jiti.import(`${SRC_POSIX}/lib/weeklySalesExport.ts`) as typeof import("./weeklySalesExport.ts");
const { weeklyCompareRows } = await jiti.import(`${SRC_POSIX}/lib/weeklyEmailKpis.ts`) as typeof import("./weeklyEmailKpis.ts");

const thisWeek = { start: "2026-12-04", end: "2026-12-10" };
const lastWeek = { start: "2026-11-27", end: "2026-12-03" };
const periods = weeklyPeriods(thisWeek, lastWeek);
const [L, T] = periods.map((p) => p.label);
const stat = (orders: number, allReturns: number, price: number) => ({
  orders, allReturns, returns: allReturns, totalOrders: orders - allReturns, price, grossSales: orders * price, totalSales: (orders - allReturns) * price,
});
const row = { sku: "A1", name: "Alpha kit", periods: { [L]: stat(10, 1, 100), [T]: stat(12, 2, 100) }, grandTotalSales: 1900, hasActivity: true };
const data = {
  dataPulledAt: "2026-12-11T00:00:00Z", dataThrough: "2026-12-10", staleDays: 0, returnCoverageWarnings: [] as string[],
  visibleRows: [row], rowsByCategory: [row], catBySku: new Map([["A1", "Gynecology"]]),
  categoryAgg: new Map([["Gynecology", { periods: { [L]: { sales: 900, units: 10 }, [T]: { sales: 1000, units: 12 } }, grandSales: 1900, grandUnits: 22 }]]),
  periodTotals: [], stockOf: () => undefined, adsOf: () => undefined, hasAdData: false,
  orderCountOf: () => 1, orderIdsBySkuPeriod: new Map([[`A1|${L}`, new Set(["o1"])], [`A1|${T}`, new Set(["o2"])]]),
};
const channel = { name: "TestCh", grossSalesHeader: "Gross Sales (order value)", salesHeader: "Net Sales (after returns)", listingCheck: "listing", pulledAtNote: (d: string) => d, methodNotes: [] };

function allText(wb: { Sheets: Record<string, Record<string, { v?: unknown }>> }) {
  return Object.values(wb.Sheets).flatMap((ws) => Object.entries(ws).filter(([k]) => !k.startsWith("!")).map(([, c]) => String(c?.v ?? ""))).join("\n");
}

test("weekly workbook: Gross + Net columns, Sales & Ads Summary first, KPIs = mail rows, no Est./N/A", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const built = renderWeeklySalesWorkbook({ thisWeek, lastWeek, periods, data: data as any, channel, adTotals: { [L]: { spend: 100, adSales: 400, adOrders: 2 }, [T]: { spend: 120, adSales: 0, adOrders: 0 } } });
  assert.equal(built.wb.SheetNames[0], "Sales & Ads Summary");
  assert.equal(built.kpis.now.grossSales, 1200);
  assert.equal(built.kpis.now.netSales, 1000);
  assert.equal(built.kpis.now.tacos.value!.toFixed(6), (0.1 * 1.18).toFixed(6)); // 120 × 1.18 / gross 1200
  assert.equal(built.kpis.last.acos.value!.toFixed(6), (0.25 * 1.18).toFixed(6));
  const text = allText(built.wb as never);
  assert.doesNotMatch(text, /Est\.|Estimated|N\/A/);
  assert.ok(text.includes("Gross Sales (order value)") && text.includes("Net Sales (after returns)"));
  // The mail's rows are built from the very same kpis object.
  const rows = weeklyCompareRows(built.kpis);
  assert.equal(rows.find((r) => r.label.startsWith("TACOS"))!.thisStr, "11.80%");
});

test("weekly workbook without ad data: ACOS / TACOS 0.00% (Shopify-style)", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const built = renderWeeklySalesWorkbook({ thisWeek, lastWeek, periods, data: data as any, channel: { ...channel, returnsTracked: false } });
  assert.equal(built.kpis.now.acos.value, 0);
  assert.equal(built.kpis.now.tacos.value, 0);
  assert.equal(built.kpis.now.spend, 0);
});

test("weekly SKU Ad Sales sheet: per SKU ad sales, GST-inclusive spend, CPC / ACOS / TACOS from the shared rule; blank when no ad sales", () => {
  const adsMap: Record<string, { spend: number; adSales: number; adOrders: number }> = {
    [`A1|${L}`]: { spend: 100, adSales: 400, adOrders: 2 },
    [`A1|${T}`]: { spend: 120, adSales: 0, adOrders: 0 },
  };
  const amazonData = { ...data, hasAdData: true, adsOf: (sku: string, label: string) => adsMap[`${sku}|${label}`] };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const built = renderWeeklySalesWorkbook({ thisWeek, lastWeek, periods, data: amazonData as any, channel: { ...channel, name: "Amazon" }, adTotals: { [L]: { spend: 100, adSales: 400, adOrders: 2 }, [T]: { spend: 120, adSales: 0, adOrders: 0 } } });
  const ws = built.wb.Sheets["SKU Ad Sales"] as Record<string, { v?: unknown }>;
  assert.ok(ws, "SKU Ad Sales sheet exists");
  // Last-week block starts at column D (index 3): Price D, Gross E, Net F, Spend G, Spend with GST H, Ad Orders I, Ad Sales J, CPC K, ACOS L, TACOS M.
  assert.equal(ws["G3"].v, 100);
  assert.equal(ws["H3"].v, 118); // 100 x 1.18
  assert.equal(ws["I3"].v, 2);
  assert.equal(ws["J3"].v, 400);
  assert.equal(ws["K3"].v, 59); // 118 / 2 ad orders
  assert.equal(ws["L3"].v, 0.295); // 118 / 400
  assert.equal(ws["J4"].v, 400); // TOTAL row sums the SKU ad sales
  // This-week block: spend but no ad sales → ACOS is blank, never a price estimate.
  assert.equal(typeof ws["V3"]?.v === "number", false);
  assert.doesNotMatch(allText(built.wb as never), /Est\.|Estimated/);
});
