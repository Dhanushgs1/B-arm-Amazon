import test from "node:test";
import assert from "node:assert/strict";
import { expectedErpThrough, erpFeedLagWarning } from "./erpFeedRules.ts";

test("expected ERP date follows the Friday/Saturday load of data through Thursday", () => {
  // 26 Nov 2026 is a Thursday; the 27 Nov (Fri) load brought data through it.
  assert.equal(expectedErpThrough("2026-11-30"), "2026-11-26"); // Mon
  assert.equal(expectedErpThrough("2026-12-03"), "2026-11-26"); // Thu — this week's load not due yet
  assert.equal(expectedErpThrough("2026-12-04"), "2026-11-26"); // Fri — load day, not necessarily in yet
  assert.equal(expectedErpThrough("2026-12-05"), "2026-11-26"); // Sat — some loads land on Saturday
  assert.equal(expectedErpThrough("2026-12-06"), "2026-12-03"); // Sun — the Thu 3 Dec load must be in
});

test("lag warning only when the feed is behind", () => {
  assert.equal(erpFeedLagWarning("amazon_orders", "2026-11-26", "2026-11-30"), null);
  assert.match(erpFeedLagWarning("fk_orders", "2026-11-18", "2026-11-23") ?? "", /should reach Thursday 19.11.2026.*only reaches 18.11.2026/);
  assert.match(erpFeedLagWarning("x", null, "2026-11-30") ?? "", /has no data/);
});
