import test from "node:test";
import assert from "node:assert/strict";
import { istDay, reconcileLines, unitsBySkuWeek, incompleteDays, norm, lit } from "./rules.mjs";

test("IST day: UTC instants shift, wall-clock and DD-Mon-YY read as-is", () => {
  assert.equal(istDay("2026-11-26T18:29:19+00:00"), "2026-11-26");
  assert.equal(istDay("2026-11-26T18:31:00+00:00"), "2026-11-27");
  assert.equal(istDay("2026-11-19 15:23:52"), "2026-11-19");
  assert.equal(istDay("26-Nov-26"), "2026-11-26");
  assert.equal(istDay(""), null);
});

test("stale status, missing line, qty mismatch and DB-only lines are told apart", () => {
  const L = (sku, day, status, qty) => ({ sku, day, status, qty });
  const raw = new Map([
    ["a", L("S1", "2026-11-14", "Cancelled", 0)],   // DB still Pending -> stale
    ["b", L("S1", "2026-11-14", "Shipped", 1)],     // not in DB -> missing
    ["c", L("S2", "2026-11-15", "Shipped", 2)],     // DB has 1 -> qty mismatch
    ["d", L("S2", "2026-11-15", "Shipped", 1)],     // matched
    ["e", L("S3", "2026-11-15", "Cancelled", 0)],   // cancelled + missing -> ignored
    ["z", L("S9", "2026-10-01", "Shipped", 1)],     // outside window -> ignored
  ]);
  const db = new Map([
    ["a", L("S1", "2026-11-14", "Pending", 1)],
    ["c", L("S2", "2026-11-15", "Shipped", 1)],
    ["d", L("S2", "2026-11-15", "Shipped", 1)],
    ["y", L("S4", "2026-11-16", "Shipped", 1)],     // not in raw -> DB-only
  ]);
  const r = reconcileLines("amazon", raw, db, "2026-11-13", "2026-11-26");
  assert.deepEqual(r.staleStatus.map((x) => x.key), ["a"]);
  assert.deepEqual(r.missingInDb.map((x) => x.key), ["b"]);
  assert.deepEqual(r.qtyMismatch.map((x) => x.key), ["c"]);
  assert.deepEqual(r.matched, ["d"]);
  assert.deepEqual(r.dbOnly.map((x) => x.key), ["y"]);
});

test("units per SKU per week exclude cancelled lines", () => {
  const weeks = [{ id: "L", start: "2026-11-13", end: "2026-11-19" }, { id: "T", start: "2026-11-20", end: "2026-11-26" }];
  const lines = new Map([
    ["1", { sku: "A", day: "2026-11-14", status: "Shipped", qty: 2 }],
    ["2", { sku: "A", day: "2026-11-21", status: "CANCELLED", qty: 1 }],
    ["3", { sku: "A", day: "2026-11-21", status: "DELIVERED", qty: 1 }],
  ]);
  assert.deepEqual(unitsBySkuWeek("flipkart", lines, weeks).get("A"), { L: 2, T: 1 });
});

test("incomplete days: DB holds fewer lines than the raw file", () => {
  const raw = new Map([["1", { day: "2026-11-26" }], ["2", { day: "2026-11-26" }], ["3", { day: "2026-11-25" }]]);
  const db = new Map([["1", { day: "2026-11-26" }], ["3", { day: "2026-11-25" }]]);
  assert.deepEqual(incompleteDays(raw, db, "2026-11-20", "2026-11-26"), [{ day: "2026-11-26", raw: 2, db: 1 }]);
});

test("SKU normalising and SQL literals", () => {
  assert.equal(norm('"SKU:B-SENBR"'), "B-SENBR");
  assert.equal(lit("O'Neil"), "'O''Neil'");
  assert.equal(lit(""), "null");
});
