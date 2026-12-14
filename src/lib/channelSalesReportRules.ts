// Pure rules for the Weekly / Monthly Sales Report that every marketplace's Download page offers
// (Amazon, Flipkart, Meesho, Website) — one format for all four. Dependency-free so node --test can
// run them. The workbook is built in channelSalesReportExport.ts, the data comes from each
// marketplace's own per-SKU loader, and /api/channel-sales-report downloads or mails it.

export type SalesChannel = "amazon" | "flipkart" | "meesho" | "website";
export type ReportPeriod = "weekly" | "monthly";

export const CHANNEL_LABEL: Record<SalesChannel, string> = {
  amazon: "Amazon",
  flipkart: "Flipkart",
  meesho: "Meesho",
  website: "Website",
};

export const SALES_CHANNELS: SalesChannel[] = ["amazon", "flipkart", "meesho", "website"];

/** Proposed test recipients (the user's choice, 30 Nov 2026). "Send test mail" goes ONLY to these. */
/** B-ARM weekly and monthly emails go to Dhanush only (user, 30 Nov 2026). The daily emails keep
 *  their own lists (saved Settings / their routes) and are not affected. */
export const WEEKLY_MONTHLY_RECIPIENTS = ["dhanush@stratai.io"];
/** The 8 B-ARM Weekly Sales (Amazon, Flipkart, Meesho, Shopify) and Historical 7/30 Days reports
 *  (user, 9 Dec 2026): Dhanush stays, Kavya and Akshaya are added — the same addresses the Daily
 *  Ad Spend mail already uses (send-ad-spend-email.ts). Manual and scheduled sends both read this.
 *  (user, 14 Dec 2026): Nivetha added to the same list.
 *  Hold notices, test sends and the Monthly/Channel Sales reports keep WEEKLY_MONTHLY_RECIPIENTS. */
export const WEEKLY_HISTORICAL_REPORT_RECIPIENTS = ["dhanush@stratai.io", "kaviyapriyabarm@gmail.com", "akshaya.v@b-arm.com", "nivetha@b-arm.com"];
/** Test sends of the Weekly / Monthly Sales Report — the same single recipient. */
export const TEST_RECIPIENTS = WEEKLY_MONTHLY_RECIPIENTS;

export interface ReportWindow { label: string; start: string; end: string }
export interface ReportWindows {
  period: ReportPeriod;
  current: ReportWindow;
  previous: ReportWindow;
  /** The current window reaches past yesterday (IST) — its last days have no complete data yet. */
  partialCurrent: boolean;
}

const pad = (n: number) => String(n).padStart(2, "0");
const DAY = 86_400_000;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const dot = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

/** Today's date in IST. */
export function istToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

function monthWindow(y: number, m: number): ReportWindow {
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); // m is 1-based
  return { label: `${MONTHS[m - 1]} ${y}`, start: `${y}-${pad(m)}-01`, end };
}

/** The Thursday on or before `d` (the last day of B-ARM's Friday–Thursday reporting week). */
export function thursdayOnOrBefore(d: string): string {
  const dow = new Date(`${d}T00:00:00Z`).getUTCDay(); // 0 Sun … 4 Thu
  return addDays(d, -((dow - 4 + 7) % 7));
}
/** The last COMPLETED Friday–Thursday week's Thursday: the Thursday before `today` (today itself is never
 *  complete, so on a Thursday this is the previous Thursday; on Friday it is yesterday). */
export function latestCompletedThursday(today: string): string {
  return thursdayOnOrBefore(addDays(today, -1));
}

/**
 * The two windows a report compares.
 *  - weekly: B-ARM's reporting week is Friday–Thursday (sent every Friday — user, 30 Nov 2026). The
 *    current window is the Friday–Thursday week ending the latest completed Thursday (or the Thursday on
 *    or before `endDate`), compared with the Friday–Thursday week before it. Same for every marketplace.
 *  - monthly: calendar month `month` ("YYYY-MM"; default the last complete month) vs the month before.
 */
