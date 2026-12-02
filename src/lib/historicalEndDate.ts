// One shared reporting end date for the Weekly, Monthly and Historical 7/30 reports on all four platforms
// (Amazon, Flipkart, Meesho, Shopify) — Download, Send and scheduled emails.
//
// Rule (user, 2 Dec 2026): reports end on the last COMPLETED weekly upload, never on "newest row". The date is
// read from the completion marker view barm_weekly_reporting_date_v (supabase/proposed/weekly_upload_completion_marker_*.sql),
// which only advances when every required weekly source (orders, returns with their own file period) validates.
// End date = min(selected date, complete_end_date). Shopify (live) is simply given the same dates.
// If the marker cannot be read or has no completed week, this THROWS a ReportingEndDateError naming the problem —
// it never falls back silently. Daily-upload tables never influence the date.
//
// Interim switch for local testing before the migration is applied: NEXT_PUBLIC_WEEKLY_END_DATE_PROXY=1 uses the
// old newest-order-day rule (amazon_orders / fk_orders / meesho_barm_ord) and says so in the note. Off by default.

import { supabasePublic } from "@/lib/amazonReportUpload";
import { istDateOf, misPurchaseDateToUtcIso } from "@/lib/amazonOrderTimeRules";
import { commonEndDate, endDateFromMarker } from "@/lib/reportingEndDateRules";
import { fetchMeeshoOrderRows } from "@/lib/meeshoBarmOrd";

export interface HistoricalEndResolution {
  endDate: string;
  selected: string;
  newest: { amazon: string | null; flipkart: string | null; meesho: string | null };
  clamped: boolean;
  /** One line to show next to the report message, empty when not clamped. */
  note: string;
  /** Coverage observations (returns / ads lagging the end date). Informational only. */
  notes: string[];
  /** Where the date came from. */
  source: "marker" | "proxy";
}

const dot = (iso: string) => iso.split("-").reverse().join(".");

export class ReportingEndDateError extends Error {}

