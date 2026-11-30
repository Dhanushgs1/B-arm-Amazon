import test from "node:test";
import assert from "node:assert/strict";
import {
  reportWindows, summarizePeriod, change, reportSubject, reportFilename, findDuplicateSend, normalizeRecipients, TEST_RECIPIENTS,
} from "./channelSalesReportRules.ts";

test("weekly windows: 7 days ending the end date vs the 7 before (default IST yesterday)", () => {
  const w = reportWindows("weekly", { endDate: "2026-11-29", today: "2026-11-30" });
  assert.deepEqual(w.current, { start: "2026-11-23", end: "2026-11-29", label: "23.11.2026-29.11.2026" });
  assert.deepEqual(w.previous, { start: "2026-11-16", end: "2026-11-22", label: "16.11.2026-22.11.2026" });
  assert.equal(w.partialCurrent, false);
  assert.equal(reportWindows("weekly", { today: "2026-11-30" }).current.end, "2026-11-29");
  assert.equal(reportWindows("weekly", { endDate: "2026-11-30", today: "2026-11-30" }).partialCurrent, true);
});

test("monthly windows: a calendar month vs the month before; default = last complete month", () => {
  const w = reportWindows("monthly", { month: "2026-11", today: "2026-12-03" });
  assert.deepEqual(w.current, { label: "Nov 2026", start: "2026-11-01", end: "2026-11-30" });
  assert.deepEqual(w.previous, { label: "Oct 2026", start: "2026-10-01", end: "2026-10-31" });
  assert.equal(w.partialCurrent, false);
  assert.equal(reportWindows("monthly", { today: "2026-11-30" }).current.label, "Oct 2026");
  assert.equal(reportWindows("monthly", { month: "2026-11", today: "2026-11-30" }).partialCurrent, true);
  assert.equal(reportWindows("monthly", { month: "2027-01", today: "2027-02-05" }).previous.label, "Dec 2026");
  assert.equal(reportWindows("monthly", { month: "2028-02", today: "2028-03-05" }).current.end, "2028-02-29");
  assert.equal(reportWindows("monthly", { today: "2027-01-10" }).current.label, "Dec 2026");
});

test("summary: distinct orders across SKUs, gross vs net, AOV on the same rows", () => {
  const rows = [
    { sku: "A", name: "A", periods: { cur: { orders: 3, allReturns: 1, returns: 1, totalOrders: 2, price: 100, totalSales: 200 } } },
    { sku: "B", name: "B", periods: { cur: { orders: 2, allReturns: 0, returns: 0, totalOrders: 2, price: 50, totalSales: 100, grossSales: 120 } } },
  ];
  const ids = new Map([["A|cur", new Set(["o1", "o2"])], ["B|cur", new Set(["o2", "o3"])]]);
  const s = summarizePeriod(rows, ids, "cur");
  assert.deepEqual(s, { units: 5, orders: 3, allReturns: 1, customerReturns: 1, netUnits: 4, grossSales: 420, netSales: 300, aov: 140 });
});

test("AOV is n/a (null) when part of the sales has no order numbers (Shopify days)", () => {
  const rows = [
    { sku: "W", name: "Woo", periods: { cur: { orders: 1, allReturns: 0, returns: 0, totalOrders: 1, price: 2699, totalSales: 2699 } } },
    { sku: "S", name: "Shopify title", periods: { cur: { orders: 2, allReturns: 0, returns: 0, totalOrders: 2, price: 2699, totalSales: 5398 } } },
  ];
  const s = summarizePeriod(rows, new Map([["W|cur", new Set(["o1"])]]), "cur");
  assert.equal(s.orders, 1);
  assert.equal(s.aov, null);
});

test("change is null with nothing to compare against", () => {
  assert.equal(change(0, 10), null);
  assert.equal(change(100, 125), 0.25);
  assert.equal(change(-100, -50), 0.5);
});

test("subject and file name name the channel, period and dates; test mails are marked", () => {
  const w = reportWindows("weekly", { endDate: "2026-11-29", today: "2026-11-30" });
  assert.equal(reportSubject("flipkart", w, "B-ARM", true), "[TEST] B-ARM Flipkart Weekly Sales Report — 23.11.2026 to 29.11.2026");
  const m = reportWindows("monthly", { month: "2026-10", today: "2026-11-30" });
  assert.equal(reportSubject("website", m, "B-ARM", false), "B-ARM Website Monthly Sales Report — Oct 2026");
  assert.equal(reportFilename("meesho", m), "Meesho_Monthly_Sales_Report_2026-10-01_to_2026-10-31.xlsx");
});

