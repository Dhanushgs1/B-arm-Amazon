import test from "node:test";
import assert from "node:assert/strict";
import { shopifyLinesFromOrders, skuIndexFromWoo } from "./barmWebsiteSourceRules.ts";

// Shaped like shopifyOrderRules.ts' ShopifyOrder (from barm_shopify_orders_summary).
const order = (over: Record<string, unknown> = {}) => ({
  order_gid: "gid://shopify/Order/1", order_date: "2026-10-12", is_cancelled: false, total: 5468,
  items: [{ title: "Postpartum Kit", variant_title: null, sku: "B-PPK", quantity: 2, refunded_quantity: 0, price: 2699, line_total: 5398 }],
  ...over,
});

test("a live Shopify order becomes product lines whose sales add up to the order total (incl. shipping)", () => {
  const [l] = shopifyLinesFromOrders([order()]);
  assert.deepEqual(l, { order_id: "shopify:gid://shopify/Order/1", order_date: "2026-10-12", key: "Postpartum Kit", title: "Postpartum Kit", quantity: 2, sales: 5468 });
});

test("a two-product order's total is shared by line value; products keyed by name (· variant)", () => {
  const lines = shopifyLinesFromOrders([order({
    total: 1100,
    items: [
      { title: "Belt", variant_title: "Grey", sku: "B-DUMMY", quantity: 1, refunded_quantity: 0, price: 300, line_total: 300 },
      { title: "Cup", variant_title: null, sku: "B-DUMMY", quantity: 1, refunded_quantity: 0, price: 700, line_total: 700 },
    ],
  })]);
  assert.deepEqual(lines.map((l) => [l.key, l.sales]), [["Belt · Grey", 330], ["Cup", 770]]);
  assert.equal(lines.reduce((t, l) => t + l.sales, 0), 1100);
});

test("cancelled orders are left out; refunded units are taken off the units", () => {
  assert.equal(shopifyLinesFromOrders([order({ is_cancelled: true })]).length, 0);
  const [l] = shopifyLinesFromOrders([order({ items: [{ title: "Kit", variant_title: null, sku: null, quantity: 2, refunded_quantity: 1, price: 100, line_total: 200 }] })]);
  assert.equal(l.quantity, 1);
});

test("a Shopify product name maps to the WooCommerce SKU of the same product (spelling only)", () => {
  const find = skuIndexFromWoo([
    { sku: "B-PPK", name: "Postpartum Kit" },
    { sku: "B-PUMP-1", name: "Breast Pump" },
    { sku: "B-PUMP-2", name: "Breast Pump" },
  ]);
  assert.equal(find("POSTPARTUM  kit"), "B-PPK");
  assert.equal(find("Breast Pump"), null);
  assert.equal(find("Postpartum Kit 2"), null);
});
