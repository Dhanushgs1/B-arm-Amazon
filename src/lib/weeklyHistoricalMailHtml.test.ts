import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The Weekly and Historical mail bodies (send-email.ts buildHtml) must never show "Est.", "Estimated" or
// "N/A" (user spec 9 Dec 2026). Loaded through jiti with the "@/" alias, like the other report tests.
process.env.NEXT_PUBLIC_SUPABASE_URL ||= "http://localhost:54321";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= "test-anon-key";
const SRC_POSIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const jiti = createJiti(import.meta.url, { alias: { "@/": `${SRC_POSIX}/` } });
const { buildHtml } = await jiti.import(`${SRC_POSIX}/pages/api/send-email.ts`) as { buildHtml: (t: string, d: Record<string, unknown>, to: string) => string };
const { weeklyKpis, weeklyCompareRows } = await jiti.import(`${SRC_POSIX}/lib/weeklyEmailKpis.ts`) as typeof import("./weeklyEmailKpis.ts");

const FORBIDDEN = /Est\.|Estimated|N\/A/;

test("weekly mail: KPI rows from weeklyCompareRows render Gross/Net/GST/CPC/ACOS/TACOS without Est./N/A", () => {
  const base = { units: 10, allReturns: 1, returnsTracked: true, grossSales: 10000, netSales: 9000, hasAds: true };
  const last = weeklyKpis({ ...base, spend: 1000, adSales: 4000, adOrders: 4 });
  const now = weeklyKpis({ ...base, spend: 800, adSales: 0, adOrders: 0, grossSales: 0, netSales: 0 }); // uncomputable ACOS/TACOS
  const html = buildHtml("weeklyReport", {
    channel: "Meesho", currency: "INR", accountName: "B-ARM", thisLabel: "4 Dec – 10 Dec", lastLabel: "27 Nov – 3 Dec",
    compare: weeklyCompareRows({ last, now }), gainers: [], losers: [], bestSellers: [],
    platforms: [{ name: "Meesho", sales: 0 }], platformLabel: "Platform Gross Sales (this week)", salesBasisLabel: "Net Sales",
    departments: [], notes: [],
  }, "x@example.com");
  assert.doesNotMatch(html, FORBIDDEN);
  for (const want of ["Gross Sales", "Net Sales", "Ad Spend (without GST)", "Ad Spend (with GST)", "Ad Sales", "CPC", "ACOS", "TACOS", "25.00%", "—"]) {
    assert.ok(html.includes(want), want);
  }
});

test("historical mail: totals with null ratios, derived ad sales and no ads render without Est./N/A", () => {
  const totals = (acos: number | null, tacos: number | null) => ({
    spend: 1000, spendTax: 1180, adRevenue: 0, estAdRevenue: 2500, totalRevenue: 0, netSales: 0, cpc: 295,
    acos: { value: acos, basis: acos === null ? "MissingPrice" : "AdOrdersXPrice" }, tacos: { value: tacos, basis: tacos === null ? "NoDenominator" : "Actual" },
  });
  for (const noAds of [false, true]) {
    const html = buildHtml("historicalReport", {
      channel: "Meesho", currency: "INR", endDate: "09.12.2026", win30Start: "10.11.2026", win7Start: "03.12.2026",
      skuCount: 3, units30: 10, noAds, sales30: 0, sales7: 0, totalSpend30: 1180, totalSpend7: 500,
      topWorstAcos: [{ sku: "S1", name: "One", spend: 900, spendTax: 1062, acos: 0.5, acosBasis: "PriceFallback" }],
      totals30: totals(0.4, null), totals7: totals(null, null), notes: [], dataWarnings: ["⚠ Data availability: test"], missingPriceSkus: ["S9"],
    }, "x@example.com");
    assert.doesNotMatch(html, FORBIDDEN, `noAds=${noAds}`);
    assert.ok(html.includes("Ad spend (with GST)"));
    assert.ok(html.includes("S9"));
    if (!noAds) assert.ok(html.includes("40.00%") && html.includes("—"));
    else assert.ok(html.includes("0.00%"));
  }
});
