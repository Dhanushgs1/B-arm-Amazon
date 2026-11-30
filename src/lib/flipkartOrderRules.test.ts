import test from "node:test";
import assert from "node:assert/strict";
import { isFkSkeletonOrderRow } from "./flipkartOrderRules.ts";

test("a row without order_item_id is a skeleton row", () => {
  assert.equal(isFkSkeletonOrderRow({ order_item_id: "" }), true);
  assert.equal(isFkSkeletonOrderRow({ order_item_id: "   " }), true);
  assert.equal(isFkSkeletonOrderRow({ order_item_id: null }), true);
  assert.equal(isFkSkeletonOrderRow({}), true);
});

test("every real order line (any status) is kept", () => {
  for (const status of ["DELIVERED", "RETURNED", "READY_TO_SHIP", "CANCELLED", ""]) {
    assert.equal(isFkSkeletonOrderRow({ order_item_id: "OI:338633328704545100", order_item_status: status } as never), false, status);
  }
});

test("filtering skeletons leaves one row per real order line (the duplicated pair from fk_orders)", () => {
  const rows = [
    { order_item_id: "OI:1", order_id: "OD1", sku: "S", quantity: 1, order_item_status: "DELIVERED" },
    { order_item_id: "", order_id: "OD1", sku: "S", quantity: 1, order_item_status: "" }, // skeleton copy
    { order_item_id: "OI:2", order_id: "OD2", sku: "S", quantity: 2, order_item_status: "READY_TO_SHIP" },
  ];
  const kept = rows.filter((r) => !isFkSkeletonOrderRow(r));
  assert.equal(kept.reduce((s, r) => s + r.quantity, 0), 3);
});

// ── dedupeFkOrderLines: one copy per order line, at its latest valid status ──
import { dedupeFkOrderLines, fkStatusRank, isFkCancelled, averageOrderValue, fkOrderIdOf } from "./flipkartOrderRules.ts";

const units = (rows: { quantity?: unknown }[]) => rows.reduce((s, r) => s + (Number(r.quantity) || 0), 0);

test("the same order line loaded three times with advancing status counts once, at its latest status", () => {
  const rows = [
    { order_item_id: "OI1", order_id: "OD1", quantity: 1, order_item_status: "APPROVED", raw: { created_at: "2026-10-01T10:00:00+00:00" } },
    { order_item_id: "OI1", order_id: "OD1", quantity: 1, order_item_status: "SHIPPED", raw: { created_at: "2026-10-03T10:00:00+00:00" } },
    { order_item_id: "OI1", order_id: "OD1", quantity: 1, order_item_status: "DELIVERED", raw: { created_at: "2026-10-06T10:00:00+00:00" } },
  ];
  const { rows: out, stats } = dedupeFkOrderLines(rows);
  assert.equal(out.length, 1);
  assert.equal(out[0].order_item_status, "DELIVERED");
  assert.equal(stats.olderSnapshots, 2);
  // The old key (order_item_id|status|quantity) kept all three: 3 units for 1 real unit.
  const oldKeys = new Set(rows.map((r) => `${r.order_item_id}|${r.order_item_status}|${r.quantity}`));
  assert.equal(oldKeys.size, 3);
});

test("a line cancelled in a later load is cancelled (and excluded by the caller)", () => {
  const { rows: out } = dedupeFkOrderLines([
    { order_item_id: "OI1", quantity: 2, order_item_status: "APPROVED", raw: { created_at: "2026-10-01 10:00:00" } },
    { order_item_id: "OI1", quantity: 2, order_item_status: "CANCELLED", raw: { created_at: "2026-10-02 10:00:00" } },
  ]);
  assert.equal(out.length, 1);
  assert.equal(isFkCancelled(out[0].order_item_status), true);
  assert.equal(units(out.filter((r) => !isFkCancelled(r.order_item_status))), 0);
});

test("both legs of a partial return in the latest load are kept (2 RETURNED + 1 DELIVERED = 3 units)", () => {
  const { rows: out } = dedupeFkOrderLines([
    { order_item_id: "OI9", quantity: 3, order_item_status: "SHIPPED", raw: { created_at: "2026-10-01T00:00:00Z" } },
    { order_item_id: "OI9", quantity: 2, order_item_status: "RETURNED", raw: { created_at: "2026-10-09T00:00:00Z" } },
    { order_item_id: "OI9", quantity: 1, order_item_status: "DELIVERED", raw: { created_at: "2026-10-09T00:00:00Z" } },
  ]);
  assert.equal(units(out), 3);
  assert.deepEqual(out.map((r) => r.order_item_status).sort(), ["DELIVERED", "RETURNED"]);
});

