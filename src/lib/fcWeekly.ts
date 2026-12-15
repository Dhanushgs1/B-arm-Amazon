// FC Forecast weekly Monday job (2026-12-08). B-ARM only.
// Monday 9:00 AM IST (the daily cron, scheduled-reports.ts): forecast as of Sunday, through the same
// fcForecastRun.ts → fcEngine.ts as the page and the download → data completeness checks → dated snapshot
// (fc_forecast_snapshots + the workbook in storage) → mail with the complete workbook attached.
// When a blocking check fails nothing is mailed; the snapshot row says "waiting" and why, and the daily cron
// tries the same week again the next day until it is sent. A week is mailed once.
//
// The orchestration takes its I/O as arguments so it can be tested without Supabase or a mail server.

import type { FcLine, FcMapRow } from "./fcEngine.ts";
import { NA } from "./fcEngine.ts";
import type { FcSourceDate } from "./fcForecastRules.ts";
import { fcDefaultAsOf, fcFileName, rangeLabel, FC_CHANNEL_LABEL } from "./fcForecastRules.ts";
import { fcWeeklyAsOf, fcWindows, runFcForecast, snapshotRows, validateFcData, weekChanges, type FcCheck, type FcRun, type FcSnapshotRow, type FcWeekChange } from "./fcForecastRun.ts";

export const FC_SNAPSHOT_TABLE = "fc_forecast_snapshots";
export const FC_SNAPSHOT_BUCKET = "fba-forecast-reports";
export const fcSnapshotPath = (asOf: string) => `fc-forecast/${asOf}/${fcFileName(asOf)}`;

export interface FcSnapshotRecord {
  as_of: string;
  trigger: "cron" | "manual";
  status: "waiting" | "generated" | "sent" | "failed" | "paused";
  months: unknown;
  last30: unknown;
  checks: FcCheck[];
  summary: Record<string, unknown>;
  forecast: FcSnapshotRow[] | null;
  xlsx_storage_path: string | null;
  recipients: string;
  error: string | null;
}

export interface FcWeeklyDeps {
  /** fc_source_dates(); used for the ERP cutoff before the as-of date is chosen (optional). */
  sourceDates?(): Promise<FcSourceDate[]>;
  loadData(asOf: string, from: string): Promise<{ lines: FcLine[]; map: FcMapRow[]; products: string[]; sources: FcSourceDate[] }>;
  /** Snapshots already stored for this as-of date (any status). */
  snapshotsFor(asOf: string): Promise<{ status: string }[]>;
  /** The latest sent or generated snapshot before this as-of date, for the week-on-week changes. */
  previousSnapshot(asOf: string): Promise<{ as_of: string; forecast: FcSnapshotRow[] | null } | null>;
  saveSnapshot(row: FcSnapshotRecord): Promise<void>;
  uploadWorkbook(path: string, bytes: Uint8Array): Promise<void>;
  /** The complete workbook (buildFcWorkbook) — the map is written to its SKUID,NAME sheet. */
  buildWorkbook(run: FcRun, map: FcMapRow[]): Uint8Array;
  sendMail(mail: { to: string; cc?: string; subject: string; html: string; filename: string; content: string }): Promise<{ ok: boolean; error?: string }>;
  paused(): boolean;
}

export interface FcWeeklyOptions {
  trigger: "cron" | "manual";
  /** Yesterday in IST (yesterdayIst()). */
  yesterday: string;
  /** Monday in IST — the cron only starts a new week on Monday; later days retry a week still waiting. */
  isMonday: boolean;
  to?: string;
  cc?: string;
  /** manual only: generate and store, do not mail. */
  noMail?: boolean;
}

export interface FcWeeklyResult {
  asOf: string;
  status: FcSnapshotRecord["status"] | "skipped";
  reason?: string;
  checks?: FcCheck[];
  summary?: Record<string, unknown>;
  changes?: FcWeekChange[];
  filename?: string;
}

const fmt = (n: number) => new Intl.NumberFormat("en-IN").format(n);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const dmy = (iso: string) => iso.split("-").reverse().join("-");

export function fcSummary(run: FcRun) {
  const f = run.excel.forecast;
  return {
    products: f.length,
    addedProducts: f.filter((r) => r.added).length,
    totalMinStock: f.reduce((a, r) => a + (r.minStock === NA ? 0 : r.minStock), 0),
    naProducts: f.filter((r) => r.minStock === NA).length,
    unmappedSkus: run.excel.unmapped.length,
    unmappedUnits3m: run.excel.allInOne3m.filter((r) => r.name === NA).reduce((a, r) => a + r.qty, 0),
    linesPerChannel: Object.fromEntries(run.excel.channels.map((c) => [c.channel, { lines3m: c.lines3m, units3m: c.qty3m, lines30: c.lines30, units30: c.qty30 }])),
    cleanedLookupChanges: [...new Set(run.diffs.filter((d) => d.field === "minStock" || d.field === "missing").map((d) => d.product))].length,
  };
}

