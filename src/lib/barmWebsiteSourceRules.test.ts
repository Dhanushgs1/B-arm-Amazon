import test from "node:test";
import assert from "node:assert/strict";
import { shopifyLiveLines, skuIndexFromWoo } from "./barmWebsiteSourceRules.ts";

// Shaped like barm_shopify_order_lines_live rows.
const row = (over: Record<string, unknown> = {}) => ({
  order_gid: "gid://shopify/Order/1", order_created_at: "2026-10-12 06:00:00+00", is_test: false, cancelled_at: null,
  financial_status: "paid", sku: "B-PPK", title: "Postpartum Kit", quantity: 2, refunded_quantity: 0, line_total: 5398, ...over,
});

test("a live Shopify line counts its units and line total, on its IST order day", () => {
  assert.deepEqual(shopifyLiveLines([row()]), [{ order_id: "shopify:gid://shopify/Order/1", order_date: "2026-10-12", sku: "B-PPK", title: "Postpartum Kit", quantity: 2, sales: 5398 }]);
  // 20:00 UTC on 11 Oct = 01:30 IST on 12 Oct
  assert.equal(shopifyLiveLines([row({ order_created_at: "2026-10-11T20:00:00Z" })])[0].order_date, "2026-10-12");
});

test("cancelled, voided and test orders do not count", () => {
  assert.equal(shopifyLiveLines([row({ cancelled_at: "2026-10-13 10:00:00+00" })]).length, 0);
  assert.equal(shopifyLiveLines([row({ financial_status: "voided" })]).length, 0);
  assert.equal(shopifyLiveLines([row({ is_test: true })]).length, 0);
});

test("refunded units are taken off, with their share of the line total", () => {
  const [l] = shopifyLiveLines([row({ quantity: 2, refunded_quantity: 1, line_total: 5398 })]);
  assert.equal(l.quantity, 1);
  assert.equal(l.sales, 2699);
  assert.equal(shopifyLiveLines([row({ quantity: 1, refunded_quantity: 1 })]).length, 0);
});

test("invisible marks are stripped from Shopify SKUs (seen in production: '\\u200EB-VD-PLAS-TPE')", () => {
  assert.equal(shopifyLiveLines([row({ sku: "‎B-VD-PLAS-TPE" })])[0].sku, "B-VD-PLAS-TPE");
  assert.equal(shopifyLiveLines([row({ sku: null })])[0].sku, "");
});

test("a Shopify title maps to the WooCommerce SKU of the same product (spelling only)", () => {
  const find = skuIndexFromWoo([
    { sku: "B-PPK", name: "Postpartum Kit" },
    { sku: "B-PUMP-1", name: "Breast Pump" },
    { sku: "B-PUMP-2", name: "Breast Pump" },
  ]);
  assert.equal(find("POSTPARTUM  kit"), "B-PPK");
  assert.equal(find("Breast Pump"), null);
  assert.equal(find("Postpartum Kit 2"), null);
});