export function reportWindows(period: ReportPeriod, opts: { endDate?: string; month?: string; today?: string } = {}): ReportWindows {
  const today = opts.today || istToday();
  const yesterday = addDays(today, -1);
  if (period === "weekly") {
    const end = opts.endDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.endDate) ? thursdayOnOrBefore(opts.endDate) : latestCompletedThursday(today);
    const current = { start: addDays(end, -6), end, label: "" };
    const previous = { start: addDays(end, -13), end: addDays(end, -7), label: "" };
    current.label = `${dot(current.start)}-${dot(current.end)}`;
    previous.label = `${dot(previous.start)}-${dot(previous.end)}`;
    return { period, current, previous, partialCurrent: end > yesterday };
  }
  let y: number, m: number;
  const mm = /^(\d{4})-(\d{2})$/.exec(opts.month || "");
  if (mm && Number(mm[2]) >= 1 && Number(mm[2]) <= 12) { y = Number(mm[1]); m = Number(mm[2]); }
  else {
    // Last complete month: the month before the one yesterday falls in, unless yesterday was its last day.
    const ty = Number(today.slice(0, 4)), tm = Number(today.slice(5, 7));
    y = tm === 1 ? ty - 1 : ty; m = tm === 1 ? 12 : tm - 1;
  }
  const current = monthWindow(y, m);
  const previous = monthWindow(m === 1 ? y - 1 : y, m === 1 ? 12 : m - 1);
  return { period, current, previous, partialCurrent: current.end > yesterday };
}

/** Minimal per-SKU data every marketplace loader returns (WeeklySkuPeriodData's shape). */
export interface PeriodStatLike {
  orders: number; allReturns: number; returns: number; totalOrders: number; price: number; totalSales: number; grossSales?: number;
}
export interface SkuRowLike { sku: string; name: string; periods: Record<string, PeriodStatLike | undefined> }

export interface PeriodSummary {
  units: number;
  orders: number;
  allReturns: number;
  customerReturns: number;
  netUnits: number;
  grossSales: number;
  netSales: number;
  /** Gross sales ÷ distinct orders, both over the same rows. null when part of the period's sales
   *  has no order numbers (Website days from Shopify) — dividing those sales by the other days' orders
   *  would overstate it. */
  aov: number | null;
}

/** Gross sales of one SKU-period: the loader's own gross figure, else Price × units ordered. */
export const grossOf = (s: PeriodStatLike | undefined) => (s ? (typeof s.grossSales === "number" ? s.grossSales : s.price * s.orders) : 0);

/** Totals for one window over the rows the report shows. Orders are DISTINCT order numbers across
 *  all SKUs (an order holding two SKUs is one order). */
export function summarizePeriod(rows: SkuRowLike[], orderIdsBySkuPeriod: Map<string, Set<string>>, label: string): PeriodSummary {
  const ids = new Set<string>();
  const t: PeriodSummary = { units: 0, orders: 0, allReturns: 0, customerReturns: 0, netUnits: 0, grossSales: 0, netSales: 0, aov: 0 };
  let salesWithoutOrderNumbers = false;
  for (const r of rows) {
    const s = r.periods[label];
    const own = orderIdsBySkuPeriod.get(`${r.sku}|${label}`);
    own?.forEach((id) => ids.add(id));
    if (!s) continue;
    if (grossOf(s) > 0 && !own?.size) salesWithoutOrderNumbers = true;
    t.units += s.orders;
    t.allReturns += s.allReturns;
    t.customerReturns += s.returns;
    t.netUnits += s.totalOrders;
    t.grossSales += grossOf(s);
    t.netSales += s.totalSales;
  }
  t.orders = ids.size;
  t.aov = salesWithoutOrderNumbers ? null : t.orders > 0 ? t.grossSales / t.orders : 0;
  return t;
}

/** Fractional change (0.25 = +25%), or null when there is nothing to compare against. */
export function change(prev: number, cur: number): number | null {
  if (!prev) return null;
  return (cur - prev) / Math.abs(prev);
}

export function reportTitle(channel: SalesChannel, period: ReportPeriod): string {
  return `${CHANNEL_LABEL[channel]} ${period === "weekly" ? "Weekly" : "Monthly"} Sales Report`;
}

/** Mail subject — also the duplicate-send key together with the recipients. */
export function reportSubject(channel: SalesChannel, w: ReportWindows, accountName: string, test: boolean): string {
  const span = w.period === "weekly" ? `${dot(w.current.start)} to ${dot(w.current.end)}` : w.current.label;
  return `${test ? "[TEST] " : ""}${accountName} ${reportTitle(channel, w.period)} — ${span}${w.partialCurrent ? " (so far)" : ""}`;
}

export function reportFilename(channel: SalesChannel, w: ReportWindows): string {
  return `${CHANNEL_LABEL[channel]}_${w.period === "weekly" ? "Weekly" : "Monthly"}_Sales_Report_${w.current.start}_to_${w.current.end}.xlsx`;
}

