import test from "node:test";
import assert from "node:assert/strict";
import {
  acos, tacos, overallAcos, overallTacos, ratioText, ratioCell, extractEstimatedCells, applyEstimatedFormats,
  PCT_EST_FMT, NA,
} from "./acosTacosRules.ts";

test("actual ACOS when ad revenue > 0", () => {
  assert.deepEqual(acos({ spend: 1504.01, adRevenue: 7587, sellingPrice: 499 }), { value: 1504.01 / 7587, basis: "Actual" });
  assert.equal(ratioText(acos({ spend: 1504.01, adRevenue: 7587 })), "19.8%");
});

test("spend 0 with ad revenue is a real 0% ACOS", () => {
  assert.deepEqual(acos({ spend: 0, adRevenue: 500 }), { value: 0, basis: "Actual" });
});

test("estimated ACOS = spend ÷ selling price when ad revenue is 0", () => {
  const r = acos({ spend: 315.59, adRevenue: 0, sellingPrice: 499 });
  assert.equal(r.basis, "Estimated");
  assert.equal(r.value, 315.59 / 499);
  assert.equal(ratioText(r), "63.2% (Est.)");
});

test("never Spend ÷ 1", () => {
  const r = acos({ spend: 315.59, adRevenue: 0, sellingPrice: 0 });
  assert.deepEqual(r, { value: null, basis: "N/A" });
  assert.equal(ratioText(r), NA);
  assert.deepEqual(acos({ spend: 315.59 }), { value: null, basis: "N/A" });
});

test("both zero = N/A", () => {
  assert.deepEqual(acos({ spend: 0, adRevenue: 0, sellingPrice: 499 }), { value: null, basis: "N/A" });
});

test("Meesho-style ad orders × price is an estimate", () => {
  const r = acos({ spend: 600, adRevenue: 0, sellingPrice: 300, adOrders: 4 });
  assert.deepEqual(r, { value: 0.5, basis: "Estimated" });
});

test("TACOS", () => {
  assert.deepEqual(tacos(250, 1000), { value: 0.25, basis: "Actual" });
  assert.deepEqual(tacos(250, 0), { value: null, basis: "N/A" });
  assert.deepEqual(tacos(0, 1000), { value: 0, basis: "Actual" });
});

test("overall ACOS is Σspend ÷ Σrevenue, not an average of SKU ACOS", () => {
  // SKU A: 100/1000 = 10%; SKU B: 300/600 = 50%; average 30%, true 400/1600 = 25%.
  assert.deepEqual(overallAcos(400, 1600), { value: 0.25, basis: "Actual" });
  assert.deepEqual(overallAcos(400, 0), { value: null, basis: "N/A" });
  assert.deepEqual(overallAcos(400, 0, 800), { value: 0.5, basis: "Estimated" });
  assert.deepEqual(overallTacos(400, 4000), { value: 0.1, basis: "Actual" });
});

test("excel cells: actual number, estimated marker, N/A text", () => {
  assert.equal(ratioCell(acos({ spend: 1, adRevenue: 3 })), 0.3333);
  assert.deepEqual(ratioCell(acos({ spend: 100, sellingPrice: 400 })), { __estimatedRatio: true, v: 0.25 });
  assert.equal(ratioCell(acos({ spend: 0 })), "N/A");
  const aoa: unknown[][] = [["h", "ACOS"], ["a", ratioCell(acos({ spend: 100, sellingPrice: 400 }))], ["b", 0.1]];
  const est = extractEstimatedCells(aoa);
  assert.deepEqual(est, [{ r: 1, c: 1 }]);
  assert.equal(aoa[1][1], 0.25);
  const ws: Record<string, { v: unknown; z?: string }> = { B2: { v: 0.25, z: "0%" }, B3: { v: 0.1, z: "0%" } };
  applyEstimatedFormats(ws, est, ({ r, c }) => `${String.fromCharCode(65 + c)}${r + 1}`);
  assert.equal(ws.B2.z, PCT_EST_FMT);
  assert.equal(ws.B3.z, "0%");
});
