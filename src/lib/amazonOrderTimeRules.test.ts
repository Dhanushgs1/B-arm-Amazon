import test from "node:test";
import assert from "node:assert/strict";
import { misPurchaseDateToUtcIso, istDateOf, istToday, addDaysIso } from "./amazonOrderTimeRules.ts";

test("an MIS purchase-date without an offset is IST wall-clock (unchanged behaviour)", () => {
  assert.equal(misPurchaseDateToUtcIso("2026-10-05 23:10:00"), "2026-10-05T17:40:00.000Z");
  assert.equal(misPurchaseDateToUtcIso("2026-10-06 02:00:00"), "2026-10-05T20:30:00.000Z");
  assert.equal(istDateOf(misPurchaseDateToUtcIso("2026-10-06 02:00:00")), "2026-10-06");
});

test("a purchase-date WITH an offset is taken as that exact instant — not shifted a second time", () => {
  // 20:30 UTC on 5 Oct = 02:00 IST on 6 Oct. The old reader treated "2026-10-05T20:30:00+00:00" as
  // 20:30 IST → 15:00 UTC → IST day 5 Oct: a day early.
  assert.equal(misPurchaseDateToUtcIso("2026-10-05T20:30:00+00:00"), "2026-10-05T20:30:00.000Z");
  assert.equal(istDateOf(misPurchaseDateToUtcIso("2026-10-05T20:30:00+00:00")), "2026-10-06");
  assert.equal(misPurchaseDateToUtcIso("2026-10-05T20:30:00Z"), "2026-10-05T20:30:00.000Z");
  assert.equal(misPurchaseDateToUtcIso("2026-10-06T02:00:00+05:30"), "2026-10-05T20:30:00.000Z");
  assert.equal(misPurchaseDateToUtcIso("2026-10-06T02:00:00+0530"), "2026-10-05T20:30:00.000Z");
});

test("IST day boundaries: 18:29:59 UTC is still the same IST day, 18:30 UTC is the next", () => {
  assert.equal(istDateOf("2026-10-31T18:29:59.000Z"), "2026-10-31");
  assert.equal(istDateOf("2026-10-31T18:30:00.000Z"), "2026-11-01");
});

test("a value without a zone is read as UTC, never as the machine's local time", () => {
  assert.equal(istDateOf("2026-10-31T18:30:00"), "2026-11-01");
  assert.equal(istDateOf("2026-10-31 18:00:00"), "2026-10-31");
  assert.equal(istDateOf("2026-10-31"), "2026-10-31");
  assert.equal(istDateOf(""), null);
  assert.equal(istDateOf("garbage"), null);
});

test("bare dates and garbage", () => {
  assert.equal(misPurchaseDateToUtcIso("2026-10-05"), "2026-10-04T18:30:00.000Z");
  assert.equal(misPurchaseDateToUtcIso(""), null);
  assert.equal(misPurchaseDateToUtcIso("05/10/2026"), null);
});

test("IST today and day arithmetic", () => {
  assert.equal(istToday(new Date("2026-11-30T19:00:00Z")), "2026-12-01");
  assert.equal(istToday(new Date("2026-11-30T18:00:00Z")), "2026-11-30");
  assert.equal(addDaysIso("2026-11-01", -1), "2026-10-31");
});
