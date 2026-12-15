// Date-range alignment for the Weekly and Historical reports (user rule, 15 Dec 2026):
// the ERP order data decides the reporting range, and advertising data is used ONLY inside it.
//   - ERP orders reach 10 Dec while the ad uploads reach 13 Dec  -> ad spend / sales / clicks stop at 10 Dec.
//   - ERP reaches 15 Dec                                          -> ads run to 15 Dec.
// Dependency-free so node --test can run it. Nothing here reads a daily ORDER table.

const DAY = /^\d{4}-\d{2}-\d{2}/;
const day = (v: unknown) => String(v ?? "").slice(0, 10);

/** The newest valid ERP order day (YYYY-MM-DD), or null when the ERP has no order in the range. */
export function erpThroughDate(orderDays: readonly unknown[]): string | null {
  let best: string | null = null;
  for (const v of orderDays) {
    const d = day(v);
    if (DAY.test(d) && (best === null || d > best)) best = d;
  }
  return best;
}

/** The last day ads may count: the earlier of the selected end and the ERP's last order day.
 *  null = no ERP data at all, so no advertising day is valid either. */
export function adWindowEnd(selectedEnd: string, erpThrough: string | null): string | null {
  if (!erpThrough) return null;
  return erpThrough < selectedEnd ? erpThrough : selectedEnd;
}

/** Ad rows dated inside [start, end]; a row after the end (e.g. 11–13 Dec when the ERP stops on 10 Dec) is dropped. */
export function clipAdRows<T>(rows: readonly T[], dateOf: (r: T) => unknown, start: string, end: string | null): T[] {
  if (end === null) return [];
  return rows.filter((r) => {
    const d = day(dateOf(r));
    return DAY.test(d) && d >= start && d <= end;
  });
}

/** Days in [start, end] with no ad row at all — the ad file for them was never loaded (flagged, never read as zero spend). */
export function missingAdDays(adDays: readonly unknown[], start: string, end: string | null): string[] {
  if (end === null || end < start) return [];
  const have = new Set(adDays.map(day));
  const out: string[] = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (!have.has(d)) out.push(d);
  }
  return out;
}

const dot = (iso: string) => iso.split("-").reverse().join(".");
const ranges = (days: string[]): string => {
  const out: string[] = [];
  for (let i = 0; i < days.length; ) {
    let j = i;
    while (j + 1 < days.length && Date.parse(`${days[j + 1]}T00:00:00Z`) - Date.parse(`${days[j]}T00:00:00Z`) === 86_400_000) j++;
    out.push(i === j ? dot(days[i]) : `${dot(days[i])}–${dot(days[j])}`);
    i = j + 1;
  }
  return out.join(", ");
};

/** Warning lines for a report's Notes / data-availability block (empty when nothing is cut or missing). */
export function adWindowWarnings(opts: {
  platform: string; selectedEnd: string; erpThrough: string | null; adMaxDay: string | null; missing: string[];
}): string[] {
  const out: string[] = [];
  const { platform, selectedEnd, erpThrough, adMaxDay, missing } = opts;
  if (!erpThrough) {
    out.push(`⚠ ${platform}: no ERP order data in the selected range, so no advertising day is counted.`);
    return out;
  }
  if (erpThrough < selectedEnd && adMaxDay && adMaxDay > erpThrough) {
    out.push(`⚠ ${platform} advertising is counted only through ${dot(erpThrough)} (the last ERP order day); advertising uploaded for ${dot(erpThrough.replace(/\d{2}$/, (d) => String(Number(d) + 1).padStart(2, "0")))} to ${dot(adMaxDay)} is excluded so spend and sales cover the same dates.`);
  }
  if (missing.length) {
    out.push(`⚠ ${platform} advertising has no data for ${ranges(missing)} (inside the ERP period) — those days are not counted and are not read as zero spend.`);
  }
  return out;
}
