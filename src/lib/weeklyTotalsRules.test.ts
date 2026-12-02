import test from "node:test";
import assert from "node:assert/strict";
import { totalUnits, distinctOrderCount } from "./weeklyTotalsRules.ts";

const rows = [
  { sku: "A", periods: { W1: { orders: 5 }, W2: { orders: 7 } } },
  // 1 order + 1 return → net sales 0 in both weeks, but the SKU sheet still lists it.
  { sku: "ZERO", periods: { W1: { orders: 1 }, W2: { orders: 1 } } },
];
test("dashboard unit totals include zero-net-sales SKUs", () => {
  assert.equal(totalUnits(rows, "W1"), 6);
  assert.equal(totalUnits(rows, "W2"), 8);
});
test("distinct order totals include zero-net-sales SKUs and de-duplicate shared orders", () => {
  const ids = new Map([["A|W2", new Set(["O1", "O2"])], ["ZERO|W2", new Set(["O2", "O3"])]]);
  assert.equal(distinctOrderCount(rows, ids, "W2"), 3);
});