/** Recipient lists compared as sets, case and spacing ignored. */
export function normalizeRecipients(v: string | string[] | undefined | null): string {
  const list = (Array.isArray(v) ? v : String(v ?? "").split(/[,;]/)).map((s) => s.trim().toLowerCase()).filter(Boolean);
  return [...new Set(list)].sort().join(",");
}

export interface MailLogRow { subject?: string | null; to_addr?: string | null; cc_addr?: string | null; status?: string | null; created_at?: string | null }

/** An earlier send of the SAME report (same subject) to the SAME recipients within `hours`, that
 *  went out or is still going out — the duplicate a second Send would repeat. */
export function findDuplicateSend(log: MailLogRow[], send: { subject: string; to: string | string[]; cc?: string | string[] }, now: Date = new Date(), hours = 24): MailLogRow | null {
  const to = normalizeRecipients(send.to), cc = normalizeRecipients(send.cc);
  const since = now.getTime() - hours * 3_600_000;
  for (const r of log) {
    if (r.subject !== send.subject) continue;
    if (!["sent", "queued"].includes(String(r.status))) continue;
    if (normalizeRecipients(r.to_addr) !== to || normalizeRecipients(r.cc_addr) !== cc) continue;
    const at = Date.parse(String(r.created_at ?? "").replace(" ", "T").replace(/(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?[+-]\d{2})$/, "$1:00"));
    if (Number.isFinite(at) && at >= since) return r;
  }
  return null;
}

// ── Monthly sales email (replaces the old placeholder "Monthly Performance Report", B-ARM only) ──
export const MONTHLY_MAIL_FIRST_DAY = 3;   // never before the 3rd: a month's last days need ~48h to arrive
export const MONTHLY_MAIL_LAST_WAIT_DAY = 10; // from the 10th, still-incomplete data is HELD and Dhanush is notified (never sent incomplete)

export interface MonthlyMailDecision {
  month: string; // "YYYY-MM" — the previous calendar month
  action: "not-due" | "wait" | "hold" | "send";
  /** Marketplaces whose data is not complete for the month (or the month before). */
  incomplete: SalesChannel[];
}

/** Whether the monthly sales email for last month goes today. `complete` = each marketplace's
 *  reportDataCompleteness for the month (and the month before). Incomplete data is NEVER sent (user,
 *  30 Nov 2026): before the 10th the cron waits quietly; from the 10th it HOLDS and notifies. The cron asks
 *  daily; email_log keeps the mail — and the hold notice — to once per month. */
export function monthlyMailDecision(today: string, complete: Partial<Record<SalesChannel, boolean>>): MonthlyMailDecision {
  // reportWindows' default month is the last complete month relative to `today`.
  const w = reportWindows("monthly", { today });
  const month = w.current.start.slice(0, 7);
  const day = Number(today.slice(8, 10));
  const sameMonthAfter = today.slice(0, 7) !== month;
  if (!sameMonthAfter || day < MONTHLY_MAIL_FIRST_DAY) return { month, action: "not-due", incomplete: [] };
  const incomplete = SALES_CHANNELS.filter((c) => complete[c] !== true);
  if (incomplete.length) return { month, action: day < MONTHLY_MAIL_LAST_WAIT_DAY ? "wait" : "hold", incomplete };
  return { month, action: "send", incomplete };
}

/** Is the data complete enough to send? BOTH periods are checked (user, 30 Nov 2026):
 *   - the current period has ended;
 *   - the orders data reaches the current period's last day;
 *   - with `orderDays` (Amazon, Flipkart, Meesho): every day of the previous AND current period has orders
 *     — a day with none is a missing load, not a zero-sales day, for these marketplaces;
 *   - the loader reported no missing data ("⚠ DATA NOT AVAILABLE" — e.g. Flipkart days, Shopify order numbers). */
/** The earliest returns cutoff named in the loader's warnings ("… returns … only reach(es) dd.mm.yyyy"),
 *  as an ISO date, with the source's own wording — or null when returns reach the report end. */
export function returnsCutoff(warnings: string[]): { through: string; source: string } | null {
  let best: { through: string; source: string } | null = null;
  for (const x of warnings) {
    const m = /((?:[A-Za-z]+ )*returns(?: \([^)]*\))?) only reach(?:es)? (\d{2})\.(\d{2})\.(\d{4})/i.exec(x.replace(/^⚠\s*(READ THIS FIRST — )?/, ""));
    if (!m) continue;
    const through = `${m[4]}-${m[3]}-${m[2]}`;
    if (!best || through < best.through) best = { through, source: m[1] };
  }
  return best;
}

