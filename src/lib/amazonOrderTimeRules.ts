// Pure UTC/IST rules for Amazon order timestamps — dependency-free so node --test can run them.
//
// Every report buckets an Amazon order by its IST calendar day. Two sources feed the reports:
//   - the MIS amazon_orders table, whose "purchase-date" has been seen WITHOUT an offset
//     ("2026-10-05 23:10:00") holding IST wall-clock time (verified against the same row's
//     "last-updated-date", see misAdapters.ts), and
//   - the seller's own daily "AM ord" upload (barm_daily_am_orders), whose purchase-date is Amazon's
//     UTC timestamp WITH its offset ("2026-10-05T17:40:00+00:00").
// The MIS reader used to treat every value as IST wall-clock, offset or not: a value that carried
// "+00:00" or "Z" was shifted back 5h30m a second time, moving every order placed 00:00-05:29 IST
// onto the previous day (and, at a week boundary, into the previous week). It also stored the UTC
// calendar date as purchase_date, so "data through" read a day early for late-evening orders.

const IST_OFFSET_MS = 330 * 60_000;

const WITH_OFFSET = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}:?\d{2})$/i;
const NAIVE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/;

/** The UTC instant (ISO string) of an amazon_orders "purchase-date".
 *  - Carries its own offset or "Z" → that instant, exactly.
 *  - No offset → IST wall-clock time (the MIS pipeline's convention).
 *  - A bare date → 00:00 IST that day.
 *  Null when unreadable. */
export function misPurchaseDateToUtcIso(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  let m = WITH_OFFSET.exec(s);
  if (m) {
    const offset = m[3].toUpperCase() === "Z" ? "Z" : m[3].length === 5 ? `${m[3].slice(0, 3)}:${m[3].slice(3)}` : m[3];
    const ms = Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}${offset}`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  m = NAIVE.exec(s);
  if (m) {
    const ms = Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}+05:30`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00+05:30`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

/** IST calendar day ("YYYY-MM-DD") of a UTC instant. A value without an offset is read as UTC — never
 *  as the server's or browser's local time, which differs between Vercel (UTC) and a browser in India
 *  and used to give the two different days for the same order. */
export function istDateOf(utcIso: unknown): string | null {
  const s = String(utcIso ?? "").trim();
  if (!s) return null;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(s);
  const ms = Date.parse(hasZone ? s.replace(" ", "T") : `${s.replace(" ", "T")}${/T|\s/.test(s) ? "" : "T00:00:00"}Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Today's IST date — the default report end date is the IST "yesterday", whatever the server's zone. */
export function istToday(now: Date = new Date()): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function addDaysIso(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
