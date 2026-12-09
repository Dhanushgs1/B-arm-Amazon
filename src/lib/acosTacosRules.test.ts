import test from "node:test";
import assert from "node:assert/strict";
import {
  acos, tacos, overallAcos, overallTacos, adSalesValue, cpc, ratioText, ratioCell, ratioJson, auditAoa, basisLabel,
  missingPriceRows, BLANK, NA, PCT_FMT,
} from "./acosTacosRules.ts";

// User spec 9 Dec 2026 — ACOS priority.
test("ACOS: actual ad sales win", () => {
  const r = acos({ spend: 250, adRevenue: 1000, adOrders: 9, sellingPrice: 999 });
  assert.deepEqual([r.value, r.basis, r.denominator], [0.25, "Actual", 1000]);
});
test("ACOS: no actual ad sales → ad orders × selling price", () => {
  const r = acos({ spend: 120, adRevenue: 0, adOrders: 3, sellingPrice: 200 });
  assert.deepEqual([r.value, r.basis, r.denominator], [0.2, "AdOrdersXPrice", 600]);
});
test("ACOS: ad orders 0 + spend → spend ÷ selling price (approved fallback)", () => {
  const r = acos({ spend: 50, adRevenue: 0, adOrders: 0, sellingPrice: 200 });
  assert.deepEqual([r.value, r.basis, r.denominator], [0.25, "PriceFallback", 200]);
});
test("ACOS: no spend → 0%", () => {
  assert.deepEqual(acos({ spend: 0, adRevenue: 0, sellingPrice: 0 }), { value: 0, basis: "NoSpend", denominator: 0 });
  assert.equal(acos({ spend: 0, adRevenue: 500 }).value, 0);
});
test("ACOS: spend but no valid price → no value (blank), flagged MissingPrice — never a made-up price", () => {
  const r = acos({ spend: 50, adRevenue: 0, adOrders: 2, sellingPrice: 0 });
  assert.deepEqual([r.value, r.basis], [null, "MissingPrice"]);
  assert.equal(ratioCell(r), BLANK);
  assert.equal(ratioText(r), "—");
});

// TACOS priority.
test("TACOS: actual total sales", () => {
  assert.deepEqual(tacos({ spend: 100, totalRevenue: 1000, orders: 5, sellingPrice: 50 }), { value: 0.1, basis: "Actual", denominator: 1000 });
  assert.deepEqual(tacos(100, 1000), { value: 0.1, basis: "Actual", denominator: 1000 });
});
test("TACOS: revenue missing → order qty × price", () => {
  const r = tacos({ spend: 100, totalRevenue: 0, orders: 4, sellingPrice: 250 });
  assert.deepEqual([r.value, r.basis, r.denominator], [0.1, "QtyXPrice", 1000]);
});
test("TACOS: orders 0 + spend → price as denominator", () => {
  const r = tacos({ spend: 30, totalRevenue: 0, orders: 0, sellingPrice: 300 });
  assert.deepEqual([r.value, r.basis], [0.1, "PriceFallback"]);
});
test("TACOS: no spend → 0%, missing price → blank", () => {
  assert.equal(tacos({ spend: 0, totalRevenue: 0 }).value, 0);
  assert.equal(tacos({ spend: 10, totalRevenue: 0, orders: 0, sellingPrice: 0 }).basis, "MissingPrice");
});

test("Ad Sales column: actual, else ad orders × price — never the price fallback", () => {
  assert.equal(adSalesValue(900, 3, 100), 900);
  assert.equal(adSalesValue(0, 3, 100), 300);
  assert.equal(adSalesValue(0, 0, 100), 0);
  assert.equal(adSalesValue(0, 3, 0), 0);
});

test("Overall ratios are Σ ÷ Σ (never averages of SKU %) and never include price fallbacks", () => {
  // SKU A 100/1000 (10%), SKU B 300/1000 (30%) → 400/2000 = 20%, not the 20% average by luck: use uneven.
  const rows = [{ s: 100, r: 1000 }, { s: 300, r: 500 }];
  const o = overallAcos(rows.reduce((t, x) => t + x.s, 0), rows.reduce((t, x) => t + x.r, 0));
  assert.equal(o.value, 400 / 1500);
  assert.notEqual(o.value, (0.1 + 0.6) / 2);
  assert.equal(overallAcos(0, 0).value, 0);
  assert.deepEqual([overallAcos(50, 0).value, overallAcos(50, 0).basis], [null, "NoDenominator"]);
  assert.equal(overallAcos(100, 300, 200).value, 0.2); // older call sites: derived sales added
  assert.equal(overallTacos(100, 1000).value, 0.1);
  assert.equal(overallTacos(0, 0).value, 0);
});

test("CPC = spend incl GST ÷ ad orders; spend incl GST when ad orders = 0", () => {
  assert.equal(cpc(1180, 4), 295);
  assert.equal(cpc(1180, 0), 1180);
  assert.equal(cpc(0, 0), 0);
});

test("No user-facing Est./Estimated/N/A anywhere in text or cells", () => {
  const all = [
    acos({ spend: 1, adRevenue: 10 }), acos({ spend: 1, adOrders: 1, sellingPrice: 10 }), acos({ spend: 1, sellingPrice: 10 }),
    acos({ spend: 0 }), acos({ spend: 1 }), tacos({ spend: 1, orders: 1, sellingPrice: 5 }), overallAcos(5, 0),
  ];
  for (const r of all) {
    const t = ratioText(r);
    assert.doesNotMatch(t, /Est|N\/A/i);
    const c = ratioCell(r);
    assert.ok(typeof c === "number" || c === "");
  }
  assert.equal(NA, "");
  assert.equal(PCT_FMT, "0.00%");
  assert.equal(ratioText(acos({ spend: 1, adRevenue: 8 })), "12.50%");
});

test("ratioCell rounds to 4 dp (two-decimal percent); ratioJson keeps basis", () => {
  assert.equal(ratioCell({ value: 0.123456, basis: "Actual" }), 0.1235);
  assert.deepEqual(ratioJson({ value: 0.123456, basis: "QtyXPrice" }), { value: 0.1235, basis: "QtyXPrice" });
});

test("Audit sheet rows name the basis; missing price is listed as a data issue", () => {
  const row = {
    platform: "Amazon", window: "7d", sku: "X", sellingPrice: 0, spend: 10, adSales: 0, totalSales: 0,
    acos: acos({ spend: 10, sellingPrice: 0 }), tacos: tacos({ spend: 10, sellingPrice: 0 }),
  };
  const aoa = auditAoa([row]);
  assert.equal(aoa.length, 2);
  assert.equal(aoa[1][9], basisLabel("MissingPrice"));
  assert.equal(aoa[1][8], "");
  assert.equal(missingPriceRows([row]).length, 1);
});
