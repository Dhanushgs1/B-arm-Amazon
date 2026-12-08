// FC Forecast — one run, shared by the page, its xlsx download and the weekly Monday job (2026-12-08).
// Everything that decides a number lives in fcEngine.ts; this file only fixes the date windows for an
// as-of date, runs the engine in both lookups, and checks that the data is complete enough to send.

import { compareModes, runFcEngine, NA, type FcEngineResult, type FcLine, type FcMapRow, type FcModeDiff, type FcChannel } from "./fcEngine.ts";
import { blocks, last30Range, staleChannels, FC_CHANNELS, FC_CHANNEL_LABEL, type FcSourceDate } from "./fcForecastRules.ts";

export type FcMonths = [[string, string], [string, string], [string, string]];

export interface FcWindows {
  /** The last 3 complete calendar months, oldest first (PIVOT 3 MONTHS columns C, D, E). */
  months: FcMonths;
  /** Rolling 30 days ending on the as-of date (PIVOT 30 days). */
  last30: [string, string];
  /** First day to read sales from (the earlier of the two windows). */
  from: string;
  to: string;
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function fcWindows(asOf: string): FcWindows {
  const b = blocks(asOf);
  const months: FcMonths = [b.b3, b.b2, b.b1];
  const last30 = last30Range(asOf);
  return { months, last30, from: months[0][0] < last30[0] ? months[0][0] : last30[0], to: asOf };
}

export interface FcRun {
  asOf: string;
  windows: FcWindows;
  /** "As the Excel sheet": what the manual workbook gives. The weekly mail and the page default use it. */
  excel: FcEngineResult;
  /** Hidden characters and edge spaces removed; shown beside, never mixed in. */
  cleaned: FcEngineResult;
  diffs: FcModeDiff[];
}

export function runFcForecast(input: { asOf: string; lines: FcLine[]; map: FcMapRow[]; products: string[] }): FcRun {
  const windows = fcWindows(input.asOf);
  const base = { lines: input.lines, map: input.map, products: input.products, months: windows.months, last30: windows.last30, addMissingProducts: true };
  const excel = runFcEngine({ ...base, mode: "excel" });
  const cleaned = runFcEngine({ ...base, mode: "cleaned" });
  return { asOf: input.asOf, windows, excel, cleaned, diffs: compareModes(excel, cleaned) };
}

// ── Data completeness (the weekly mail is sent only when every blocking check passes) ──────────────

/** A run of this many days or more with no sales line in a marketplace channel means a missing upload. */
export const FC_GAP_DAYS = 5;
/** Seller Flex shipments are uploaded weekly (Thursdays); they may trail the as-of date by this many days. */
export const FC_SELLERFLEX_LAG_DAYS = 6;
/** Channels sold every day; a gap in these is a missing upload, not a quiet day. */
export const FC_DAILY_CHANNELS: readonly FcChannel[] = ["amazon", "flipkart", "meesho"];

export interface FcCheck {
  name: string;
  ok: boolean;
  /** false: reported in the mail but does not hold it back. */
  blocking: boolean;
  detail: string;
}

export interface FcValidation {
  ok: boolean;
  checks: FcCheck[];
  problems: string[];
}

function longestGap(days: Set<string>, from: string, to: string): { len: number; start: string | null } {
  let best = { len: 0, start: null as string | null }, run = 0, start: string | null = null;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (days.has(d)) { run = 0; start = null; continue; }
    if (!run) start = d;
    run++;
    if (run > best.len) best = { len: run, start };
  }
  return best;
}

/**
 * Is the data complete for this as-of date? Blocking: every channel's newest data reaches the as-of date,
 * every channel has sales in each of the 3 months and in the last 30 days, the marketplaces have no gap of
 * FC_GAP_DAYS or more, and the SKU map and product list are there. #N/A units are reported, not blocking —
 * the manual sheet carries them too.
 */
