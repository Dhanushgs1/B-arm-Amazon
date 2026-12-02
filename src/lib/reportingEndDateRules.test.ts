import test from "node:test";
import assert from "node:assert/strict";
import { commonEndDate } from "./reportingEndDateRules.ts";

test("end date is the oldest newest-day of Amazon/Flipkart/Meesho, never past the selected date", () => {
  assert.deepEqual(commonEndDate("2026-12-01", { amazon: "2026-11-27", flipkart: "2026-11-26", meesho: "2026-11-29" }), { endDate: "2026-11-26", clamped: true });
  assert.deepEqual(commonEndDate("2026-11-20", { amazon: "2026-11-27", flipkart: "2026-11-26", meesho: "2026-11-29" }), { endDate: "2026-11-20", clamped: false });
});
test("simulated Friday upload: the date advances by itself", () => {
  const before = commonEndDate("2026-12-10", { amazon: "2026-11-26", flipkart: "2026-11-26", meesho: "2026-11-26" });
  const after = commonEndDate("2026-12-10", { amazon: "2026-12-03", flipkart: "2026-12-03", meesho: "2026-12-03" });
  assert.equal(before.endDate, "2026-11-26");
  assert.equal(after.endDate, "2026-12-03");
});

import { endDateFromMarker } from "./reportingEndDateRules.ts";
test("marker rule: end = min(selected, last completed week); advances only when the marker does", () => {
  assert.deepEqual(endDateFromMarker("2026-12-01", "2026-11-26"), { endDate: "2026-11-26", clamped: true });
  assert.deepEqual(endDateFromMarker("2026-11-20", "2026-11-26"), { endDate: "2026-11-20", clamped: false });
  // newer rows / daily data change nothing: only a new completed date moves the end
  assert.equal(endDateFromMarker("2026-12-10", "2026-11-26").endDate, "2026-11-26");
  assert.equal(endDateFromMarker("2026-12-10", "2026-12-03").endDate, "2026-12-03");
});
