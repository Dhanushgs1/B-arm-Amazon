import test from "node:test";
import assert from "node:assert/strict";
import { estimatedTacos, flipkartWindowRatios, meeshoWindowRatios, historicalTotals, worstAcos } from "./historicalReportRatios.ts";

test("Flipkart: actual ACOS from FSN Total Revenue, pre-tax spend", () => {
  const r = flipkartWindowRatios({ spend: 403.28, adRevenue: 1668, price: 556, netUnits: 6 });
  assert.deepEqual(r.acos, { value: 403.28 / 1668, basis: "Actual" });
  // TACOS over price × net units is an estimate, never labelled Actual.
  assert.equal(r.totalSalesEst, 556 * 6);
  assert.deepEqual(r.tacos, { value: 403.28 / (556 * 6), basis: "Estimated" });
});

test("Flipkart: no ad revenue → Spend ÷ Price (Est.); no price → N/A; nothing → N/A", () => {
  assert.deepEqual(flipkartWindowRatios({ spend: 57.16, adRevenue: 0, price: 499, netUnits: 0 }).acos, { value: 57.16 / 499, basis: "Estimated" });
  const noPrice = flipkartWindowRatios({ spend: 57.16, adRevenue: 0, price: 0, netUnits: 3 });
  assert.deepEqual(noPrice.acos, { value: null, basis: "N/A" });
  assert.deepEqual(noPrice.tacos, { value: null, basis: "N/A" });
  assert.equal(noPrice.totalSalesEst, 0);
  assert.deepEqual(flipkartWindowRatios({ spend: 0, adRevenue: 0, price: 499, netUnits: 0 }).acos, { value: null, basis: "N/A" });
});

test("Flipkart: negative net units (returns of older orders) give no revenue, TACOS N/A", () => {
  const r = flipkartWindowRatios({ spend: 100, adRevenue: 0, price: 400, netUnits: -2 });
  assert.equal(r.totalSalesEst, 0);
  assert.deepEqual(r.tacos, { value: null, basis: "N/A" });
});

test("estimatedTacos keeps N/A as N/A", () => {
  assert.deepEqual(estimatedTacos(100, 0), { value: null, basis: "N/A" });
  assert.deepEqual(estimatedTacos(100, 400), { value: 0.25, basis: "Estimated" });
});

test("Meesho: ACOS always Estimated (ad orders × price, else price); TACOS over real order value", () => {
  const r = meeshoWindowRatios({ spend: 600, adOrders: 4, price: 300, totalRevenue: 6000 });
  assert.deepEqual(r.acos, { value: 0.5, basis: "Estimated" });
  assert.equal(r.adSalesEst, 1200);
  assert.deepEqual(r.tacos, { value: 0.1, basis: "Actual" });
  const noOrders = meeshoWindowRatios({ spend: 150, adOrders: 0, price: 300, totalRevenue: 0 });
  assert.deepEqual(noOrders.acos, { value: 0.5, basis: "Estimated" });
  assert.equal(noOrders.adSalesEst, 0);
  assert.deepEqual(noOrders.tacos, { value: null, basis: "N/A" });
  assert.deepEqual(meeshoWindowRatios({ spend: 0, adOrders: 0, price: 300, totalRevenue: 900 }).acos, { value: null, basis: "N/A" });
});

test("totals: Σ ÷ Σ, never an average; bases follow the data", () => {
  // Flipkart-like: actual ad revenue, estimated total sales.
  const fk = historicalTotals({ spend: 400, spendTax: 472, adRevenue: 1600, totalRevenue: 4000, totalRevenueEstimated: true });
  assert.deepEqual(fk.json.acos, { value: 0.25, basis: "Actual" });
  assert.deepEqual(fk.json.tacos, { value: 0.1, basis: "Estimated" });
  assert.equal(fk.json.totalRevenueBasis, "Estimated");
  // Meesho-like: no ₹ ad revenue → estimated overall ACOS from Σ ad orders × price.
  const ms = historicalTotals({ spend: 400, spendTax: 472, adRevenue: 0, estAdRevenue: 800, totalRevenue: 8000 });
  assert.deepEqual(ms.json.acos, { value: 0.5, basis: "Estimated" });
  assert.deepEqual(ms.json.tacos, { value: 0.05, basis: "Actual" });
  // Shopify: no ad data.
  const sh = historicalTotals({ spend: 0, spendTax: 0, adRevenue: 0, totalRevenue: 50000, noAds: true });
  assert.deepEqual(sh.json.acos, { value: null, basis: "N/A" });
  assert.deepEqual(sh.json.tacos, { value: null, basis: "N/A" });
});

test("worstAcos: highest first, N/A and small spend dropped, basis kept", () => {
  const list = worstAcos([
    { sku: "A", name: "a", spend: 1000, spendTax: 1180, acos: { value: 0.2, basis: "Actual" } },
    { sku: "B", name: "b", spend: 1000, spendTax: 1180, acos: { value: 1.5, basis: "Estimated" } },
    { sku: "C", name: "c", spend: 1000, spendTax: 1180, acos: { value: null, basis: "N/A" } },
    { sku: "D", name: "d", spend: 100, spendTax: 118, acos: { value: 9, basis: "Actual" } },
  ]);
  assert.deepEqual(list.map((x) => [x.sku, x.acos, x.acosBasis]), [["B", 1.5, "Estimated"], ["A", 0.2, "Actual"]]);
});

test("freshness rule: order data ending before the window end makes TACOS N/A, ACOS unchanged", () => {
  const fk = flipkartWindowRatios({ spend: 1000, adRevenue: 5000, price: 200, netUnits: 10, salesIncomplete: true });
  assert.equal(fk.tacos.basis, "N/A");
  assert.equal(fk.acos.value, 0.2);
  const ms = meeshoWindowRatios({ spend: 100, adOrders: 2, price: 250, totalRevenue: 1000, salesIncomplete: true });
  assert.equal(ms.tacos.basis, "N/A");
  assert.equal(ms.acos.basis, "Estimated");
  const t = historicalTotals({ spend: 1000, spendTax: 1180, adRevenue: 5000, totalRevenue: 20000, salesIncomplete: true });
  assert.equal(t.json.tacos.basis, "N/A");
  assert.equal(t.json.salesIncomplete, true);
  assert.equal(historicalTotals({ spend: 1000, spendTax: 1180, adRevenue: 5000, totalRevenue: 20000 }).json.tacos.value, 0.05);
});