/** Days between two ISO dates (b − a). */
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);

export interface Completeness {
  complete: boolean;
  reasons: string[];
  /** Set when returns data stops before the period ends but within the allowed delay: the report may go,
   *  with net sales and return metrics marked PROVISIONAL and this cutoff named. */
  provisionalReturnsThrough: string | null;
}

/** `returnsLagAllowedDays`: how many days returns data may trail the period end when the orders data is
 *  complete (Amazon: 1 — user, 30 Nov 2026). Longer delays, and any delay elsewhere, hold the report. */
export function reportDataCompleteness(w: ReportWindows, dataThrough: string | null, warnings: string[], orderDays?: string[], opts: { returnsLagAllowedDays?: number } = {}): Completeness {
  const reasons: string[] = [];
  if (w.partialCurrent) reasons.push(`the period ${w.current.label} has not ended yet`);
  if (!dataThrough) reasons.push("no orders data at all for this period");
  else if (dataThrough < w.current.end) reasons.push(`orders data only reaches ${dot(dataThrough)}, the period ends ${dot(w.current.end)}`);
  if (orderDays) {
    const have = new Set(orderDays);
    const lastChecked = dataThrough && dataThrough < w.current.end ? dataThrough : w.current.end; // days after the data end are already named above
    for (const [name, win] of [["previous", w.previous], ["current", w.current]] as const) {
      const missing: string[] = [];
      for (let d = win.start; d <= win.end && d <= lastChecked; d = addDays(d, 1)) if (!have.has(d)) missing.push(dot(d));
      if (missing.length) reasons.push(`no orders on file for ${missing.join(", ")} (${name} ${w.period === "weekly" ? "week" : "month"} ${win.label})`);
    }
  }
  warnings.filter((x) => x.startsWith("⚠ DATA NOT AVAILABLE")).forEach((x) => reasons.push(x.replace(/^⚠ DATA NOT AVAILABLE — /, "")));
  // Returns data that stops before the period ends leaves net sales overstated. Within the allowed delay
  // (and only when the orders data is complete) the report may go as PROVISIONAL; otherwise it is held.
  let provisionalReturnsThrough: string | null = null;
  const cut = returnsCutoff(warnings);
  if (cut && cut.through < w.current.end) {
    const lag = dayDiff(cut.through, w.current.end);
    if (reasons.length === 0 && lag <= (opts.returnsLagAllowedDays ?? 0)) provisionalReturnsThrough = cut.through;
    else reasons.push(`${cut.source} data only reaches ${dot(cut.through)}, the period ends ${dot(w.current.end)} (${lag} day(s) behind${opts.returnsLagAllowedDays ? `; at most ${opts.returnsLagAllowedDays} allowed` : ""}; net sales would read high)`);
  }
  return { complete: reasons.length === 0, reasons, provisionalReturnsThrough };
}

/** Days of returns delay each marketplace may report with (as PROVISIONAL) — Amazon only. */
export const RETURNS_LAG_ALLOWED_DAYS: Partial<Record<SalesChannel, number>> = { amazon: 1 };

/** The hold notice that goes to the weekly/monthly recipient instead of an incomplete report. */
export function holdNotice(reportSubjectLine: string, reasons: Partial<Record<SalesChannel, string[]>> | string[]): { subject: string; html: string } {
  const esc = (x: string) => x.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
  const items = Array.isArray(reasons)
    ? reasons.map((r) => `<li>${esc(r)}</li>`)
    : Object.entries(reasons).filter(([, r]) => r && r.length).map(([c, r]) => `<li><b>${esc(CHANNEL_LABEL[c as SalesChannel])}</b>: ${esc(r!.join("; "))}</li>`);
  return {
    subject: `HELD — ${reportSubjectLine} (data incomplete)`,
    html: `<div style="font-family:Arial,sans-serif;font-size:13px;color:#111827"><p><b>The report below was NOT sent</b> because its data is not complete:</p><p><b>${esc(reportSubjectLine)}</b></p><ul style="color:#92400e">${items.join("")}</ul><p>It will not go out automatically with incomplete data. Once the missing data is loaded, send it from the dashboard's Download page (or it goes on its next scheduled run).</p></div>`,
  };
}

