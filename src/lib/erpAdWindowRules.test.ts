import test from "node:test";
import assert from "node:assert/strict";
import { erpThroughDate, adWindowEnd, clipAdRows, missingAdDays, adWindowWarnings } from "./erpAdWindowRules.ts";

const ad = (d: string, spend: number) => ({ report_date: d, spend });
const days = (from: string, to: string) => { const o: string[] = []; for (let t = Date.parse(from); t <= Date.parse(to); t += 86_400_000) o.push(new Date(t).toISOString().slice(0, 10)); return o; };

test("ERP through 10 Dec, ads uploaded to 13 Dec: ads stop on 10 Dec", () => {
  const through = erpThroughDate(["2026-12-04", "2026-12-10", "2026-12-07"]);
  assert.equal(through, "2026-12-10");
  const end = adWindowEnd("2026-12-13", through);
  assert.equal(end, "2026-12-10");
  const rows = days("2026-12-04", "2026-12-13").map((d) => ad(d, 100));
  const kept = clipAdRows(rows, (r) => r.report_date, "2026-12-04", end);
  assert.equal(kept.length, 7);
  assert.equal(kept.reduce((s, r) => s + r.spend, 0), 700);
  assert.ok(kept.every((r) => r.report_date <= "2026-12-10"));
});

test("dynamic: a second range (ERP through 15 Dec / a November week) follows the ERP, not a hardcoded date", () => {
  const rows = days("2026-12-08", "2026-12-17").map((d) => ad(d, 10));
  assert.equal(clipAdRows(rows, (r) => r.report_date, "2026-12-08", adWindowEnd("2026-12-17", "2026-12-15")).length, 8);
  const nov = days("2026-11-01", "2026-11-30").map((d) => ad(d, 5));
  assert.equal(clipAdRows(nov, (r) => r.report_date, "2026-11-10", adWindowEnd("2026-11-16", "2026-11-30")).length, 7);
  assert.equal(adWindowEnd("2026-11-16", "2026-11-30"), "2026-11-16");
});

test("no ERP data: no ad day is valid", () => {
  assert.equal(erpThroughDate([]), null);
  assert.deepEqual(clipAdRows([ad("2026-12-10", 1)], (r) => r.report_date, "2026-12-04", null), []);
});

test("missing ad days inside the ERP period are detected, not read as zero", () => {
  const have = ["2026-12-04", "2026-12-05", "2026-12-08", "2026-12-10"];
  assert.deepEqual(missingAdDays(have, "2026-12-04", "2026-12-10"), ["2026-12-06", "2026-12-07", "2026-12-09"]);
  assert.deepEqual(missingAdDays(have, "2026-12-04", null), []);
});

test("warnings name the excluded and the missing days", () => {
  const w = adWindowWarnings({ platform: "Amazon", selectedEnd: "2026-12-13", erpThrough: "2026-12-10", adMaxDay: "2026-12-13", missing: ["2026-12-06", "2026-12-07"] });
  assert.equal(w.length, 2);
  assert.match(w[0], /through 10\.12\.2026/);
  assert.match(w[0], /11\.12\.2026 to 13\.12\.2026/);
  assert.match(w[1], /06\.12\.2026–07\.12\.2026/);
  assert.deepEqual(adWindowWarnings({ platform: "Amazon", selectedEnd: "2026-12-10", erpThrough: "2026-12-10", adMaxDay: "2026-12-10", missing: [] }), []);
});
