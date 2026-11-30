import test from "node:test";
import assert from "node:assert/strict";
import { shopifyLinesFrom, shopifyCutover, wooBeforeCutover, skuIndexFromWoo } from "./barmWebsiteSourceRules.ts";

const googleRows = [
  { invoice: "SHOPIFY-2026-10-23-Postpartum Kit", order_date: "2026-10-23", product_name: "Postpartum Kit", quantity: 2, price: 2699 },
  { invoice: "SHOPIFY-2026-10-24-Breast Pump", order_date: "2026-10-24", product_name: "Breast Pump", quantity: 1, price: 1500 },
  { invoice: "ORDER-2026-10-20-10PICKIT-1", order_date: "2026-10-20", product_name: "10PICKIT", quantity: 1, price: 300 }, // hand-kept file, not Shopify
  { invoice: "SHOPIFY-2026-10-24-Refund only", order_date: "2026-10-24", product_name: "Refund only", quantity: 0, price: null },
];

test("only Shopify rows with units are read from the website upload table", () => {
  const lines = shopifyLinesFrom(googleRows);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { order_date: "2026-10-23", title: "Postpartum Kit", quantity: 2, sales: 5398 });
});

test("cut-over is the first Shopify day; WooCommerce keeps every earlier day, none after", () => {
  const cut = shopifyCutover(shopifyLinesFrom(googleRows));
  assert.equal(cut, "2026-10-23");
  const woo = [{ order_date: "2026-10-21" }, { order_date: "2026-10-22" }, { order_date: "2026-10-23" }, { order_date: "2026-10-25" }];
  const { kept, droppedAfterCutover } = wooBeforeCutover(woo, cut);
  assert.deepEqual(kept.map((o) => o.order_date), ["2026-10-21", "2026-10-22"]);
  assert.equal(droppedAfterCutover, 2);
});

test("with no Shopify data yet, WooCommerce history is unchanged", () => {
  const woo = [{ order_date: "2026-10-21" }];
  assert.equal(shopifyCutover([]), null);
  assert.deepEqual(wooBeforeCutover(woo, null), { kept: woo, droppedAfterCutover: 0 });
});

test("a Shopify title maps to the WooCommerce SKU of the same product (spelling only)", () => {
  const find = skuIndexFromWoo([
    { sku: "B-PPK", name: "Postpartum Kit" },
    { sku: "B-PUMP-1", name: "Breast Pump" },
    { sku: "B-PUMP-2", name: "Breast Pump" }, // two SKUs share the name: ambiguous
  ]);
  assert.equal(find("POSTPARTUM  kit"), "B-PPK");
  assert.equal(find("Breast Pump"), null);
  assert.equal(find("Postpartum Kit 2"), null); // a different product is never merged
});
