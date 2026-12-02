import test from "node:test";
import assert from "node:assert/strict";
import { isDayFirstRow, readReturnDate } from "./meeshoReturnDateRules.ts";

const dayFirst = (r: Record<string, string>) => readReturnDate(r["Return Created Date"], isDayFirstRow(r));

test("row with another cell's month > 12 is read day-first (the phantom December return)", () => {
  // 305315202350045312_1: Expected Delivery 2026-20-08 proves the row is YYYY-DD-MM → 12 Jul, not 7 Dec.
  assert.equal(dayFirst({ "Dispatch Date": "2026-06-07", "Return Created Date": "2026-12-07", "Expected Delivery Date": "2026-20-08" }), "2026-07-12");
  assert.equal(dayFirst({ "Dispatch Date": "2026-29-06", "Return Created Date": "2026-04-07", "Expected Delivery Date": "2026-13-08" }), "2026-07-04");
});
test("day-first cell with month > 12 itself is read correctly", () => {
  assert.equal(dayFirst({ "Return Created Date": "2026-27-06" }), "2026-06-27");
});
test("plain ISO rows are untouched", () => {
  assert.equal(dayFirst({ "Dispatch Date": "2026-11-20", "Return Created Date": "2026-11-22", "Expected Delivery Date": "2026-11-28" }), "2026-11-22");
});
test("impossible month yields null, never a made-up date", () => {
  assert.equal(readReturnDate("2026-27-06", false), null);
  assert.equal(readReturnDate("", false), null);
});
