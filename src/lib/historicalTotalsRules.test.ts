import test from "node:test";
import assert from "node:assert/strict";
import { computeGrandTotals, type GrandPairInput, type GrandSkuInput } from "./historicalTotalsRules.ts";

// Fixture: SKU A is advertised by TWO campaigns (C1, C2), so its SKU-grain figures repeat on both rows.
// SKU B is advertised by one campaign (C1). Naive row sums would count A's orders/returns/units twice.
const pairs: GrandPairInput[] = [
  { sku: "A", spend: 100, spendTax: 118, advUnits: 5, adRevenue: 1000 }, // C1 x A — 10%
  { sku: "A", spend: 50, spendTax: 59, advUnits: 3, adRevenue: 0 },      // C2 x A — no ad sales
  { sku: "B", spend: 250, spendTax: 295, advUnits: 2, adRevenue: 600 },  // C1 x B — 41.7%
];
const skus: GrandSkuInput[] = [
  { sku: "A", totalUnits: 30, orderUnits: 10, returns: 2, totalRevenue: 5000 },
  { sku: "B", totalUnits: 6, orderUnits: 4, returns: 0, totalRevenue: 1000 },
];

test("Orders and Returns are counted once per SKU, not once per campaign row", () => {
  const t = computeGrandTotals(pairs, skus);
  assert.equal(t.orderUnits, 14);
  assert.equal(t.returns, 2);
});

test("a plain SUM of the row-level Orders column over-counts; the grand total does not", () => {
  const rowOrders = pairs.map((p) => skus.find((s) => s.sku === p.sku)!.orderUnits);
  assert.equal(rowOrders.reduce((s, v) => s + v, 0), 24);
  assert.equal(computeGrandTotals(pairs, skus).orderUnits, 14);
});

test("Total Units and Total Sales are counted once per SKU", () => {
  const t = computeGrandTotals(pairs, skus);
  assert.equal(t.totalUnits, 36);
  assert.equal(t.totalRevenue, 6000);
});

test("Spend, Spend+Tax, Advertised Units and Ad Sales are summed over pairs", () => {
  const t = computeGrandTotals(pairs, skus);
  assert.equal(t.spend, 400);
  assert.equal(t.spendTax, 472);
  assert.equal(t.advUnits, 10);
  assert.equal(t.adRevenue, 1600);
});

test("Final is Orders minus Returns, unclamped", () => {
  assert.equal(computeGrandTotals(pairs, skus).final, 12);
  const t = computeGrandTotals([], [{ sku: "C", totalUnits: 0, orderUnits: 0, returns: 5, totalRevenue: 0 }]);
  assert.equal(t.final, -5);
});

test("total-row ACOS = Σ pre-tax spend ÷ Σ actual ad sales, not an average of row ACOS", () => {
  const t = computeGrandTotals(pairs, skus);
  assert.deepEqual(t.acos, { value: 400 / 1600, basis: "Actual" });
  // Average of the two actual rows would be (10% + 41.7%) / 2 = 25.8%; true total is 25%.
  assert.notEqual(t.acos.value, (100 / 1000 + 250 / 600) / 2);
});

test("total-row ACOS uses spend EXCLUDING GST", () => {
  const t = computeGrandTotals(pairs, skus);
  assert.notEqual(t.acos.value, 472 / 1600);
});

test("total-row TACOS = Σ pre-tax spend ÷ Σ actual total sales", () => {
  const t = computeGrandTotals(pairs, skus);
  assert.deepEqual(t.tacos, { value: 400 / 6000, basis: "Actual" });
});

test("no ad sales anywhere: total ACOS is N/A, never an estimate or Spend ÷ 1", () => {
  const t = computeGrandTotals([{ sku: "A", spend: 300, spendTax: 354, advUnits: 0, adRevenue: 0 }], skus);
  assert.deepEqual(t.acos, { value: null, basis: "N/A" });
});

test("no orders (zero total sales): total TACOS is N/A", () => {
  const t = computeGrandTotals(pairs, [{ sku: "A", totalUnits: 0, orderUnits: 0, returns: 0, totalRevenue: 0 }]);
  assert.deepEqual(t.tacos, { value: null, basis: "N/A" });
});

test("CPC is Spend+Tax over advertised units; null when there are no units", () => {
  assert.ok(Math.abs((computeGrandTotals(pairs, skus).cpc as number) - 47.2) < 1e-12);
  assert.equal(computeGrandTotals([], []).cpc, null);
});

test("empty input yields zero sums and N/A ratios", () => {
  const t = computeGrandTotals([], []);
  assert.equal(t.spend, 0);
  assert.equal(t.acos.basis, "N/A");
  assert.equal(t.tacos.basis, "N/A");
});
