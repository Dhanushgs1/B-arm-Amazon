// Pure rules for the MIS fk_returns feed — kept dependency-free so node --test can run them.
//
// fk_returns is filled outside this app and holds every load of Flipkart's Returns report, so the
// same return appears once per load (its status moving from requested to completed). Its date
// columns also arrive in more than one format: "08-May-26" (the only one the reports used to read),
// plus "08-May-2026", "2026-05-08", "2026-05-08 10:15:22", "08/05/2026", "08-05-2026" and Excel
// serial numbers. An unreadable date dropped the return from every report window.

import { fkLoadStamp } from "./flipkartOrderRules.ts";

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const pad = (n: number) => String(n).padStart(2, "0");

function valid(y: number, m: number, d: number): string | null {
  if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null; // 31-Feb etc.
  return `${y}-${pad(m)}-${pad(d)}`;
}

const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

/**
 * A Flipkart Returns report date as "YYYY-MM-DD", or null when unreadable.
 * Accepted (all seen or possible in fk_returns): 08-May-26, 8-May-2026, 08 May 2026, May 08, 2026,
 * 2026-05-08, 2026-05-08 10:15:22, 2026-05-08T10:15:22+05:30, 08/05/2026, 08-05-2026, 08.05.26,
 * and Excel serial numbers (46150). Numeric day/month dates are read day-first (Indian format), the
 * way Flipkart India writes them; a first number above 12 can only be a day, a second above 12 can
 * only be a day too (month-first), so those are read unambiguously.
 */
export function parseFkReturnDate(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return excelSerial(v);
  const s = String(v).trim();
  if (!s) return null;

  // ISO, optionally with a time. A time with an explicit offset is moved to its IST calendar day.
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(s);
  if (m) {
    if (m[7]) {
      const ms = Date.parse(s.replace(" ", "T"));
      if (Number.isFinite(ms)) return new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
    }
    return valid(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  // 08-May-26 / 8-May-2026 / 08 May 2026 / 08-Sept-2026 (optionally followed by a time)
  m = /^(\d{1,2})[-\s/.]([A-Za-z]{3,9})[-\s/.,]+(\d{2}|\d{4})\b/.exec(s);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase().slice(0, m[2].toLowerCase().startsWith("sept") ? 4 : 3)];
    return mon ? valid(fullYear(m[3]), mon, Number(m[1])) : null;
  }
  // May 08, 2026 / May 8 2026
  m = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/.exec(s);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase().slice(0, 3)];
    return mon ? valid(Number(m[3]), mon, Number(m[2])) : null;
  }
  // 08/05/2026, 08-05-2026, 08.05.26 (optionally followed by a time) — day-first
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/.exec(s);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]), y = fullYear(m[3]);
    if (b > 12 && a <= 12) return valid(y, a, b); // only month-first fits
    return valid(y, b, a);
  }
  // Excel serial stored as text
  if (/^\d{5}(\.\d+)?$/.test(s)) return excelSerial(Number(s));
  return null;
}

function excelSerial(n: number): string | null {
  // 1900 date system: serial 25569 = 1970-01-01. Only plausible 2000-2100 serials are read.
  if (!Number.isFinite(n) || n < 36526 || n > 73051) return null;
  return new Date(Math.round((Math.floor(n) - 25569) * 86_400_000)).toISOString().slice(0, 10);
}

export interface FkReturnLine {
  return_id?: unknown;
  order_item_id?: unknown;
  order_id?: unknown;
  sku?: unknown;
  quantity?: unknown;
  return_status?: unknown;
  completion_status?: unknown;
  return_requested_date?: unknown;
  return_approval_date?: unknown;
  completed_date?: unknown;
  raw?: Record<string, unknown> | null;
  [k: string]: unknown;
}

/** A long numeric ID in the 6-significant-digit form Excel saves it as ("1.03352e+24"), whether it
 *  arrives full ("1033522500188845621682176", optional "RI:"/"OI:" prefix) or already rounded
 *  ("1.03352E+24"). Anything else is returned unchanged. */
export function excelId(v: string): string {
  const s = v.replace(/^(RI|OI):/i, "").trim();
  if (/^\d+(\.\d+)?e\+?\d+$/i.test(s) || /^\d{16,}$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n.toExponential(5);
  }
  return s;
}

/** Which return a row is: its Return ID and Order Item ID together; a row with neither falls back to
 *  order id + SKU + requested date, so two different returns are never merged. */
export function fkReturnKey(r: FkReturnLine): string {
  const rid = String(r.return_id ?? "").trim();
  const oi = String(r.order_item_id ?? "").trim();
  const orderId = String(r.order_id ?? "").trim();
  // Most fk_returns loads (May – 21 Nov 2026) were saved through Excel, which turned the 24–26 digit
  // Return ID and 18 digit Order Item ID into 6-significant-digit numbers ("1.03352E+24"), so
  // different returns shared one ID and were merged (5 returns lost in 13–19 Nov). The Order ID
  // ("OD…") was never rounded. So a return is identified by Order ID + SKU + both IDs reduced to
  // that same 6-digit form — a rounded copy and a full-ID copy of one return (later loads) still
  // match, and two returns on different orders never merge.
  if (orderId && (rid || oi)) return `${orderId}|${String(r.sku ?? "").trim()}|${excelId(rid)}|${excelId(oi)}`;
  if (rid || oi) return `${rid}|${oi}`;
  return `~${String(r.order_id ?? "").trim()}|${String(r.sku ?? "").trim()}|${String(r.return_requested_date ?? "").trim()}`;
}

const progress = (r: FkReturnLine) =>
  (String(r.completed_date ?? "").trim() ? 2 : 0) + (String(r.return_approval_date ?? "").trim() ? 1 : 0);

/** One copy of every Flipkart return: the latest load's copy (else the furthest along). */
export function dedupeFkReturns<T extends FkReturnLine>(rows: T[]): { rows: T[]; duplicates: number } {
  const best = new Map<string, { row: T; stamp: number; prog: number }>();
  for (const r of rows) {
    const key = fkReturnKey(r);
    const stamp = fkLoadStamp(r as never) ?? -Infinity;
    const prog = progress(r);
    const prev = best.get(key);
    if (!prev || stamp > prev.stamp || (stamp === prev.stamp && prog > prev.prog)) best.set(key, { row: r, stamp, prog });
  }
  return { rows: [...best.values()].map((b) => b.row), duplicates: rows.length - best.size };
}