test("duplicate send: same subject + same recipients within 24h, sent or queued", () => {
  const subject = "[TEST] B-ARM Amazon Weekly Sales Report — 23.11.2026 to 29.11.2026";
  const now = new Date("2026-11-30T10:00:00Z");
  const log = [{ subject, to_addr: "akshaya.v@b-arm.com, kaviyapriyabarm@gmail.com", cc_addr: "", status: "sent", created_at: "2026-11-30 06:00:00+00" }];
  assert.ok(findDuplicateSend(log, { subject, to: TEST_RECIPIENTS }, now));
  assert.equal(findDuplicateSend(log, { subject, to: TEST_RECIPIENTS }, new Date("2026-12-01T07:00:00Z")), null); // >24h
  assert.equal(findDuplicateSend(log, { subject: subject.replace("Amazon", "Meesho"), to: TEST_RECIPIENTS }, now), null);
  assert.equal(findDuplicateSend(log, { subject, to: ["someone@b-arm.com"] }, now), null);
  assert.equal(findDuplicateSend([{ ...log[0], status: "failed" }], { subject, to: TEST_RECIPIENTS }, now), null);
  assert.ok(findDuplicateSend([{ ...log[0], status: "queued" }], { subject, to: TEST_RECIPIENTS }, now));
});

test("recipients compare as a set", () => {
  assert.equal(normalizeRecipients(" B@x.com; a@x.com,a@x.com "), "a@x.com,b@x.com");
  assert.equal(normalizeRecipients(["a@x.com", "b@x.com"]), "a@x.com,b@x.com");
});

import { monthlyMailDecision } from "./channelSalesReportRules.ts";

test("monthly mail: not before the 3rd; waits for every marketplace to reach the month end; goes after the 10th regardless", () => {
  const full = { amazon: "2026-11-30", flipkart: "2026-11-30", meesho: "2026-11-30", website: "2026-11-30" };
  assert.deepEqual(monthlyMailDecision("2026-12-01", full), { month: "2026-11", action: "not-due", incomplete: [] });
  assert.deepEqual(monthlyMailDecision("2026-12-02", full), { month: "2026-11", action: "not-due", incomplete: [] });
  assert.deepEqual(monthlyMailDecision("2026-12-03", full), { month: "2026-11", action: "send", incomplete: [] });
  const lag = { ...full, flipkart: "2026-11-27", website: null };
  assert.deepEqual(monthlyMailDecision("2026-12-03", lag), { month: "2026-11", action: "wait", incomplete: ["flipkart", "website"] });
  assert.deepEqual(monthlyMailDecision("2026-12-10", lag), { month: "2026-11", action: "send", incomplete: ["flipkart", "website"] });
  assert.equal(monthlyMailDecision("2027-01-05", { amazon: "2026-12-31", flipkart: "2026-12-31", meesho: "2026-12-31", website: "2026-12-31" }).month, "2026-12");
});

test("Flipkart invoice totals: invoiced sales and units without invoice are summed separately", () => {
  const rows = [
    { sku: "A", name: "A", periods: { cur: { orders: 3, allReturns: 0, returns: 0, totalOrders: 3, price: 400, totalSales: 1200, grossSales: 1200, invoicedSales: 560, invoicedUnits: 2, uninvoicedUnits: 1, uninvoicedValue: 400 } } },
  ];
  const s = summarizePeriod(rows, new Map([["A|cur", new Set(["o1", "o2"])]]), "cur");
  assert.deepEqual(s.invoice, { sales: 560, units: 2, missingUnits: 1, missingValue: 400 });
  assert.equal(s.grossSales, 1200);
  const amazon = summarizePeriod([{ sku: "B", name: "B", periods: { cur: { orders: 1, allReturns: 0, returns: 0, totalOrders: 1, price: 10, totalSales: 10 } } }], new Map(), "cur");
  assert.equal(amazon.invoice, undefined);
});
