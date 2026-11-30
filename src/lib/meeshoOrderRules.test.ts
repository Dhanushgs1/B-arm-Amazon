import test from "node:test";
import assert from "node:assert/strict";
import { isMeeshoCancelled, mergeMeeshoSubOrders } from "./meeshoOrderRules.ts";

test("every spelling of a cancellation is a cancellation; other statuses are not", () => {
  for (const s of ["CANCELLED", "Cancelled", "cancelled", "Customer Cancelled", "SELLER_CANCELLED", "Cancel"]) assert.equal(isMeeshoCancelled(s), true, s);
  for (const s of ["DELIVERED", "SHIPPED", "RTO_COMPLETE", "RTO_LOCKED", "READY_TO_SHIP", "", null]) assert.equal(isMeeshoCancelled(s), false, String(s));
});

test("a stale copy loaded later does not un-cancel a cancelled sub-order", () => {
  const { rows, cancelledByOlderCopy } = mergeMeeshoSubOrders([
    { sub_order_no: "123_1", order_status: "CANCELLED", created_at: "2026-10-10T08:00:00+00:00", quantity: 1 },
    // meesho_barm_ord loaded on 12 Oct from an export taken before the cancellation
    { sub_order_no: "123_1", order_status: "READY_TO_SHIP", created_at: "2026-10-12 09:00:00+00", quantity: 1 },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(isMeeshoCancelled(rows[0].order_status), true);
  assert.equal(cancelledByOlderCopy, 1);
});

test("otherwise the latest load wins, compared as real times across both tables' formats", () => {
  const { rows } = mergeMeeshoSubOrders([
    { sub_order_no: "9_1", order_status: "SHIPPED", created_at: "2026-10-10T23:00:00.000+00:00" },
    { sub_order_no: "9_1", order_status: "DELIVERED", created_at: "2026-10-11 01:00:00+00" },
  ]);
  // As raw strings "2026-10-11 01…" < "2026-10-10T23…" is false only by luck of the date; on the same
  // date " " sorts before "T" and the older copy would have won.
  assert.equal(rows[0].order_status, "DELIVERED");
  const sameDay = mergeMeeshoSubOrders([
    { sub_order_no: "9_2", order_status: "SHIPPED", created_at: "2026-10-11T01:00:00.000+00:00" },
    { sub_order_no: "9_2", order_status: "DELIVERED", created_at: "2026-10-11 05:00:00+00" },
  ]);
  assert.equal(sameDay.rows[0].order_status, "DELIVERED");
});

test("different sub-orders are never merged; blank sub-order numbers are dropped", () => {
  const { rows } = mergeMeeshoSubOrders([
    { sub_order_no: "1_1", order_status: "DELIVERED", created_at: "2026-10-01" },
    { sub_order_no: "1_2", order_status: "CANCELLED", created_at: "2026-10-01" },
    { sub_order_no: "", order_status: "DELIVERED", created_at: "2026-10-01" },
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((r) => !isMeeshoCancelled(r.order_status)).length, 1);
});

test("a bare date is still a valid load time", () => {
  const { rows } = mergeMeeshoSubOrders([
    { sub_order_no: "5_1", order_status: "SHIPPED", created_at: "2026-10-01" },
    { sub_order_no: "5_1", order_status: "DELIVERED", created_at: "2026-10-03" },
  ]);
  assert.equal(rows[0].order_status, "DELIVERED");
});
