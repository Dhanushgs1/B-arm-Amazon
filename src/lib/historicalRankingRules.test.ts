import test from "node:test";
import assert from "node:assert/strict";
import { isRankable, rankAcos, bestPerforming, worstPerforming } from "./historicalRankingRules.ts";
import { ratioText } from "./acosTacosRules.ts";

const camp = (name: string, spend: number, adRevenue: number, price: number) => ({ name, spend, adRevenue, price });

test("actual ACOS = pre-tax spend ÷ ad sales", () => {
  assert.deepEqual(rankAcos({ spend: 200, adRevenue: 1000, price: 499 }), { value: 0.236, basis: "Actual", denominator: 1000 });
});

test("no ad sales with spend: price-fallback ACOS = spend ÷ selling price, plain percentage text", () => {
  const r = rankAcos({ spend: 250, adRevenue: 0, price: 500 });
  assert.deepEqual(r, { value: 0.59, basis: "PriceFallback", denominator: 500 });
  assert.equal(ratioText(r), "59.00%");
});

test("no ad sales and zero price: no value (MissingPrice) and not rankable (never Spend ÷ 1)", () => {
  assert.deepEqual(rankAcos({ spend: 500, adRevenue: 0, price: 0 }), { value: null, basis: "MissingPrice", denominator: 0 });
  assert.equal(isRankable({ spend: 500, adRevenue: 0, price: 0 }), false);
  assert.equal(isRankable({ spend: 500, adRevenue: 0, price: Number.NaN }), false);
});

test("no spend is not rankable", () => {
  assert.equal(isRankable({ spend: 0, adRevenue: 1000, price: 1000 }), false);
});

test("best performing uses only actual ACOS and ignores N/A and estimated rows", () => {
  const rows = [
    camp("No price, no sales", 800, 0, 0),   // N/A
    camp("Estimate", 50, 0, 1000),            // 5% (Est.) — would be "best" if estimates were ranked
    camp("Branded", 100, 1000, 1000),         // 10%
    camp("Generic", 500, 1000, 1000),         // 50%
    camp("Zero spend", 0, 3000, 1000),
  ];
  assert.deepEqual(bestPerforming(rows, 5).map((r) => r.name), ["Branded", "Generic"]);
});

test("optimize list ranks highest ACOS first, includes estimates, skips N/A", () => {
  const rows = [
    camp("Low", 100, 1000, 1000),      // 10%
    camp("NoSales", 900, 0, 1000),     // 90% (Est.)
    camp("High", 600, 1000, 1000),     // 60%
    camp("NA", 900, 0, 0),             // N/A
  ];
  assert.deepEqual(worstPerforming(rows, 5).map((r) => r.name), ["NoSales", "High", "Low"]);
});

test("limit is applied after ranking, and ties keep input order", () => {
  const rows = [camp("A", 100, 1000, 1), camp("B", 100, 1000, 1), camp("C", 200, 1000, 1)];
  assert.deepEqual(bestPerforming(rows, 2).map((r) => r.name), ["A", "B"]);
});
