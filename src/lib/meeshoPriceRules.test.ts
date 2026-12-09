import test from "node:test";
import assert from "node:assert/strict";
import { buildMeeshoPriceIndex } from "./meeshoPriceRules.ts";

const line = (order_date: string, quantity: number, supplier_listed_price: number, cancelled = false) =>
  ({ sku: "B-CT-R", order_date, quantity, supplier_listed_price, cancelled });

test("window price = quantity-weighted Supplier Listed Price of non-cancelled lines in the window", () => {
  const idx = buildMeeshoPriceIndex([line("2026-12-01", 2, 134), line("2026-12-03", 1, 140), line("2026-12-04", 5, 999, true)]);
  assert.deepEqual(idx("B-CT-R", "2026-12-01", "2026-12-07"), { price: 136, source: "orders in window" });
});

test("no sale in the window → latest earlier order's price; never a later order", () => {
  const idx = buildMeeshoPriceIndex([line("2026-11-20", 1, 130), line("2026-11-25", 1, 132, true), line("2026-12-10", 1, 150)]);
  assert.deepEqual(idx("B-CT-R", "2026-12-01", "2026-12-07"), { price: 132, source: "latest earlier order" });
});

test("no priced order on or before the window end → no price (ACOS N/A)", () => {
  const idx = buildMeeshoPriceIndex([line("2026-12-10", 1, 150), line("2026-11-01", 1, 0)]);
  assert.deepEqual(idx("B-CT-R", "2026-12-01", "2026-12-07"), { price: 0, source: "none" });
  assert.deepEqual(idx("UNKNOWN", "2026-12-01", "2026-12-07"), { price: 0, source: "none" });
});
