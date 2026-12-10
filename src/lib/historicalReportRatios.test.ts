import test from "node:test";
import assert from "node:assert/strict";
import { flipkartWindowRatios, meeshoWindowRatios, historicalTotals, worstAcos } from "./historicalReportRatios.ts";

const vb = (r: { value: number | null; basis: string }) => [r.value, r.basis];

test("Flipkart: actual ACOS from FSN Total Revenue; gross Total Sales = price × ordered units", () => {
  const r = flipkartWindowRatios({ spend: 403.28, adRevenue: 1668, price: 556, orderUnits: 7, returns: 1 });
  assert.deepEqual(vb(r.acos), [403.28 * 1.18 / 1668, "Actual"]);
  assert.equal(r.totalSales, 556 * 7);
  assert.equal(r.netSales, 556 * 6);
  assert.deepEqual(vb(r.tacos), [403.28 * 1.18 / (556 * 7), "Actual"]);
  assert.equal(r.adSales, 1668);
});

test("Flipkart: no ad revenue → ad units × price, else spend ÷ price; no price → blank (MissingPrice)", () => {
  assert.deepEqual(vb(flipkartWindowRatios({ spend: 60, adRevenue: 0, adUnits: 2, price: 300, orderUnits: 0 }).acos), [0.118, "AdOrdersXPrice"]);
  assert.deepEqual(vb(flipkartWindowRatios({ spend: 57.16, adRevenue: 0, price: 499, orderUnits: 0 }).acos), [57.16 * 1.18 / 499, "PriceFallback"]);
  const noPrice = flipkartWindowRatios({ spend: 57.16, adRevenue: 0, price: 0, orderUnits: 3 });
  assert.deepEqual(vb(noPrice.acos), [null, "MissingPrice"]);
  assert.deepEqual(vb(noPrice.tacos), [null, "MissingPrice"]);
  assert.equal(noPrice.totalSales, 0);
  assert.deepEqual(vb(flipkartWindowRatios({ spend: 0, adRevenue: 0, price: 499, orderUnits: 0 }).acos), [0, "NoSpend"]);
});

test("Flipkart: zero orders with spend → TACOS uses the price; never added to Total Sales", () => {
  const r = flipkartWindowRatios({ spend: 100, adRevenue: 0, price: 400, orderUnits: 0, returns: 2 });
  assert.equal(r.totalSales, 0);
  assert.deepEqual(vb(r.tacos), [0.295, "PriceFallback"]);
});

test("Meesho: ACOS = spend ÷ (ad orders × price), else ÷ price; TACOS over real order value", () => {
  const r = meeshoWindowRatios({ spend: 600, adOrders: 4, price: 300, totalRevenue: 6000 });
  assert.deepEqual(vb(r.acos), [0.59, "AdOrdersXPrice"]);
  assert.equal(r.adSales, 1200);
  assert.deepEqual(vb(r.tacos), [0.118, "Actual"]);
  const noOrders = meeshoWindowRatios({ spend: 150, adOrders: 0, price: 300, totalRevenue: 0 });
  assert.deepEqual(vb(noOrders.acos), [0.59, "PriceFallback"]);
  assert.equal(noOrders.adSales, 0);
  assert.deepEqual(vb(noOrders.tacos), [0.59, "PriceFallback"]);
  assert.deepEqual(vb(meeshoWindowRatios({ spend: 0, adOrders: 0, price: 300, totalRevenue: 900 }).acos), [0, "NoSpend"]);
});

test("totals: Σ ÷ Σ, never an average", () => {
  const fk = historicalTotals({ spend: 400, spendTax: 472, adRevenue: 1600, totalRevenue: 4000 });
  assert.deepEqual(fk.json.acos, { value: 0.295, basis: "Actual" });
  assert.deepEqual(fk.json.tacos, { value: 0.118, basis: "Actual" });
  const ms = historicalTotals({ spend: 400, spendTax: 472, adRevenue: 800, totalRevenue: 8000 });
  assert.equal(ms.json.acos.value, 0.59);
  assert.equal(ms.json.tacos.value, 0.059);
  const sh = historicalTotals({ spend: 0, spendTax: 0, adRevenue: 0, totalRevenue: 50000, noAds: true });
  assert.deepEqual(sh.json.acos, { value: 0, basis: "NoSpend" });
  assert.equal(sh.json.tacos.value, 0);
});

test("worstAcos: highest first, uncomputable and small spend dropped, basis kept", () => {
  const list = worstAcos([
    { sku: "A", name: "a", spend: 1000, spendTax: 1180, acos: { value: 0.2, basis: "Actual" } },
    { sku: "B", name: "b", spend: 1000, spendTax: 1180, acos: { value: 1.5, basis: "PriceFallback" } },
    { sku: "C", name: "c", spend: 1000, spendTax: 1180, acos: { value: null, basis: "MissingPrice" } },
    { sku: "D", name: "d", spend: 100, spendTax: 118, acos: { value: 9, basis: "Actual" } },
  ]);
  assert.deepEqual(list.map((x) => [x.sku, x.acos, x.acosBasis]), [["B", 1.5, "PriceFallback"], ["A", 0.2, "Actual"]]);
});
