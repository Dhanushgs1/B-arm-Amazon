import test from "node:test";
import assert from "node:assert/strict";
import {
  reportWindows, summarizePeriod, change, reportSubject, reportFilename, findDuplicateSend, normalizeRecipients, TEST_RECIPIENTS,
} from "./channelSalesReportRules.ts";

test("weekly windows: Friday–Thursday; latest COMPLETED week vs the week before", () => {
  // Fri 4 Dec 2026 (the send day): the week Fri 27 Nov – Thu 3 Dec vs Fri 20 – Thu 26 Nov
  const w = reportWindows("weekly", { today: "2026-12-04" });
  assert.deepEqual(w.current, { start: "2026-11-27", end: "2026-12-03", label: "27.11.2026-03.12.2026" });
  assert.deepEqual(w.previous, { start: "2026-11-20", end: "2026-11-26", label: "20.11.2026-26.11.2026" });
  assert.equal(w.partialCurrent, false);
  // Mon 30 Nov: latest completed week is Fri 20 – Thu 26 Nov
  assert.equal(reportWindows("weekly", { today: "2026-11-30" }).current.start, "2026-11-20");
  // on a Thursday the current week is not complete yet → the previous Thursday
  assert.equal(reportWindows("weekly", { today: "2026-12-03" }).current.end, "2026-11-26");
  // a chosen end date snaps back to its Thursday
  assert.equal(reportWindows("weekly", { endDate: "2026-11-29", today: "2026-11-30" }).current.end, "2026-11-26");
  assert.equal(reportWindows("weekly", { endDate: "2026-11-26", today: "2026-11-30" }).current.start, "2026-11-20");
  // a week that has not finished yet is marked partial
  assert.equal(reportWindows("weekly", { endDate: "2026-12-03", today: "2026-11-30" }).partialCurrent, true);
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
  assert.equal(reportSubject("flipkart", w, "B-ARM", true), "[TEST] B-ARM Flipkart Weekly Sales Report — 20.11.2026 to 26.11.2026");
  const m = reportWindows("monthly", { month: "2026-10", today: "2026-11-30" });
  assert.equal(reportSubject("website", m, "B-ARM", false), "B-ARM Website Monthly Sales Report — Oct 2026");
  assert.equal(reportFilename("meesho", m), "Meesho_Monthly_Sales_Report_2026-10-01_to_2026-10-31.xlsx");
});