export function fcWeeklySubject(asOf: string) {
  return `B-ARM FC Forecast — minimum stock as of ${dmy(asOf)}`;
}

export function fcWeeklyHtml(run: FcRun, checks: FcCheck[], changes: FcWeekChange[], prevAsOf: string | null) {
  const s = fcSummary(run);
  const td = 'style="padding:5px 9px;border:1px solid #e5e7eb"';
  const tdr = 'style="padding:5px 9px;border:1px solid #e5e7eb;text-align:right"';
  const top = [...run.excel.forecast].filter((r) => r.minStock !== NA).sort((a, b) => (b.minStock as number) - (a.minStock as number)).slice(0, 15);
  const cell = (v: number | string | null) => (v === null ? "—" : typeof v === "number" ? fmt(v) : esc(v));
  return `<div style="font-family:Arial,sans-serif;font-size:13px;color:#111827">`
    + `<p>Hi team,</p>`
    + `<p>The B-ARM FC forecast sheet as of <b>${dmy(run.asOf)}</b>: ${esc(run.excel.monthLabels.join(", "))} (${rangeLabel(run.windows.months[0])} to ${rangeLabel(run.windows.months[2])}) and the last 30 days (${rangeLabel(run.windows.last30)}). `
    + `Minimum stock = MAX(ROUND(MAX(peak month, last 30 days) × 1.5, 0), 5), with the SKU lookup exactly as the manual sheet. The attached workbook has every sheet of the manual file (raw tabs, ALL IN ONE, pivots, FORECAST SHEET) plus UNMAPPED SKUS, CHECKS and EXCEL VS CLEANED.</p>`
    + `<p><b>${fmt(s.products)}</b> products · total minimum stock <b>${fmt(s.totalMinStock)}</b> units · #N/A SKUs <b>${fmt(s.unmappedSkus)}</b> (${fmt(s.unmappedUnits3m)} units in the 3 months)</p>`
    + `<p style="margin:12px 0 4px;font-weight:bold">Data checks</p><table style="border-collapse:collapse">`
    + checks.map((c) => `<tr><td ${td}>${c.ok ? "✅" : c.blocking ? "❌" : "⚠️"}</td><td ${td}>${esc(c.name)}</td><td ${td} style="padding:5px 9px;border:1px solid #e5e7eb;color:#6b7280">${esc(c.detail)}</td></tr>`).join("")
    + `</table>`
    + `<p style="margin:12px 0 4px;font-weight:bold">Sales read per channel</p><table style="border-collapse:collapse"><tr style="background:#eef2ff"><th ${td}>Channel</th><th ${tdr}>Units, 3 months</th><th ${tdr}>Units, last 30 days</th></tr>`
    + run.excel.channels.map((c) => `<tr><td ${td}>${esc(FC_CHANNEL_LABEL[c.channel])}</td><td ${tdr}>${fmt(c.qty3m)}</td><td ${tdr}>${fmt(c.qty30)}</td></tr>`).join("")
    + `</table>`
    + (prevAsOf
      ? `<p style="margin:12px 0 4px;font-weight:bold">Changed since ${dmy(prevAsOf)} (${fmt(changes.length)} products)</p>`
        + (changes.length ? `<table style="border-collapse:collapse"><tr style="background:#eef2ff"><th ${td}>Product</th><th ${tdr}>Before</th><th ${tdr}>Now</th><th ${tdr}>Change</th></tr>`
          + changes.slice(0, 25).map((c) => `<tr><td ${td}>${esc(c.product)}</td><td ${tdr}>${cell(c.before)}</td><td ${tdr}>${cell(c.after)}</td><td ${tdr}>${c.diff === null ? "—" : (c.diff > 0 ? "+" : "") + fmt(c.diff)}</td></tr>`).join("")
          + `</table>${changes.length > 25 ? `<p style="color:#6b7280">… and ${changes.length - 25} more.</p>` : ""}` : `<p>No minimum stock changed.</p>`)
      : "")
    + `<p style="margin:12px 0 4px;font-weight:bold">Highest minimum stock</p><table style="border-collapse:collapse"><tr style="background:#eef2ff"><th ${td}>Product</th><th ${tdr}>Peak month</th><th ${tdr}>Last 30 days</th><th ${tdr}>Min stock</th></tr>`
    + top.map((r) => `<tr><td ${td}>${esc(r.product)}</td><td ${tdr}>${cell(r.peak)}</td><td ${tdr}>${fmt(r.last30)}</td><td ${tdr}><b>${cell(r.minStock)}</b></td></tr>`).join("")
    + `</table>`
    + `<p style="color:#6b7280;font-size:12px">Generated by the FC Forecast page's engine (the same numbers as the page and its Download). Map #N/A SKUs on the FC Forecast page; the next run picks them up.</p>`
    + `</div>`;
}