export function validateFcData(input: { asOf: string; sources: FcSourceDate[]; lines: FcLine[]; map: FcMapRow[]; products: string[]; run: FcRun }): FcValidation {
  const { asOf, sources, lines, map, products, run } = input;
  const { months, last30, from } = run.windows;
  const checks: FcCheck[] = [];
  const label = (c: string) => FC_CHANNEL_LABEL[c] ?? c;

  const known = new Set(sources.map((s) => s.channel));
  const newest = (c: string) => sources.filter((s) => s.channel === c && s.max_day).map((s) => s.max_day!).sort().at(-1) ?? null;
  // Seller Flex comes from the shipments CSV uploaded by hand on Thursdays (data to about the Monday before), so it
  // may trail the as-of date by up to FC_SELLERFLEX_LAG_DAYS; the gap is reported below. Every other channel syncs daily.
  const sfNewest = newest("sellerflex");
  const sfLimit = addDays(asOf, -FC_SELLERFLEX_LAG_DAYS);
  const stale = [
    ...staleChannels(sources, asOf).filter((c) => c !== "sellerflex"),
    ...FC_CHANNELS.filter((c) => c !== "sellerflex" && !known.has(c)),
    ...(!sfNewest || sfNewest < sfLimit ? ["sellerflex"] : []),
  ];
  checks.push({
    name: `Every channel has data up to the as-of date (Seller Flex: within ${FC_SELLERFLEX_LAG_DAYS} days)`, ok: stale.length === 0, blocking: true,
    detail: stale.length
      ? `Not up to date: ${stale.map((c) => `${label(c)} (data to ${newest(c) ?? "none"})`).join(", ")}${stale.includes("sellerflex") ? " — upload the Seller Flex shipments CSV" : ""}`
      : `All channels reach ${asOf}${sfNewest && sfNewest < asOf ? `; Seller Flex reaches ${sfNewest}` : ""}`,
  });
  if (sfNewest && sfNewest < asOf && sfNewest >= sfLimit) {
    checks.push({
      name: "Seller Flex trails the as-of date", ok: false, blocking: false,
      detail: `Seller Flex shipments reach ${sfNewest}; ${addDays(sfNewest, 1)} to ${asOf} are not in the last 30 days yet (next Thursday upload)`,
    });
  }

  const byChannel = new Map<string, Set<string>>();
  for (const l of lines) {
    if (!byChannel.has(l.channel)) byChannel.set(l.channel, new Set());
    byChannel.get(l.channel)!.add(l.date);
  }
  const windows: [string, [string, string]][] = [...months.map((m) => [m[0].slice(0, 7), m] as [string, [string, string]]), ["last 30 days", last30]];
  const empty: string[] = [];
  for (const c of FC_CHANNELS) for (const [name, [a, b]] of windows) {
    const days = byChannel.get(c);
    if (![...(days ?? [])].some((d) => d >= a && d <= b)) empty.push(`${label(c)} ${name}`);
  }
  checks.push({
    name: "Every channel has sales in each month and in the last 30 days", ok: empty.length === 0, blocking: true,
    detail: empty.length ? `No sales lines: ${empty.join("; ")}` : "Sales in all 4 windows for all 5 channels",
  });

  const gaps: string[] = [];
  for (const c of FC_DAILY_CHANNELS) {
    const g = longestGap(byChannel.get(c) ?? new Set(), from, asOf);
    if (g.len >= FC_GAP_DAYS) gaps.push(`${label(c)} ${g.len} days from ${g.start}`);
  }
  checks.push({
    name: `No marketplace gap of ${FC_GAP_DAYS} days or more`, ok: gaps.length === 0, blocking: true,
    detail: gaps.length ? `Days with no sales: ${gaps.join("; ")}` : `Amazon, Flipkart and Meesho have sales on every stretch of ${FC_GAP_DAYS} days`,
  });

  checks.push({
    name: "SKU map and product list loaded", ok: map.length > 0 && products.length > 0, blocking: true,
    detail: `${map.length} SKUs, ${products.length} active products`,
  });

  const naUnits = run.excel.allInOne3m.filter((r) => r.name === NA).reduce((a, r) => a + r.qty, 0);
  checks.push({
    name: "#N/A SKUs (sold, not in SKUID,NAME)", ok: run.excel.unmapped.length === 0, blocking: false,
    detail: run.excel.unmapped.length ? `${run.excel.unmapped.length} SKUs, ${naUnits} units in the 3 months — map them on the FC Forecast page` : "None",
  });

  const problems = checks.filter((c) => c.blocking && !c.ok).map((c) => `${c.name}: ${c.detail}`);
  return { ok: problems.length === 0, checks, problems };
}

// ── Weekly schedule ─────────────────────────────────────────────────────────────────────────────────

/** The week's as-of date: the latest Sunday on or before yesterday (IST). Monday's run covers up to Sunday. */
export function fcWeeklyAsOf(yesterday: string): string {
  const dow = new Date(`${yesterday}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(yesterday, -dow);
}

// ── Snapshot (what is stored for each week and compared with the next) ─────────────────────────────

export interface FcSnapshotRow { product: string; minStock: number | typeof NA; peak: number | typeof NA; last30: number }

export function snapshotRows(run: FcRun): FcSnapshotRow[] {
  return run.excel.forecast.map((r) => ({ product: r.product, minStock: r.minStock, peak: r.peak, last30: r.last30 }));
}

export interface FcWeekChange { product: string; before: number | typeof NA | null; after: number | typeof NA | null; diff: number | null }

/** Minimum-stock changes against the previous week's snapshot, largest first. */
export function weekChanges(prev: FcSnapshotRow[] | null, cur: FcSnapshotRow[]): FcWeekChange[] {
  if (!prev) return [];
  const before = new Map(prev.map((r) => [r.product, r.minStock]));
  const after = new Map(cur.map((r) => [r.product, r.minStock]));
  const out: FcWeekChange[] = [];
  for (const p of new Set([...before.keys(), ...after.keys()])) {
    const b = before.has(p) ? before.get(p)! : null, a = after.has(p) ? after.get(p)! : null;
    if (b === a) continue;
    out.push({ product: p, before: b, after: a, diff: typeof a === "number" && typeof b === "number" ? a - b : null });
  }
  return out.sort((x, y) => Math.abs(y.diff ?? Infinity) - Math.abs(x.diff ?? Infinity) || x.product.localeCompare(y.product));
}
