// FC Forecast tab (2026-11-20) — pure rules shared by the page and the xlsx export. The numbers themselves
// come from the SQL function fc_forecast(); minStock() mirrors its rule for display checks and tests.
// Rule (client's FC forecast sheet, "HOW TO DO" tab): min stock = MAX(ROUND(MAX(peak month, last 30 days) x 1.5), 5).
// Windows (2026-12-08, matches the sheet's PIVOT 3 MONTHS): block1/2/3 = the latest/previous/oldest of the last
// 3 COMPLETE calendar months up to as_of (as_of on a month's last day counts that month); last 30 days =
// as_of−29…as_of. Same windows as fc_month_windows() in supabase/migrations/20261208120000_fc_forecast_calendar_months.sql.

export type FcRow = {
  product: string;
  block1: number; block2: number; block3: number;
  peak: number; last30: number; max_units: number; min_stock: number;
  ch_amazon: number; ch_flipkart: number; ch_meesho: number; ch_website: number; ch_sellerflex: number;
  b1_from: string; b1_to: string; b2_from: string; b2_to: string; b3_from: string; b3_to: string;
};
export type FcUnmapped = { sku: string; channel: string; units_90d: number; sample_title: string | null };
export type FcSourceDate = { channel: string; source: string; max_day: string | null };

export const FC_CHANNELS = ["amazon", "flipkart", "meesho", "website", "sellerflex"] as const;
export const FC_CHANNEL_LABEL: Record<string, string> = {
  amazon: "Amazon", flipkart: "Flipkart", meesho: "Meesho", website: "Website", sellerflex: "Seller Flex",
};

const IST_OFFSET_MS = 330 * 60 * 1000;

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Yesterday's date in India (YYYY-MM-DD). */
export function yesterdayIst(now: Date = new Date()): string {
  return addDays(new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10), -1);
}

/** The last 3 complete calendar months up to asOf: b1 = latest, b3 = oldest. */
export function blocks(asOf: string): { b1: [string, string]; b2: [string, string]; b3: [string, string] } {
  const next = new Date(`${addDays(asOf, 1)}T00:00:00Z`);
  const month = (back: number): [string, string] => {
    const from = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() - 1 - back, 1));
    const to = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() - back, 0));
    return [from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)];
  };
  return { b1: month(0), b2: month(1), b3: month(2) };
}

/** Rolling last 30 days ending asOf. */
export function last30Range(asOf: string): [string, string] {
  return [addDays(asOf, -29), asOf];
}

/** "Oct 2026" style label for a month block. */
export function monthLabel([from]: [string, string]): string {
  return new Date(`${from}T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
}

/** MAX(ROUND(units x 1.5), 5), rounding half up like Excel/Postgres numeric round(). */
export function minStock(maxUnits: number): number {
  return Math.max(Math.floor(maxUnits * 1.5 + 0.5), 5);
}

/** Channels whose newest data (newest of their sources) is before asOf, or that have no data. */
export function staleChannels(dates: FcSourceDate[], asOf: string): string[] {
  const newest = new Map<string, string | null>();
  for (const d of dates) {
    const prev = newest.get(d.channel);
    if (prev === undefined || (d.max_day && (!prev || d.max_day > prev))) newest.set(d.channel, d.max_day ?? prev ?? null);
  }
  return [...newest].filter(([, day]) => !day || day < asOf).map(([ch]) => ch);
}

export function fcFileName(asOf: string): string {
  const [y, m, d] = asOf.split("-");
  return `FC forecast sheet on ${d}-${m}-${y}.xlsx`;
}

/** "21 Oct – 19 Nov" style label for a block header. */
export function rangeLabel([from, to]: [string, string]): string {
  const f = (s: string) => new Date(`${s}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  return `${f(from)} – ${f(to)}`;
}

/** Unmapped-SKU KPI: a failed load shows "–" and never reads as "all mapped" (review fix, 2026-11-20). */
export function unmappedKpi(items: FcUnmapped[] | undefined, failed: boolean): { value: string; ok: boolean } {
  if (failed || !items) return { value: "–", ok: false };
  return { value: String(items.length), ok: items.length === 0 };
}

/** Banner text for the data-up-to line, or null when every channel is current. */
export function sourceCheckNotice(failed: boolean, stale: string[]): string | null {
  if (failed) return "Couldn't check how recent each channel's data is, so a stale source would not be flagged. Reload the page before trusting the last 30 days.";
  if (!stale.length) return null;
  const names = stale.map((c) => FC_CHANNEL_LABEL[c] ?? c).join(", ");
  return `${names} ${stale.length === 1 ? "has" : "have"} no data after the date shown above, so the last 30 days read low for ${stale.length === 1 ? "it" : "them"}. Upload the latest file or pick an earlier as-of date.`;
}