async function required<T>(label: string, p: PromiseLike<T | null>): Promise<T> {
  let v: T | null;
  try {
    v = await p;
  } catch (e) {
    throw new ReportingEndDateError(`${label} could not be read: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (v == null) throw new ReportingEndDateError(`${label} could not be read: no rows with a usable date`);
  return v;
}

/** Newest value of a column (desc, limit 1) — the table's own max; throws on a query error, null when empty. */
async function newestOf(table: string, col: string): Promise<string | null> {
  const { data, error } = await supabasePublic.from(table).select(col).not(col, "is", null).order(col, { ascending: false }).limit(1);
  if (error) throw new Error(error.message);
  if (!data?.length) return null;
  const v = (data[0] as unknown as Record<string, unknown>)[col];
  return v == null ? null : String(v);
}

/** amazon_orders keeps the raw "purchase-date" (IST wall-clock text before 25 Nov, +00:00 offsets after): newest rows are converted to IST days and the max taken. */
async function newestAmazonOrderDay(): Promise<string | null> {
  const { data, error } = await supabasePublic.from("amazon_orders").select("\"purchase-date\"").not("purchase-date", "is", null).order("purchase-date", { ascending: false }).limit(50);
  if (error) throw new Error(error.message);
  const days = ((data ?? []) as unknown as Record<string, unknown>[]).map((r) => misPurchaseDateToUtcIso(r["purchase-date"])).filter((v): v is string => !!v).map((iso) => istDateOf(iso)).filter((d): d is string => !!d).sort();
  return days.pop() ?? null;
}

export { commonEndDate, endDateFromMarker };

async function resolveFromMarker(selected: string): Promise<HistoricalEndResolution> {
  const { data, error } = await supabasePublic.from("barm_weekly_reporting_date_v").select("*").limit(1);
  if (error) throw new ReportingEndDateError(`Weekly upload completion marker (barm_weekly_reporting_date_v) could not be read: ${error.message}`);
  const row = (data?.[0] ?? null) as null | { complete_end_date: string | null; latest_attempt_date: string | null; latest_attempt_status: string | null; latest_failure_reason: string | null };
  if (!row?.complete_end_date) throw new ReportingEndDateError("Weekly upload completion marker has no completed weekly upload yet — complete the weekly upload first.");
  const { endDate, clamped } = endDateFromMarker(selected, row.complete_end_date);
  const notes: string[] = [];
  if (row.latest_attempt_status && row.latest_attempt_status !== "complete" && row.latest_attempt_date && row.latest_attempt_date > row.complete_end_date) {
    notes.push(`Latest weekly upload (${dot(row.latest_attempt_date)}) is ${row.latest_attempt_status}${row.latest_failure_reason ? `: ${row.latest_failure_reason}` : ""} — reports stay on ${dot(row.complete_end_date)}.`);
  }
  return { endDate, selected, newest: { amazon: row.complete_end_date, flipkart: row.complete_end_date, meesho: row.complete_end_date }, clamped, notes, source: "marker",
    note: clamped ? `Windows end on ${dot(endDate)} (last completed weekly upload; Shopify uses the same dates), not the selected ${dot(selected)}.` : "" };
}

async function resolveFromProxy(selected: string): Promise<HistoricalEndResolution> {
  const [amazon, fkTs, msRows, adsMax] = await Promise.all([
    required("Amazon weekly orders (amazon_orders)", newestAmazonOrderDay()),
    required("Flipkart weekly orders (fk_orders)", newestOf("fk_orders", "order_date")),
    required("Meesho weekly orders (meesho_barm_ord)", fetchMeeshoOrderRows().then((rows) => rows.map((r) => r.order_date).filter((d): d is string => !!d).sort().pop() ?? null)),
    newestOf("barm_amazon_sp_advertised_product", "report_date").catch(() => null),
  ]);
  const newest = { amazon, flipkart: fkTs.slice(0, 10), meesho: msRows };
  const { endDate, clamped } = commonEndDate(selected, newest);
  const notes = ["⚠ Completion marker bypassed (NEXT_PUBLIC_WEEKLY_END_DATE_PROXY=1): end date = newest order day in the weekly tables, not a validated completed upload."];
  if (adsMax && adsMax < endDate) notes.push(`Amazon ad tables (barm_amazon_sp_advertised_product) end on ${dot(adsMax)}; ad spend after that is not in the report.`);
  return { endDate, selected, newest, clamped, notes, source: "proxy",
    note: clamped ? `Windows end on ${dot(endDate)} (newest order day in the weekly tables), not the selected ${dot(selected)}.` : "" };
}

/**
 * Resolve the shared end date from the weekly-upload completion marker. Throws ReportingEndDateError when the
 * marker is unreadable or empty (never silently picks a date).
 */
export async function resolveHistoricalEndDate(selected: string, platform?: "amazon" | "flipkart" | "meesho" | "shopify"): Promise<HistoricalEndResolution> {
  const r = await (process.env.NEXT_PUBLIC_WEEKLY_END_DATE_PROXY === "1" ? resolveFromProxy(selected) : resolveFromMarker(selected));
  // Flipkart / Meesho have no weekly ad source (checked 2 Dec 2026): their ad spend is read from the DAILY ad uploads.
  // It is used only for days inside the report window (never past the end date) and never moves the weekly date.
  if (platform === "flipkart") r.notes.push(`Ad spend: no weekly Flipkart ads source exists — it is read from the daily ads upload (barm_daily_fk_ads / barm_flipkart_fsn_report) for days up to ${dot(r.endDate)} only; ads never move the report date.`);
  if (platform === "meesho") r.notes.push(`Ad spend: no weekly Meesho ads source exists — it is read from the daily ads upload (barm_daily_ms_barm_ads) for days up to ${dot(r.endDate)} only; ads never move the report date.`);
  return r;
}
