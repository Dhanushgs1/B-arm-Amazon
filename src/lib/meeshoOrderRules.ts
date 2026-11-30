// Pure rules for Meesho order status — dependency-free so node --test can run them.
//
// Meesho orders come from two tables that both hold several loads of the same sub-order
// (meesho_barm_ord, loaded from outside the app and often days behind, and the daily upload's
// barm_daily_ms_barm_orders). The reports kept ONE copy per Sub Order No — the most recently LOADED
// one — and dropped it only if that copy's status started with "CANCEL". Two ways that miscounted:
//   1. A stale file loaded late (meesho_barm_ord runs days behind) carries the status the order had
//      BEFORE it was cancelled; because it was loaded last it replaced the cancelled copy, and the
//      cancelled order was counted as a sale.
//   2. created_at values from the two tables were compared as raw strings, which only orders
//      correctly when both use the identical text format.
// A Meesho cancellation is final — a cancelled sub-order is never shipped afterwards — so a
// sub-order cancelled in ANY copy is cancelled; otherwise the latest-loaded copy (by real time) wins.

/** "CANCELLED", "Cancelled", "Customer Cancelled", "SELLER_CANCELLED" … are cancellations. */
export function isMeeshoCancelled(status: unknown): boolean {
  return /CANCEL/i.test(String(status ?? ""));
}

const loadTime = (v: unknown): number => {
  const s = String(v ?? "").trim();
  if (!s) return -Infinity;
  // Postgres writes timestamptz as "2026-10-12 09:00:00+00" — JavaScript cannot read a bare "+00"
  // offset, so it is completed to "+00:00" first.
  const ms = Date.parse(s.replace(" ", "T").replace(/(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?[+-]\d{2})$/, "$1:00"));
  return Number.isFinite(ms) ? ms : -Infinity;
};

export interface MeeshoStatusRow {
  sub_order_no: string;
  order_status: string;
  created_at: string;
}

/** One row per Sub Order No: the latest-loaded copy, marked cancelled when any copy was cancelled. */
export function mergeMeeshoSubOrders<T extends MeeshoStatusRow>(rows: T[]): { rows: T[]; cancelledByOlderCopy: number } {
  const latest = new Map<string, T>();
  const cancelledCopy = new Map<string, T>();
  for (const r of rows) {
    const key = String(r.sub_order_no ?? "").trim();
    if (!key) continue;
    const prev = latest.get(key);
    if (!prev || loadTime(r.created_at) > loadTime(prev.created_at)) latest.set(key, r);
    if (isMeeshoCancelled(r.order_status) && !cancelledCopy.has(key)) cancelledCopy.set(key, r);
  }
  let cancelledByOlderCopy = 0;
  const out: T[] = [];
  for (const [key, row] of latest) {
    const cancelled = cancelledCopy.get(key);
    if (cancelled && !isMeeshoCancelled(row.order_status)) {
      cancelledByOlderCopy++;
      out.push({ ...row, order_status: cancelled.order_status });
    } else out.push(row);
  }
  return { rows: out, cancelledByOlderCopy };
}
