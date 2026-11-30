// Monthly Search Terms mail (user, 2026-10-16): once a month, the account's Amazon search terms for
// the previous calendar month in four sheets — Orders 0, ACOS above 50%, ACOS 25–50%, ACOS 13–25%.
//
// Each period is a whole calendar month, 1st to its last day: the 31st in Jan, Mar, May, Jul, Aug, Oct
// and Dec; the 30th in Apr, Jun, Sep and Nov; the 28th (29th in a leap year) in February. Dates are IST
// calendar dates.
//
// WHEN it goes (changed 2026-11-30): the mail used to go at 9:00 AM IST ON the month's last day — so
// the last day itself (15 of its 24 hours still to come) and the day before (Amazon's ad reports take
// ~48h to settle) were missing or partial, and the "whole month" mail never had the whole month.
// It now waits until SETTLE_DAYS full days after the month has ended (the 3rd of the next month), and
// is only sent when the pulled data passes validateMonthData — the first and the last day of the
// month both have search-term data, and the month's totals are consistent with them. Until then the
// daily cron logs "waiting" and tries again the next day.
//
// Pure functions only (no imports) so node --test can run them; the API route is
// src/pages/api/search-term-monthly-mail.ts and the Mail tab is on the Search Terms page.

export interface MonthlyPeriod { start: string; end: string; label: string }

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-based
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Today's date in IST as YYYY-MM-DD. */
export function istToday(now = new Date()): string {
  return new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

/** The calendar month (year, 1-based month): 1st to its last day. */
export function periodForMonth(y: number, m: number): MonthlyPeriod {
  return { start: iso(y, m, 1), end: iso(y, m, daysIn(y, m)), label: `${MONTHS[m - 1]} ${y}` };
}

/** The period (calendar month) a date falls in. */
export function periodContaining(date: string): MonthlyPeriod {
  return periodForMonth(Number(date.slice(0, 4)), Number(date.slice(5, 7)));
}

/** Full days after a month ends before its data is treated as settled (Amazon ad reports finalise
 *  over ~48 hours). The first send attempt is the (SETTLE_DAYS + 1)th of the next month. */
export const SETTLE_DAYS = 2;

const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);

/** The calendar month before the one `today` is in — the latest month that has fully ended. */
export function latestDuePeriod(today: string): MonthlyPeriod {
  return periodContaining(addDays(periodContaining(today).start, -1));
}

/** First day the mail for `period` may be attempted: SETTLE_DAYS full days after it ended. */
export function mailEligibleFrom(period: MonthlyPeriod): string {
  return addDays(period.end, SETTLE_DAYS + 1);
}

/** Whether a logged send counts as THE mail for `period`. Only one sent on or after the month's
 *  eligible day does: the old rule mailed on the month's last day, before the month was complete
 *  (e.g. "Nov 2026" went on 30 Nov 2026 at 09:05 IST), and such a send must not stop the corrected,
 *  complete mail from going out. `sentAt` is the log's timestamp (UTC); compared as an IST day. */
export function countsAsMonthlySend(period: MonthlyPeriod, sentAt: string): boolean {
  const ist = new Date(Date.parse(sentAt) + 5.5 * 3_600_000).toISOString().slice(0, 10);
  return ist >= mailEligibleFrom(period);
}

/** The period the cron should be mailing on `today` — the previous month, once its data has had
 *  SETTLE_DAYS to settle — or null (still too early). Never the month `today` is in. */
export function periodAwaitingMail(today: string): MonthlyPeriod | null {
  const prev = latestDuePeriod(today);
  return today >= mailEligibleFrom(prev) ? prev : null;
}

export interface MonthValidation { ok: boolean; problems: string[] }

/** Checks a pulled month before it is mailed:
 *  - search terms came back for the month, with spend;
 *  - the month's FIRST day and LAST day each have search-term spend (the data covers both ends —
 *    a missing last day is exactly the old bug);
 *  - the month's spend is at least the first and last days' spend together (the month pull and the
 *    day pulls agree). */
export function validateMonthData(input: { period: MonthlyPeriod; monthRows: SearchTermRow[]; firstDayRows: SearchTermRow[]; lastDayRows: SearchTermRow[] }): MonthValidation {
  const spend = (rows: SearchTermRow[]) => rows.reduce((a, r) => a + r.spend, 0);
  const problems: string[] = [];
  const month = spend(input.monthRows), first = spend(input.firstDayRows), last = spend(input.lastDayRows);
  if (!input.monthRows.length || month <= 0) problems.push(`no search-term spend came back for ${input.period.label}`);
  if (first <= 0) problems.push(`no search-term data yet for the first day (${dmy(input.period.start)})`);
  if (last <= 0) problems.push(`no search-term data yet for the last day (${dmy(input.period.end)})`);
  if (month > 0 && month + 0.01 < first + last) problems.push(`the month's spend (${month.toFixed(2)}) is less than its first and last day together (${(first + last).toFixed(2)}) — the pull is incomplete`);
  return { ok: problems.length === 0, problems };
}

export interface SearchTermRow {
  searchTerm: string; campaignName: string; adGroupName: string;
  spend: number; sales: number; acos: number | null; orders: number;
  clicks: number; impressions: number; cpc: number; ctr: number;
}

export interface SheetDef { key: string; name: string; title: string; test: (r: SearchTermRow) => boolean }

const hasAcos = (r: SearchTermRow) => r.orders > 0 && r.sales > 0 && r.acos != null;

/** The four sheets, in mail order. ACOS bands do not overlap: 13 ≤ x < 25, 25 ≤ x ≤ 50, x > 50. */
export const SHEETS: SheetDef[] = [
  { key: "orders0", name: "Orders 0", title: "Orders 0 (spend with no order)", test: (r) => r.orders === 0 && r.spend > 0 },
  { key: "acos50", name: "ACOS above 50%", title: "ACOS above 50%", test: (r) => hasAcos(r) && r.acos! > 50 },
  { key: "acos25", name: "ACOS 25-50%", title: "ACOS 25% – 50%", test: (r) => hasAcos(r) && r.acos! >= 25 && r.acos! <= 50 },
  { key: "acos13", name: "ACOS 13-25%", title: "ACOS 13% – 25%", test: (r) => hasAcos(r) && r.acos! >= 13 && r.acos! < 25 },
];

const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

/** SellerMate get_search_term_performance row → SearchTermRow (ACOS recomputed from spend / sales). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toRow(r: any): SearchTermRow {
  const spend = n(r.spend ?? r.cost), sales = n(r.sales), clicks = n(r.clicks), impressions = n(r.impressions);
  return {
    searchTerm: String(r.searchTerm ?? "").trim(), campaignName: String(r.campaignName ?? ""), adGroupName: String(r.adGroupName ?? ""),
    spend, sales, acos: sales > 0 ? (spend / sales) * 100 : null, orders: n(r.orders), clicks, impressions,
    cpc: clicks > 0 ? spend / clicks : 0, ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
  };
}

/** Rows per sheet, highest spend first. */
export function bucketRows(rows: SearchTermRow[]): Record<string, SearchTermRow[]> {
  const out: Record<string, SearchTermRow[]> = {};
  for (const s of SHEETS) out[s.key] = rows.filter(s.test).sort((a, b) => b.spend - a.spend);
  return out;
}

export const dmy = (d: string) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;
