import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import type { FcLine, FcMapRow } from "./fcEngine.ts";
import { fcWeeklyAsOf, fcWindows, runFcForecast, validateFcData, weekChanges, FC_GAP_DAYS } from "./fcForecastRun.ts";
import { runFcWeekly, fcSnapshotPath, type FcSnapshotRecord, type FcWeeklyDeps } from "./fcWeekly.ts";
import { buildFcWorkbook, readFcWorkbook } from "./fcWorkbook.ts";
import type { FcSourceDate } from "./fcForecastRules.ts";

const CH = ["amazon", "flipkart", "meesho", "website", "sellerflex"] as const;
const add = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

/** One sale per channel per day from..to (SKU A → Alpha, B → Beta). */
function dailyLines(from: string, to: string, skip: (ch: string, d: string) => boolean = () => false): FcLine[] {
  const out: FcLine[] = [];
  for (let d = from; d <= to; d = add(d, 1)) for (const c of CH) if (!skip(c, d)) out.push({ date: d, channel: c, sku: d.endsWith("5") ? "B" : "A", title: null, qty: 1 });
  return out;
}
const map: FcMapRow[] = [{ sku: "A", product: "Alpha" }, { sku: "B", product: "Beta" }];
const products = ["Alpha", "Beta"];
const sourcesUpTo = (d: string): FcSourceDate[] => CH.map((c) => ({ channel: c, source: c, max_day: d }));

test("weekly as-of is the Sunday on or before yesterday; windows are the 3 calendar months and 30 days", () => {
  assert.equal(fcWeeklyAsOf("2026-12-06"), "2026-12-06"); // run Mon 7 Dec → Sunday 6 Dec
  assert.equal(fcWeeklyAsOf("2026-12-08"), "2026-12-06"); // retry on Wed 9 Dec → same week
  assert.equal(fcWeeklyAsOf("2026-12-13"), "2026-12-13");
  const w = fcWindows("2026-12-06");
  assert.deepEqual(w.months, [["2026-09-01", "2026-09-30"], ["2026-10-01", "2026-10-31"], ["2026-11-01", "2026-11-30"]]);
  assert.deepEqual(w.last30, ["2026-11-07", "2026-12-06"]);
  assert.equal(w.from, "2026-09-01");
});

test("the shared run is the engine: same numbers as runFcEngine for the page's windows", () => {
  const lines = dailyLines("2026-08-01", "2026-12-06");
  const r = runFcForecast({ asOf: "2026-12-06", lines, map, products });
  const alpha = r.excel.forecast.find((x) => x.product === "Alpha")!;
  // Sep: 30 days × 5 channels minus the days ending in 5 (5, 15, 25) → 27 × 5 = 135
  assert.equal(alpha.months[0], 135);
  assert.equal(alpha.minStock, Math.max(Math.round(Math.max(alpha.peak as number, alpha.last30) * 1.5), 5));
});

