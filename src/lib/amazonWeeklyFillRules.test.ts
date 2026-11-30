import test from "node:test";
import assert from "node:assert/strict";
import { fillMissingMisDays, verifiedDailyAmOrder, type AmOrderRow } from "./amazonWeeklyFillRules.ts";

const mis = (id: string, day: string, qty = 1, price = 100): AmOrderRow => ({
  amazon_order_id: id, order_item_id: `uuid-${id}`, purchase_date: day, purchase_datetime: `${day}T06:00:00.000Z`,
  order_status: "Shipped", sku: "SKU1", product_name: "P", quantity: qty, item_price: price,
});
// A barm_daily_am_orders row as combinedAdSpendUpload.ts stores it.
const daily = (id: string, utc: string, istDay: string, extra: Record<string, unknown> = {}) => ({
  order_id: id, report_date: istDay, purchase_datetime: utc, order_status: "Shipped", sku: "SKU1",
  product_name: "P", quantity: 1, item_price: 100, raw: { "order-item-id": `OI-${id}`, "purchase-date": utc }, ...extra,
});

test("a day missing from MIS is filled from the verified daily upload", () => {
  const r = fillMissingMisDays(
    [mis("111-0000001-0000001", "2026-10-05"), mis("111-0000001-0000003", "2026-10-07")],
    [daily("111-0000001-0000002", "2026-10-06T04:00:00+00:00", "2026-10-06")],
    "2026-10-05", "2026-10-07"
  );
  assert.deepEqual(r.filledDays, ["2026-10-06"]);
  assert.equal(r.rows.length, 3);
  assert.equal(r.rows.find((x) => x.source === "daily_upload")!.purchase_date, "2026-10-06");
});

test("a partly missing day is completed per order; an order MIS has is never added again", () => {
  const r = fillMissingMisDays(
    [mis("111-0000001-0000001", "2026-10-05")],
    [
      daily("111-0000001-0000001", "2026-10-05T04:00:00+00:00", "2026-10-05"), // same order as MIS
      daily("111-0000001-0000009", "2026-10-05T05:00:00+00:00", "2026-10-05"), // MIS lacks it
    ],
    "2026-10-05", "2026-10-05"
  );
  assert.equal(r.rows.length, 2);
  assert.equal(r.duplicatesDropped, 1);
  assert.deepEqual(r.filledByDay, [{ date: "2026-10-05", orders: 1, misOrders: 1 }]);
});

test("reconciliation: once MIS receives the order, the upload copy stops counting (no duplicate)", () => {
  const up = [daily("111-0000001-0000002", "2026-10-06T04:00:00+00:00", "2026-10-06")];
  const before = fillMissingMisDays([], up, "2026-10-06", "2026-10-06");
  assert.equal(before.rows.length, 1);
  assert.equal(before.rows[0].source, "daily_upload");
  const after = fillMissingMisDays([mis("111-0000001-0000002", "2026-10-06")], up, "2026-10-06", "2026-10-06");
  assert.equal(after.rows.length, 1);
  assert.equal(after.rows[0].source, "mis");
  assert.equal(after.duplicatesDropped, 1);
});

test("an order MIS holds on another day is still not added again", () => {
  const r = fillMissingMisDays(
    [mis("111-0000001-0000001", "2026-10-05")],
    [daily("111-0000001-0000001", "2026-10-05T20:00:00+00:00", "2026-10-06")],
    "2026-10-05", "2026-10-06"
  );
  assert.deepEqual(r.filledDays, []);
  assert.equal(r.duplicatesDropped, 1);
  assert.deepEqual(r.emptyDays, ["2026-10-06"]);
});

test("repeated daily lines count once", () => {
  const row = daily("111-0000001-0000002", "2026-10-06T04:00:00+00:00", "2026-10-06");
  const r = fillMissingMisDays([], [row, { ...row }], "2026-10-06", "2026-10-06");
  assert.equal(r.rows.length, 1);
  assert.equal(r.duplicatesDropped, 1);
});

test("unverified daily rows are never used", () => {
  const rows = [
    daily("S02-0000001-0000002", "2026-10-06T04:00:00+00:00", "2026-10-06"), // non-standard id
    daily("111-0000001-0000003", "2026-10-06 09:30:00", "2026-10-06"), // no offset
    daily("111-0000001-0000004", "2026-10-06T20:00:00+00:00", "2026-10-06"), // IST day is 7 Oct, stored 6 Oct
  ];
  const r = fillMissingMisDays([], rows, "2026-10-06", "2026-10-07");
  assert.equal(r.unverified, 3);
  assert.equal(r.rows.length, 0);
  assert.deepEqual(r.emptyDays, ["2026-10-06", "2026-10-07"]);
});

test("an order placed 00:00-05:29 IST belongs to its IST day", () => {
  const v = verifiedDailyAmOrder(daily("111-0000001-0000002", "2026-10-05T20:00:00+00:00", "2026-10-06"));
  assert.equal(v?.purchase_date, "2026-10-06");
  assert.equal(v?.purchase_datetime, "2026-10-05T20:00:00.000Z");
});

test("rows outside the range are ignored", () => {
  const r = fillMissingMisDays([], [daily("111-0000001-0000002", "2026-10-10T04:00:00+00:00", "2026-10-10")], "2026-10-05", "2026-10-06");
  assert.equal(r.rows.length, 0);
});