test("a literal repeat inside one load counts once; skeleton rows are dropped", () => {
  const { rows: out, stats } = dedupeFkOrderLines([
    { order_item_id: "OI1", quantity: 1, order_item_status: "DELIVERED", raw: { created_at: "2026-10-01" } },
    { order_item_id: "OI1", quantity: 1, order_item_status: "DELIVERED", raw: { created_at: "2026-10-01" } },
    { order_item_id: "", quantity: 1, order_item_status: "" },
  ]);
  assert.equal(out.length, 1);
  assert.equal(stats.exactRepeats, 1);
  assert.equal(stats.skeletons, 1);
});

test("without a load stamp the most advanced status wins (one row per line), and the conflict is counted", () => {
  const { rows: out, stats } = dedupeFkOrderLines([
    { order_item_id: "OI1", quantity: 1, order_item_status: "READY_TO_DISPATCH" },
    { order_item_id: "OI1", quantity: 1, order_item_status: "DELIVERED", order_delivery_date: "2026-10-05" },
    { order_item_id: "OI2", quantity: 1, order_item_status: "DELIVERED" },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out.find((r) => r.order_item_id === "OI1")!.order_item_status, "DELIVERED");
  assert.equal(stats.unstampedConflicts, 1);
});

test("a blank status in the latest load does not hide the real status loaded with it", () => {
  const { rows: out } = dedupeFkOrderLines([
    { order_item_id: "OI1", quantity: 1, order_item_status: "", raw: { created_at: "2026-10-02" } },
    { order_item_id: "OI1", quantity: 1, order_item_status: "DELIVERED", raw: { created_at: "2026-10-02" } },
  ]);
  assert.deepEqual(out.map((r) => r.order_item_status), ["DELIVERED"]);
});

test("distinct lines are never merged — a 2-unit order split into two order_item_ids stays 2 units", () => {
  const { rows: out } = dedupeFkOrderLines([
    { order_item_id: "OI1", order_id: "OD1", quantity: 1, order_item_status: "DELIVERED" },
    { order_item_id: "OI2", order_id: "OD1", quantity: 1, order_item_status: "DELIVERED" },
  ]);
  assert.equal(units(out), 2);
  assert.equal(new Set(out.map(fkOrderIdOf)).size, 1);
});

test("status rank orders the Flipkart lifecycle", () => {
  assert.ok(fkStatusRank("APPROVED") < fkStatusRank("READY_TO_DISPATCH"));
  assert.ok(fkStatusRank("READY_TO_DISPATCH") < fkStatusRank("SHIPPED"));
  assert.ok(fkStatusRank("SHIPPED") < fkStatusRank("DELIVERED"));
  assert.ok(fkStatusRank("DELIVERED") < fkStatusRank("RETURN_REQUESTED"));
  assert.ok(fkStatusRank("RETURN_REQUESTED") < fkStatusRank("RETURNED"));
  assert.equal(fkStatusRank(""), -1);
});

test("AOV = sales / distinct orders; 0 with no orders", () => {
  assert.equal(averageOrderValue(1000, 4), 250);
  assert.equal(averageOrderValue(1000, 0), 0);
});

test("Postgres timestamptz text ('+00') is read as a load time", () => {
  const { rows: out } = dedupeFkOrderLines([
    { order_item_id: "OI1", quantity: 1, order_item_status: "DELIVERED", raw: { created_at: "2026-10-12 09:00:00+00" } },
    { order_item_id: "OI1", quantity: 1, order_item_status: "SHIPPED", raw: { created_at: "2026-10-10 09:00:00+00" } },
  ]);
  assert.deepEqual(out.map((r) => r.order_item_status), ["DELIVERED"]);
});

test("without load stamps, a partial return's legs are still both kept (SHIPPED 3 → RETURNED 2 + DELIVERED 1)", () => {
  const { rows: out } = dedupeFkOrderLines([
    { order_item_id: "OI9", quantity: 3, order_item_status: "SHIPPED" },
    { order_item_id: "OI9", quantity: 2, order_item_status: "RETURNED" },
    { order_item_id: "OI9", quantity: 1, order_item_status: "DELIVERED" },
  ]);
  assert.equal(units(out), 3);
  // The old triple key (id|status|qty) would have counted 6 units here: 3 + 2 + 1.
});

test("without load stamps, one line's status history is NOT mistaken for split legs (DELIVERED 1 → RETURNED 1)", () => {
  const { rows: out } = dedupeFkOrderLines([
    { order_item_id: "OI8", quantity: 1, order_item_status: "DELIVERED" },
    { order_item_id: "OI8", quantity: 1, order_item_status: "RETURNED" },
  ]);
  assert.deepEqual(out.map((r) => r.order_item_status), ["RETURNED"]);
  assert.equal(units(out), 1);
});

import { fillMissingFkDays } from "./flipkartOrderRules.ts";

test("Flipkart: lines missing from fk_orders are added from the daily upload (whole or partly missing days); known lines are not", () => {
  const fk = [
    { order_item_id: "100", order_date: "2026-11-26", order_item_status: "DELIVERED", quantity: 1 },
  ];
  const daily = [
    { order_item_id: "OI:100", order_id: "OD:1", report_date: "2026-11-27", order_status: "DELIVERED", sku: "SKU:A", quantity: 1, created_at: "2026-11-28" }, // known line
    { order_item_id: "OI:200", order_id: "OD:2", report_date: "2026-11-26", order_status: "DELIVERED", sku: "A", quantity: 1, created_at: "2026-11-27" },     // covered day, line fk_orders lacks
    { order_item_id: "OI:300", order_id: "OD:3", report_date: "2026-11-27", order_status: "APPROVED", sku: "SKU:A", quantity: 2, created_at: "2026-11-27" },
    { order_item_id: "OI:300", order_id: "OD:3", report_date: "2026-11-27", order_status: "SHIPPED", sku: "SKU:A", quantity: 2, created_at: "2026-11-29" },  // later load wins
    { order_item_id: "OI:400", order_id: "OD:4", report_date: "2026-12-05", order_status: "DELIVERED", sku: "A", quantity: 1, created_at: "2026-12-06" },     // outside range
  ];
  const r = fillMissingFkDays(fk, daily, "2026-11-23", "2026-11-29", (d) => ({ ...d, raw: { created_at: d.created_at } }));
  assert.deepEqual(r.filledDays, ["2026-11-26", "2026-11-27"]);
  assert.equal(r.rows.length, 3);
  const added = r.rows.find((x) => x.order_item_id === "300") as Record<string, unknown>;
  assert.equal(added.order_item_id, "300");
  assert.equal(added.order_item_status, "SHIPPED");
  assert.equal(added.sku, "A");
  assert.equal(added.quantity, 2);
});

test("Flipkart reconciliation: once fk_orders has the line, the upload copy is not added", () => {
  const up = [{ order_item_id: "OI:9", order_id: "OD:9", report_date: "2026-11-28", order_status: "DELIVERED", sku: "A", quantity: 1, created_at: "2026-11-29" }];
  const map = (d: { order_item_id: string; order_date: string }) => ({ ...d, raw: { source: "daily_upload" } });
  assert.equal(fillMissingFkDays<Record<string, unknown>>([], up, "2026-11-28", "2026-11-28", map).rows.length, 1);
  const later = fillMissingFkDays<Record<string, unknown>>([{ order_item_id: "9", order_date: "2026-11-28" }], up, "2026-11-28", "2026-11-28", map);
  assert.equal(later.rows.length, 1);
  assert.equal(later.filledDays.length, 0);
});

import { fkInvoiceIndex, fkInvoiceKey } from "./flipkartOrderRules.ts";

test("invoice index: sale events only, keyed by Order ID + SKU, quotes and 'SKU:' stripped", () => {
  const idx = fkInvoiceIndex([
    { "Order ID": "OD1", SKU: '"SKU:A"', "Event Type": "Sale", "Buyer Invoice Amount": "272.00", "Item Quantity": 1 },
    { "Order ID": "OD1", SKU: "A", "Event Type": "Sale", "Buyer Invoice Amount": "280", "Item Quantity": 1 },
    { "Order ID": "OD1", SKU: "A", "Event Type": "Return", "Buyer Invoice Amount": "272", "Item Quantity": 1 },
  ]);
  assert.deepEqual(idx.get(fkInvoiceKey("OD1", "SKU:A")), { amount: 552, units: 2 });
  assert.equal(idx.get(fkInvoiceKey("OD2", "A")), undefined);
});

test("Flipkart: days with no fk_orders data are listed (missing data, not zero sales)", async () => {
  const { fkDaysWithoutData } = await import("./flipkartOrderRules.ts");
  assert.deepEqual(fkDaysWithoutData(["2026-11-25", "2026-11-26T10:00:00", "2026-11-24"], "2026-11-24", "2026-11-29"), ["2026-11-27", "2026-11-28", "2026-11-29"]);
  assert.deepEqual(fkDaysWithoutData(["2026-11-24", "2026-11-26"], "2026-11-24", "2026-11-26"), ["2026-11-25"]);
  assert.deepEqual(fkDaysWithoutData([], "2026-11-01", "2026-11-01"), ["2026-11-01"]);
});