test("completeness: passes on complete data; fails on stale sources, an empty month and a marketplace gap", () => {
  const asOf = "2026-12-06";
  const full = dailyLines("2026-08-01", asOf);
  const check = (lines: FcLine[], sources = sourcesUpTo(asOf)) =>
    validateFcData({ asOf, sources, lines, map, products, run: runFcForecast({ asOf, lines, map, products }) });
  assert.equal(check(full).ok, true);

  const sf = (d: string) => check(full, [...sourcesUpTo(asOf).filter((s) => s.channel !== "sellerflex"), { channel: "sellerflex", source: "x", max_day: d }]);
  const stale = sf("2026-11-17"); // last upload Fri 20 Nov (data to 17 Nov); the 26 Nov and 3 Dec uploads are missing
  assert.equal(stale.ok, false);
  assert.match(stale.problems.join(), /Seller Flex \(data to 2026-11-17\)/);
  const friday = sf("2026-11-30"); // Thursday 3 Dec upload with data to Monday 30 Nov: 6 days behind → passes, gap reported
  assert.equal(friday.ok, true);
  assert.match(friday.checks.find((c) => c.name.startsWith("Seller Flex trails"))?.detail ?? "", /2026-12-01 to 2026-12-06/);
  const flipkartStale = check(full, sourcesUpTo(asOf).map((s) => (s.channel === "flipkart" ? { ...s, max_day: "2026-12-05" } : s)));
  assert.equal(flipkartStale.ok, false); // daily channels must reach the as-of date

  // Flipkart and Meesho missing the first 11 days of the oldest month (what happened in Aug in the November data)
  const augGap = check(dailyLines("2026-08-01", asOf, (c, d) => (c === "flipkart" || c === "meesho") && d >= "2026-09-01" && d <= "2026-09-11"));
  assert.equal(augGap.ok, false);
  assert.match(augGap.problems.join(), /Flipkart 11 days from 2026-09-01/);

  const shortGap = check(dailyLines("2026-08-01", asOf, (c, d) => c === "amazon" && d >= "2026-09-10" && d < add("2026-09-10", FC_GAP_DAYS - 1)));
  assert.equal(shortGap.ok, true);

  const noWebsiteOct = check(dailyLines("2026-08-01", asOf, (c, d) => c === "website" && d.startsWith("2026-10")));
  assert.equal(noWebsiteOct.ok, false);
  assert.match(noWebsiteOct.problems.join(), /Website 2026-10/);

  const unmapped = check([...full, { date: "2026-09-01", channel: "amazon", sku: "ZZ", title: null, qty: 3 }]);
  assert.equal(unmapped.ok, true); // reported, not blocking
  assert.equal(unmapped.checks.find((c) => c.name.startsWith("#N/A"))?.ok, false);
});

test("week-on-week changes list every product whose minimum stock moved", () => {
  const ch = weekChanges([{ product: "A", minStock: 10, peak: 1, last30: 1 }, { product: "B", minStock: 5, peak: 1, last30: 1 }],
    [{ product: "A", minStock: 13, peak: 1, last30: 1 }, { product: "B", minStock: 5, peak: 1, last30: 1 }, { product: "C", minStock: 6, peak: 1, last30: 1 }]);
  assert.deepEqual(ch.map((c) => [c.product, c.before, c.after, c.diff]), [["C", null, 6, null], ["A", 10, 13, 3]]);
  assert.deepEqual(weekChanges(null, []), []);
});

function harness(over: Partial<FcWeeklyDeps> & { lines?: FcLine[]; sources?: FcSourceDate[]; stored?: { status: string }[] } = {}) {
  const saved: FcSnapshotRecord[] = [], uploads: string[] = [], mails: { to: string; subject: string; html: string; filename: string; content: string }[] = [];
  const deps: FcWeeklyDeps = {
    loadData: async (asOf) => ({ lines: over.lines ?? dailyLines("2026-08-01", asOf), map, products, sources: over.sources ?? sourcesUpTo(asOf) }),
    snapshotsFor: async () => over.stored ?? [],
    previousSnapshot: async () => ({ as_of: "2026-11-29", forecast: [{ product: "Alpha", minStock: 1, peak: 1, last30: 1 }] }),
    saveSnapshot: async (r) => { saved.push(r); },
    uploadWorkbook: async (p) => { uploads.push(p); },
    buildWorkbook: (run, m) => new Uint8Array(XLSX.write(buildFcWorkbook({ result: run.excel, map: m, modeDiffs: run.diffs, asOf: run.asOf }), { type: "buffer", bookType: "xlsx" })),
    sendMail: async (m) => { mails.push(m); return { ok: true }; },
    paused: () => false,
    ...over,
  };
  return { deps, saved, uploads, mails };
}
const monday = { trigger: "cron" as const, yesterday: "2026-12-06", isMonday: true, to: "team@example.com" };

