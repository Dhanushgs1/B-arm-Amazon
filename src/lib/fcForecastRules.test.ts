import test from "node:test";
import assert from "node:assert/strict";
import { yesterdayIst, blocks, minStock, staleChannels, fcFileName } from "./fcForecastRules.ts";

test("yesterdayIst uses the India calendar day", () => {
  assert.equal(yesterdayIst(new Date("2026-11-19T20:00:00Z")), "2026-11-19"); // 01:30 IST on 20 Nov
  assert.equal(yesterdayIst(new Date("2026-11-19T17:00:00Z")), "2026-11-18"); // 22:30 IST on 19 Nov
});

test("blocks are the last 3 complete calendar months up to as_of, like the sheet's PIVOT 3 MONTHS", () => {
  // The client's 18.11 sheet used Aug, Sep, Oct with data to 31 Oct.
  assert.deepEqual(blocks("2026-10-31"), {
    b1: ["2026-10-01", "2026-10-31"], b2: ["2026-09-01", "2026-09-30"], b3: ["2026-08-01", "2026-08-31"],
  });
  // Mid-month: the running month is not complete, so it is left out of the months (it is in the last 30 days).
  assert.deepEqual(blocks("2026-12-07"), {
    b1: ["2026-11-01", "2026-11-30"], b2: ["2026-10-01", "2026-10-31"], b3: ["2026-09-01", "2026-09-30"],
  });
  // Year boundary and February.
  assert.deepEqual(blocks("2027-01-15"), {
    b1: ["2026-12-01", "2026-12-31"], b2: ["2026-11-01", "2026-11-30"], b3: ["2026-10-01", "2026-10-31"],
  });
  assert.deepEqual(blocks("2028-03-10").b1, ["2028-02-01", "2028-02-29"]);
});

test("last30Range is the rolling 30 days ending as_of; monthLabel names the month", async () => {
  const { last30Range, monthLabel } = await import("./fcForecastRules.ts");
  assert.deepEqual(last30Range("2026-12-07"), ["2026-11-08", "2026-12-07"]);
  assert.equal(monthLabel(["2026-11-01", "2026-11-30"]), "Nov 2026");
});

test("minStock = max(round(units x 1.5), 5), rounding half up", () => {
  assert.equal(minStock(0), 5);
  assert.equal(minStock(3), 5);
  assert.equal(minStock(5), 8);
  assert.equal(minStock(9), 14);
  assert.equal(minStock(100), 150);
});

test("staleChannels lists channels whose newest data is before as_of", () => {
  assert.deepEqual(
    staleChannels([
      { channel: "sellerflex", source: "barm_sellerflex_shipments", max_day: "2026-11-17" },
      { channel: "meesho", source: "barm_daily_ms_barm_orders", max_day: "2026-11-19" },
    ], "2026-11-19"),
    ["sellerflex"]
  );
});

test("staleChannels takes the newest of a channel's two sources, and flags a channel with no data", () => {
  assert.deepEqual(
    staleChannels([
      { channel: "amazon", source: "amazon_orders", max_day: "2026-11-12" },
      { channel: "amazon", source: "barm_daily_am_orders", max_day: "2026-11-19" },
      { channel: "website", source: "barm_shopify_orders_summary", max_day: null },
    ], "2026-11-19"),
    ["website"]
  );
});

test("fcFileName follows the client's naming", () => {
  assert.equal(fcFileName("2026-11-19"), "FC forecast sheet on 19-11-2026.xlsx");
});

test("unmappedKpi shows a dash, not 0, when the unmapped list failed to load", async () => {
  const { unmappedKpi } = await import("./fcForecastRules.ts");
  assert.deepEqual(unmappedKpi(undefined, true), { value: "–", ok: false });
  assert.deepEqual(unmappedKpi([], false), { value: "0", ok: true });
  assert.deepEqual(unmappedKpi([{ sku: "a", channel: "meesho", units_90d: 2, sample_title: null }], false), { value: "1", ok: false });
});

test("sourceCheckNotice warns when the data-up-to check itself failed", async () => {
  const { sourceCheckNotice } = await import("./fcForecastRules.ts");
  assert.match(sourceCheckNotice(true, []) ?? "", /couldn't check/i);
  assert.match(sourceCheckNotice(false, ["sellerflex"]) ?? "", /Seller Flex/);
  assert.equal(sourceCheckNotice(false, []), null);
});