test("duplicate send: same subject + same recipients within 24h, sent or queued", () => {
  const subject = "[TEST] B-ARM Amazon Weekly Sales Report — 23.11.2026 to 29.11.2026";
  const now = new Date("2026-11-30T10:00:00Z");
  const log = [{ subject, to_addr: "Dhanush@stratai.io ", cc_addr: "", status: "sent", created_at: "2026-11-30 06:00:00+00" }];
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

test("monthly mail: not before the 3rd; waits while incomplete; from the 10th HOLDS — never sends incomplete data", () => {
  const full = { amazon: true, flipkart: true, meesho: true, website: true };
  assert.deepEqual(monthlyMailDecision("2026-12-01", full), { month: "2026-11", action: "not-due", incomplete: [] });
  assert.deepEqual(monthlyMailDecision("2026-12-02", full), { month: "2026-11", action: "not-due", incomplete: [] });
  assert.deepEqual(monthlyMailDecision("2026-12-03", full), { month: "2026-11", action: "send", incomplete: [] });
  const lag = { ...full, flipkart: false, website: false };
  assert.deepEqual(monthlyMailDecision("2026-12-03", lag), { month: "2026-11", action: "wait", incomplete: ["flipkart", "website"] });
  assert.deepEqual(monthlyMailDecision("2026-12-10", lag), { month: "2026-11", action: "hold", incomplete: ["flipkart", "website"] });
  assert.deepEqual(monthlyMailDecision("2026-12-20", { amazon: true }), { month: "2026-11", action: "hold", incomplete: ["flipkart", "meesho", "website"] });
  assert.equal(monthlyMailDecision("2027-01-05", full).month, "2026-12");
});

test("data completeness: BOTH weeks are checked day by day when order days are known", async () => {
  const { reportDataCompleteness } = await import("./channelSalesReportRules.ts");
  const w = reportWindows("weekly", { today: "2026-12-04" }); // prev Fri 20 – Thu 26 Nov, current Fri 27 Nov – Thu 3 Dec
  const all: string[] = [];
  for (let t = Date.parse("2026-11-20T00:00:00Z"); t <= Date.parse("2026-12-03T00:00:00Z"); t += 86_400_000) all.push(new Date(t).toISOString().slice(0, 10));
  assert.equal(reportDataCompleteness(w, "2026-12-03", [], all).complete, true);
  const prevGap = reportDataCompleteness(w, "2026-12-03", [], all.filter((d) => d !== "2026-11-22"));
  assert.equal(prevGap.complete, false);
  assert.match(prevGap.reasons[0], /22\.11\.2026 \(previous week 20\.11\.2026-26\.11\.2026\)/);
  const curGap = reportDataCompleteness(w, "2026-12-03", [], all.filter((d) => d !== "2026-11-30"));
  assert.match(curGap.reasons[0], /30\.11\.2026 \(current week/);
  // without order days (Website) only the data end date and loader warnings count
  assert.equal(reportDataCompleteness(w, "2026-12-03", []).complete, true);
});

test("hold notice: names the held report and every reason; marked HELD", async () => {
  const { holdNotice } = await import("./channelSalesReportRules.ts");
  const n = holdNotice("B-ARM Monthly Sales Report — Nov 2026", { flipkart: ["orders data only reaches 27.11.2026"], amazon: [] });
  assert.equal(n.subject, "HELD — B-ARM Monthly Sales Report — Nov 2026 (data incomplete)");
  assert.match(n.html, /NOT sent/);
  assert.match(n.html, /<b>Flipkart<\/b>: orders data only reaches 27\.11\.2026/);
  assert.equal(n.html.includes("Amazon"), false);
});

test("Flipkart totals: Gross Sales = listing price × units, AOV = gross ÷ distinct orders (no invoice data)", () => {
  const rows = [
    { sku: "A", name: "A", periods: { cur: { orders: 3, allReturns: 1, returns: 1, totalOrders: 2, price: 400, totalSales: 800, grossSales: 1200 } } },
  ];
  const s = summarizePeriod(rows, new Map([["A|cur", new Set(["o1", "o2"])]]), "cur");
  assert.equal(s.grossSales, 1200);
  assert.equal(s.netSales, 800);
  assert.equal(s.aov, 600);
  assert.equal("invoice" in s, false);
});

test("data completeness: complete only when the week has ended, data reaches Thursday and no days are missing", async () => {
  const { reportDataCompleteness } = await import("./channelSalesReportRules.ts");
  const w = reportWindows("weekly", { today: "2026-12-04" }); // Fri 27 Nov – Thu 3 Dec
  assert.equal(reportDataCompleteness(w, "2026-12-03", []).complete, true);
  const late = reportDataCompleteness(w, "2026-11-26", []);
  assert.equal(late.complete, false);
  assert.match(late.reasons[0], /only reaches 26\.11\.2026, the period ends 03\.12\.2026/);
  assert.equal(reportDataCompleteness(w, "2026-12-03", ["⚠ DATA NOT AVAILABLE — fk_orders has no Flipkart orders for 30.11.2026"]).complete, false);
  assert.equal(reportDataCompleteness(w, "2026-12-03", ["⚠ Flipkart returns only reach …"]).complete, true); // other notes don't block
  assert.equal(reportDataCompleteness(reportWindows("weekly", { endDate: "2026-12-03", today: "2026-12-01" }), "2026-11-30", []).complete, false);
});

test("data completeness: returns data that stops before the period ends is incomplete", async () => {
  const { reportDataCompleteness } = await import("./channelSalesReportRules.ts");
  const w = reportWindows("weekly", { today: "2026-11-30" }); // 20 – 26 Nov
  const am = reportDataCompleteness(w, "2026-11-26", ["⚠ READ THIS FIRST — AM returns (amazon_returns) only reaches 25.11.2026, but this report runs to 26.11.2026."]);
  assert.equal(am.complete, false);
  assert.match(am.reasons[0], /AM returns \(amazon_returns\) data only reaches 25\.11\.2026/);
  assert.equal(reportDataCompleteness(w, "2026-11-26", ["⚠ Flipkart returns (fk_returns) only reach 27.11.2026, but the report runs to 29.11.2026."]).complete, true); // reaches past the week
  assert.equal(reportDataCompleteness(w, "2026-11-26", ["⚠ Meesho returns (meesho_barm_return_* tables) only reach 24.11.2026, but …"]).complete, false);
});

test("Amazon: a returns delay of at most one day is allowed as PROVISIONAL when orders are complete; more is held", async () => {
  const { reportDataCompleteness, RETURNS_LAG_ALLOWED_DAYS, returnsCutoff } = await import("./channelSalesReportRules.ts");
  const w = reportWindows("weekly", { today: "2026-11-30" }); // 20 – 26 Nov
  const opts = { returnsLagAllowedDays: RETURNS_LAG_ALLOWED_DAYS.amazon };
  const oneDay = ["⚠ READ THIS FIRST — AM returns (amazon_returns) only reaches 25.11.2026, but this report runs to 26.11.2026."];
  const ok = reportDataCompleteness(w, "2026-11-26", oneDay, undefined, opts);
  assert.equal(ok.complete, true);
  assert.equal(ok.provisionalReturnsThrough, "2026-11-25");
  const twoDays = ["⚠ READ THIS FIRST — AM returns (amazon_returns) only reaches 24.11.2026, but this report runs to 26.11.2026."];
  const held = reportDataCompleteness(w, "2026-11-26", twoDays, undefined, opts);
  assert.equal(held.complete, false);
  assert.match(held.reasons[0], /2 day\(s\) behind; at most 1 allowed/);
  // orders incomplete → held even with a one-day returns delay
  assert.equal(reportDataCompleteness(w, "2026-11-25", oneDay, undefined, opts).complete, false);
  // other marketplaces: no delay allowed
  assert.equal(reportDataCompleteness(w, "2026-11-26", oneDay).complete, false);
  // the earliest cutoff wins when several returns sources lag
  assert.equal(returnsCutoff([...oneDay, "⚠ FBA returns (amazon_fba_returns) only reaches 26.11.2026"])?.through, "2026-11-25");
});