test("weekly job, complete data: snapshot stored, complete workbook mailed once, same numbers as the page", async () => {
  const h = harness();
  const r = await runFcWeekly(h.deps, monday);
  assert.equal(r.status, "sent");
  assert.equal(r.asOf, "2026-12-06");
  assert.deepEqual(h.uploads, [fcSnapshotPath("2026-12-06")]);
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /06-12-2026/);
  assert.equal(h.saved.at(-1)?.status, "sent");
  // The attachment is the full workbook and reads back to the page's forecast.
  const wb = XLSX.read(Buffer.from(h.mails[0].content, "base64"), { type: "buffer" });
  assert.ok(wb.SheetNames.includes("FORECAST SHEET") && wb.SheetNames.includes("ALL IN ONE") && wb.SheetNames.includes("SKUID,NAME") && wb.SheetNames.includes("CHECKS"));
  const back = readFcWorkbook(wb);
  const page = runFcForecast({ asOf: "2026-12-06", lines: dailyLines("2026-08-01", "2026-12-06"), map, products });
  assert.deepEqual(back.cached.forecast.map((f) => [f.product, f.minStock]), page.excel.forecast.map((f) => [f.product, f.minStock]));
  assert.deepEqual(h.saved.at(-1)?.forecast?.map((f) => f.minStock), page.excel.forecast.map((f) => f.minStock));
  assert.ok(r.changes?.some((c) => c.product === "Alpha"));
});

test("weekly job, incomplete data: nothing mailed, waiting snapshot with the reason; retried on later days; sent once", async () => {
  const gap = harness({ lines: dailyLines("2026-08-01", "2026-12-06", (c, d) => c === "meesho" && d >= "2026-09-01" && d <= "2026-09-12") });
  const r = await runFcWeekly(gap.deps, monday);
  assert.equal(r.status, "waiting");
  assert.equal(gap.mails.length, 0);
  assert.equal(gap.uploads.length, 0);
  assert.match(gap.saved[0].error ?? "", /Meesho 12 days/);

  // Tuesday: the week has a waiting run → tried again (now complete) → sent
  const tue = harness({ stored: [{ status: "waiting" }] });
  assert.equal((await runFcWeekly(tue.deps, { ...monday, yesterday: "2026-12-07", isMonday: false })).status, "sent");
  // Wednesday after it was sent → skipped
  const wed = harness({ stored: [{ status: "waiting" }, { status: "sent" }] });
  assert.equal((await runFcWeekly(wed.deps, { ...monday, yesterday: "2026-12-08", isMonday: false })).status, "skipped");
  assert.equal(wed.mails.length, 0);
  // A Tuesday with no run for the week does not start one
  const quiet = harness();
  assert.equal((await runFcWeekly(quiet.deps, { ...monday, yesterday: "2026-12-07", isMonday: false })).status, "skipped");
});

test("weekly job: paused mail, failed send, load error and manual no-mail run are all recorded", async () => {
  const p = harness({ paused: () => true });
  assert.equal((await runFcWeekly(p.deps, monday)).status, "paused");
  assert.equal(p.mails.length, 0);
  const f = harness({ sendMail: async () => ({ ok: false, error: "smtp down" }) });
  const fr = await runFcWeekly(f.deps, monday);
  assert.deepEqual([fr.status, f.saved.at(-1)?.status, f.saved.at(-1)?.error], ["failed", "failed", "smtp down"]);
  const e = harness({ loadData: async () => { throw new Error("db timeout"); } });
  const er = await runFcWeekly(e.deps, monday);
  assert.deepEqual([er.status, e.saved.at(-1)?.error], ["failed", "db timeout"]);
  const m = harness();
  const mr = await runFcWeekly(m.deps, { trigger: "manual", yesterday: "2026-12-08", isMonday: false, noMail: true });
  assert.deepEqual([mr.status, m.mails.length, m.uploads.length], ["generated", 0, 1]);
  const none = harness();
  assert.equal((await runFcWeekly(none.deps, { ...monday, to: undefined })).status, "skipped");
});
