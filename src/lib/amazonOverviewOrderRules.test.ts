import test from "node:test";
import assert from "node:assert/strict";
import { combineAmazonOrders, type AmOrderLine } from "./amazonOverviewOrderRules.ts";

const L = (order_id: string, price: number, qty = 1, status = "Shipped"): AmOrderLine => ({ order_id, status, qty, price });

test("no fill rows: same totals as the primary table alone (cancelled and S02- excluded)", () => {
  const t = combineAmazonOrders([L("402-1", 100, 2), L("402-2", 50, 1, "Cancelled"), L("S02-9", 0, 400), L("403-3", 25)], []);
  assert.deepEqual([t.sales, t.units, t.items, t.fillItems], [125, 3, 2, 0]);
});

test("fill rows after the primary's last day are added", () => {
  const t = combineAmazonOrders([L("402-1", 100)], [L("404-1", 10, 2), L("404-2", 20)]);
  assert.deepEqual([t.sales, t.units, t.items, t.fillSales, t.fillUnits, t.fillItems], [130, 4, 3, 30, 3, 2]);
});

test("an order in both tables (the UTC/IST seam) is counted once, from the primary", () => {
  const t = combineAmazonOrders([L("402-1", 100), L("402-7", 40)], [L("402-7", 40), L("405-1", 5)]);
  assert.deepEqual([t.sales, t.items, t.seamSkipped, t.fillItems], [145, 3, 1, 1]);
});

test("fill rows: cancelled and non-standard ids are excluded; no primary = all from fill", () => {
  const t = combineAmazonOrders([], [L("404-1", 10), L("404-2", 99, 1, "Cancelled"), L("S02-1", 0, 300)]);
  assert.deepEqual([t.sales, t.units, t.items, t.fillItems], [10, 1, 1, 1]);
});
