import test from "node:test";
import assert from "node:assert/strict";
import { periodForMonth, periodContaining, latestDuePeriod, periodAwaitingMail, mailEligibleFrom, validateMonthData, bucketRows, toRow } from "./searchTermMonthly.ts";

test("period is the whole calendar month: 31-day, 30-day and February", () => {
  assert.deepEqual(periodForMonth(2026, 10), { start: "2026-10-01", end: "2026-10-31", label: "Oct 2026" });
  assert.deepEqual(periodForMonth(2026, 9), { start: "2026-09-01", end: "2026-09-30", label: "Sep 2026" });
  assert.deepEqual(periodForMonth(2026, 11), { start: "2026-11-01", end: "2026-11-30", label: "Nov 2026" });
  assert.deepEqual(periodForMonth(2026, 12), { start: "2026-12-01", end: "2026-12-31", label: "Dec 2026" });
  assert.deepEqual(periodForMonth(2027, 2), { start: "2027-02-01", end: "2027-02-28", label: "Feb 2027" });
  assert.equal(periodForMonth(2028, 2).end, "2028-02-29");
  const ends31 = [1, 3, 5, 7, 8, 10, 12], ends30 = [4, 6, 9, 11];
  for (const m of ends31) assert.equal(periodForMonth(2026, m).end.slice(8), "31");
  for (const m of ends30) assert.equal(periodForMonth(2026, m).end.slice(8), "30");
  assert.equal(periodContaining("2026-10-31").label, "Oct 2026");
});

test("the mail is never sent on the month's own last day — it waits for the month to end and settle", () => {
  // Old behaviour: due ON 31 Oct at 9 AM, with the 31st (and the unsettled 30th) missing.
  assert.notEqual(periodAwaitingMail("2026-10-31")?.label, "Oct 2026");
  assert.equal(periodAwaitingMail("2026-11-30")?.label, "Oct 2026"); // Oct still waiting to be sent if never sent
  assert.equal(periodAwaitingMail("2026-11-01"), null); // Oct ended hours ago — not settled
  assert.equal(periodAwaitingMail("2026-11-02"), null);
  assert.equal(periodAwaitingMail("2026-11-03")?.label, "Oct 2026");
  assert.equal(periodAwaitingMail("2026-12-03")?.label, "Nov 2026");
  assert.equal(periodAwaitingMail("2027-03-03")?.label, "Feb 2027");
  assert.equal(mailEligibleFrom(periodForMonth(2026, 11)), "2026-12-03");
  assert.equal(mailEligibleFrom(periodForMonth(2028, 2)), "2028-03-03");
});

test("latest due period is always the last month that has fully ended", () => {
  assert.equal(latestDuePeriod("2026-10-16").label, "Sep 2026");
  assert.equal(latestDuePeriod("2026-10-31").label, "Sep 2026");
  assert.equal(latestDuePeriod("2026-11-01").label, "Oct 2026");
  assert.equal(latestDuePeriod("2027-01-05").label, "Dec 2026");
});

test("validation: both ends of the month must have data and the totals must agree", () => {
  const period = periodForMonth(2026, 11);
  const rows = (spend: number) => (spend ? [toRow({ searchTerm: "x", spend, sales: 0, orders: 0 })] : []);
  assert.deepEqual(validateMonthData({ period, monthRows: rows(1000), firstDayRows: rows(30), lastDayRows: rows(40) }), { ok: true, problems: [] });
  const noLast = validateMonthData({ period, monthRows: rows(1000), firstDayRows: rows(30), lastDayRows: [] });
  assert.equal(noLast.ok, false);
  assert.match(noLast.problems.join(";"), /last day \(30-11-2026\)/);
  assert.equal(validateMonthData({ period, monthRows: [], firstDayRows: rows(30), lastDayRows: rows(40) }).ok, false);
  const inconsistent = validateMonthData({ period, monthRows: rows(50), firstDayRows: rows(30), lastDayRows: rows(40) });
  assert.equal(inconsistent.ok, false);
  assert.match(inconsistent.problems.join(";"), /incomplete/);
});

test("sheets: orders 0 with spend, then non-overlapping ACOS bands", () => {
  const rows = [
    { searchTerm: "zero", spend: 100, sales: 0, orders: 0 },
    { searchTerm: "zero-no-spend", spend: 0, sales: 0, orders: 0 },
    { searchTerm: "a60", spend: 60, sales: 100, orders: 1 },
    { searchTerm: "a50", spend: 50, sales: 100, orders: 1 },
    { searchTerm: "a25", spend: 25, sales: 100, orders: 1 },
    { searchTerm: "a13", spend: 13, sales: 100, orders: 1 },
    { searchTerm: "a10", spend: 10, sales: 100, orders: 1 },
  ].map(toRow);
  const b = bucketRows(rows);
  const names = (k: string) => b[k].map((r) => r.searchTerm);
  assert.deepEqual(names("orders0"), ["zero"]);
  assert.deepEqual(names("acos50"), ["a60"]);
  assert.deepEqual(names("acos25"), ["a50", "a25"]);
  assert.deepEqual(names("acos13"), ["a13"]);
});

test("a send made before the month was complete does not block the corrected mail", async () => {
  const { countsAsMonthlySend } = await import("./searchTermMonthly.ts");
  const nov = periodForMonth(2026, 11);
  // production's old rule: 30 Nov 2026 03:35 UTC (09:05 IST) — month not over
  assert.equal(countsAsMonthlySend(nov, "2026-11-30 03:35:18.945219+00"), false);
  assert.equal(countsAsMonthlySend(nov, "2026-12-02T20:00:00Z"), true); // 3 Dec 01:30 IST
  assert.equal(countsAsMonthlySend(nov, "2026-12-02T18:00:00Z"), false); // 2 Dec 23:30 IST
  assert.equal(countsAsMonthlySend(nov, "2026-12-05T03:35:00Z"), true);
});
