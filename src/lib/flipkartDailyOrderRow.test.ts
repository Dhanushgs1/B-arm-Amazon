import test from "node:test";
import assert from "node:assert/strict";
import { dailyFkOrderRow } from "./flipkartDailyOrderRow.ts";
import { dedupeFkOrderLines } from "./flipkartOrderRules.ts";

test("daily Flipkart upload rows come out in fk_orders shape (tags stripped, report_date as order_date)", () => {
  const r = dailyFkOrderRow({ order_item_id: "OI:123", order_id: "OD:9", report_date: "2026-12-02", order_status: "SHIPPED", sku: "SKU:ABC", quantity: "2", product_name: "X", created_at: "2026-12-03T04:16:03Z" });
  assert.deepEqual([r.order_item_id, r.order_id, r.order_date, r.order_item_status, r.sku, r.quantity], ["123", "9", "2026-12-02", "SHIPPED", "ABC", 2]);
});

test("a line loaded twice keeps its latest load (created_at stamp)", () => {
  const rows = [
    dailyFkOrderRow({ order_item_id: "1", order_id: "A", report_date: "2026-12-02", order_status: "APPROVED", sku: "S", quantity: 1, created_at: "2026-12-02T05:00:00Z" }),
    dailyFkOrderRow({ order_item_id: "1", order_id: "A", report_date: "2026-12-02", order_status: "SHIPPED", sku: "S", quantity: 1, created_at: "2026-12-03T04:00:00Z" }),
  ];
  const { rows: kept } = dedupeFkOrderLines(rows);
  assert.deepEqual(kept.map((r) => r.order_item_status), ["SHIPPED"]);
});