const toBase64 = (bytes: Uint8Array) => (typeof Buffer !== "undefined" ? Buffer.from(bytes).toString("base64") : btoa(String.fromCharCode(...bytes)));

export async function runFcWeekly(deps: FcWeeklyDeps, opt: FcWeeklyOptions): Promise<FcWeeklyResult> {
  // Same ERP cutoff as the page's default as-of date (fcDefaultAsOf): never forecast past what the ERP holds.
  let sourceDays: FcSourceDate[] | undefined;
  try { sourceDays = deps.sourceDates ? await deps.sourceDates() : undefined; } catch { sourceDays = undefined; }
  const asOf = fcWeeklyAsOf(fcDefaultAsOf(opt.yesterday, sourceDays));
  const recipients = opt.to ? `to: ${opt.to}${opt.cc ? ` | cc: ${opt.cc}` : ""}` : "";

  if (opt.trigger === "cron") {
    const prev = await deps.snapshotsFor(asOf);
    if (prev.some((r) => r.status === "sent")) return { asOf, status: "skipped", reason: `already sent for ${asOf}` };
    // A new week starts on Monday; Tuesday to Sunday only retry a week that is still waiting or failed.
    if (!opt.isMonday && !prev.length) return { asOf, status: "skipped", reason: "not Monday, and this week has no waiting run" };
    if (!opt.to) return { asOf, status: "skipped", reason: "no recipient — set the notification email in Settings (B-ARM)" };
  }

  const base = { as_of: asOf, trigger: opt.trigger, recipients } as const;
  let run: FcRun | null = null;
  try {
    const windows = fcWindows(asOf);
    const data = await deps.loadData(asOf, windows.from);
    run = runFcForecast({ asOf, lines: data.lines, map: data.map, products: data.products });
    const v = validateFcData({ asOf, sources: data.sources, lines: data.lines, map: data.map, products: data.products, run });
    const summary = fcSummary(run);
    const row = { ...base, months: run.windows.months, last30: run.windows.last30, checks: v.checks, summary };

    if (!v.ok) {
      const reason = `Not sent — data for ${asOf} is not complete: ${v.problems.join("; ")}. Tries again on the next daily run.`;
      await deps.saveSnapshot({ ...row, status: "waiting", forecast: null, xlsx_storage_path: null, error: reason });
      return { asOf, status: "waiting", reason, checks: v.checks, summary };
    }

    const bytes = deps.buildWorkbook(run, data.map);
    const path = fcSnapshotPath(asOf);
    await deps.uploadWorkbook(path, bytes);
    const forecast = snapshotRows(run);
    const prevSnap = await deps.previousSnapshot(asOf);
    const changes = weekChanges(prevSnap?.forecast ?? null, forecast);
    const filename = fcFileName(asOf);
    const stored = { ...row, forecast, xlsx_storage_path: path };

    if (opt.noMail) {
      await deps.saveSnapshot({ ...stored, status: "generated", error: null });
      return { asOf, status: "generated", checks: v.checks, summary, changes, filename };
    }
    if (!opt.to) throw new Error("No recipient — set the notification email in Settings (B-ARM).");
    if (deps.paused()) {
      await deps.saveSnapshot({ ...stored, status: "paused", error: "Email sending is paused" });
      return { asOf, status: "paused", reason: "Email sending is paused", checks: v.checks, summary, changes, filename };
    }
    const sent = await deps.sendMail({
      to: opt.to, cc: opt.cc, subject: fcWeeklySubject(asOf),
      html: fcWeeklyHtml(run, v.checks, changes, prevSnap?.as_of ?? null), filename, content: toBase64(bytes),
    });
    await deps.saveSnapshot({ ...stored, status: sent.ok ? "sent" : "failed", error: sent.ok ? null : sent.error ?? "send failed" });
    return { asOf, status: sent.ok ? "sent" : "failed", reason: sent.error, checks: v.checks, summary, changes, filename };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await deps.saveSnapshot({ ...base, status: "failed", months: run?.windows.months ?? [], last30: run?.windows.last30 ?? [], checks: [], summary: {}, forecast: null, xlsx_storage_path: null, error })
      .catch(() => {});
    return { asOf, status: "failed", reason: error };
  }
}
