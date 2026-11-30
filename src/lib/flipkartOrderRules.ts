// Pure rules for the MIS fk_orders feed, shared by the Flipkart weekly and historical reports and the
// Flipkart Overview. Dependency-free so node --test can run them directly.

/** A "skeleton" order row: no order_item_id (and no status). The MIS fk_orders table holds 2,408
 *  of them, loaded on 17 Jun, 7 Aug and 4 Sep 2026, and every one repeats the order_id + sku of a
 *  complete row — counting them inflated weekly Orders by ~12% (1,265 vs 1,125 for 28 Aug-3 Sep).
 *  A real Flipkart order line always carries its order_item_id. */
export function isFkSkeletonOrderRow(r: { order_item_id?: unknown }): boolean {
  return !String(r.order_item_id ?? "").trim();
}

/** A cancelled line never sold. */
export function isFkCancelled(status: unknown): boolean {
  return String(status ?? "").trim().toUpperCase().startsWith("CANCEL");
}

// How far along its life an order line's status is. A later load of fk_orders carries the same
// order_item_id with a more advanced status (APPROVED -> SHIPPED -> DELIVERED -> RETURNED); the most
// advanced one is the line's current state. Unknown statuses rank 0 and blank ones -1, so a real
// status always wins over a blank.
const STATUS_RANK: [RegExp, number][] = [
  [/^(CANCEL|RETURNED|RETURN_COMPLETED|REPLACED|REPLACEMENT_COMPLETED)/, 7],
  [/^RETURN/, 6], // RETURN_REQUESTED, RETURN_APPROVED, RETURN_IN_TRANSIT …
  [/^DELIVERED/, 5],
  [/^(SHIPPED|PICKUP_COMPLETE|DISPATCHED|IN_TRANSIT|OUT_FOR_DELIVERY)/, 4],
  [/^(READY_TO_DISPATCH|READY_TO_SHIP)/, 3],
  [/^(PACKED|PACKING)/, 2],
  [/^(APPROVED|PENDING|ON_HOLD|CREATED)/, 1],
];

export function fkStatusRank(status: unknown): number {
  const s = String(status ?? "").trim().toUpperCase();
  if (!s) return -1;
  for (const [re, rank] of STATUS_RANK) if (re.test(s)) return rank;
  return 0;
}

// Columns a load of fk_orders may stamp on its rows (the MIS tables are filled outside this app).
const LOAD_STAMP_KEYS = ["created_at", "created at", "updated_at", "inserted_at", "synced_at", "uploaded_at", "loaded_at"];

/** When this row was loaded, as a sortable number, or null when the row carries no load stamp. */
export function fkLoadStamp(r: { raw?: Record<string, unknown> | null } & Record<string, unknown>): number | null {
  const sources = [r, r.raw || {}];
  for (const src of sources) {
    for (const k of LOAD_STAMP_KEYS) {
      const v = (src as Record<string, unknown>)[k];
      if (v === undefined || v === null || String(v).trim() === "") continue;
      // Postgres timestamptz text ("2026-10-12 09:00:00+00") has a bare "+00" offset JavaScript can't read.
      const ms = Date.parse(String(v).trim().replace(" ", "T").replace(/(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?[+-]\d{2})$/, "$1:00"));
      if (Number.isFinite(ms)) return ms;
    }
  }
  return null;
}

// Lifecycle dates a later snapshot fills in — the tie-breaker when two rows share a status rank.
const LIFECYCLE_DATES = ["order_approval_date", "dispatched_date", "order_delivery_date", "order_cancellation_date", "order_return_approval_date"];
const filledDates = (r: Record<string, unknown>) => LIFECYCLE_DATES.filter((k) => String(r[k] ?? "").trim() !== "").length;

export interface FkOrderLine {
  order_item_id?: unknown;
  order_item_status?: unknown;
  quantity?: unknown;
  raw?: Record<string, unknown> | null;
  [k: string]: unknown;
}

export interface FkDedupeStats {
  /** Rows in. */
  input: number;
  /** Rows without an order_item_id. */
  skeletons: number;
  /** Rows dropped because a later load of the same order line replaced them. */
  olderSnapshots: number;
  /** Literal repeats inside one load (same line, status and quantity). */
  exactRepeats: number;
  /** Order lines with several statuses and no load stamp to order them — the most advanced status was kept. */
  unstampedConflicts: number;
  /** Rows out — one entry per real order-line leg. */
  output: number;
}

/**
 * One copy of every Flipkart order line, at its latest valid status.
 *
 * fk_orders holds every load of the order report, so one order_item_id appears once per load with
 * the status it had then. Counting each copy (even de-duplicated on order_item_id + status +
 * quantity, as the reports used to) counts a line once per status it ever passed through.
 *
 * Rules, per order_item_id:
 *  1. Skeleton rows (no order_item_id) are dropped.
 *  2. When the rows carry a load stamp, only the latest load's rows are kept. Inside that load every
 *     distinct (status, quantity) leg is kept — Flipkart exports a partially returned line as two
 *     legs sharing one order_item_id (qty 2 RETURNED + qty 1 DELIVERED), and both are real units.
 *  3. Without a load stamp, the row with the most advanced status (then the most lifecycle dates
 *     filled in) is kept — one row per order line — except a partial return's final legs, whose
 *     quantities add up to no more than the line's full quantity: those are all kept.
 *  4. Literal repeats (same status and quantity) count once.
 */
export function dedupeFkOrderLines<T extends FkOrderLine>(rows: T[]): { rows: T[]; stats: FkDedupeStats } {
  const stats: FkDedupeStats = { input: rows.length, skeletons: 0, olderSnapshots: 0, exactRepeats: 0, unstampedConflicts: 0, output: 0 };
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    if (isFkSkeletonOrderRow(r)) { stats.skeletons++; continue; }
    const id = String(r.order_item_id).trim();
    const g = groups.get(id);
    if (g) g.push(r);
    else groups.set(id, [r]);
  }
  const out: T[] = [];
  for (const group of groups.values()) {
    const stamps = group.map((r) => fkLoadStamp(r));
    const stamped = stamps.some((s) => s !== null);
    let kept: T[];
    if (stamped) {
      const latest = Math.max(...stamps.map((s) => s ?? -Infinity));
      kept = group.filter((_, i) => stamps[i] === latest);
      // A real status in the latest load wins over a blank one sitting in the same load.
      const best = Math.max(...kept.map((r) => fkStatusRank(r.order_item_status)));
      if (best >= 0) kept = kept.filter((r) => fkStatusRank(r.order_item_status) >= 0);
      stats.olderSnapshots += group.length - kept.length;
    } else {
      const distinctStatuses = new Set(group.map((r) => String(r.order_item_status ?? "").trim().toUpperCase()));
      if (distinctStatuses.size > 1) stats.unstampedConflicts++;
      // A partial return without a load stamp: the line's final legs (delivered / returned, each with
      // its own quantity) add up to no more than the line's full quantity seen on an earlier copy —
      // e.g. SHIPPED 3, then RETURNED 2 + DELIVERED 1. Those legs are all real units, so all are kept.
      // Copies of one status history (DELIVERED 1, then RETURNED 1) add up to MORE than the line's
      // quantity, so only the most advanced one is kept.
      const finalLegs = new Map<string, T>();
      for (const r of group) {
        if (fkStatusRank(r.order_item_status) < 5 || isFkCancelled(r.order_item_status)) continue;
        finalLegs.set(`${String(r.order_item_status ?? "").trim().toUpperCase()}|${Number(r.quantity) || 0}`, r);
      }
      const legStatuses = new Set([...finalLegs.values()].map((r) => String(r.order_item_status ?? "").trim().toUpperCase()));
      const legUnits = [...finalLegs.values()].reduce((a, r) => a + (Number(r.quantity) || 0), 0);
      const lineQty = Math.max(...group.map((r) => Number(r.quantity) || 0));
      if (legStatuses.size >= 2 && legUnits <= lineQty) {
        kept = [...finalLegs.values()];
      } else {
        const pick = group.reduce((a, b) => {
          const ra = fkStatusRank(a.order_item_status), rb = fkStatusRank(b.order_item_status);
          if (rb !== ra) return rb > ra ? b : a;
          return filledDates(b) > filledDates(a) ? b : a;
        });
        kept = [pick];
      }
      stats.olderSnapshots += group.length - kept.length;
    }
    const seen = new Set<string>();
    for (const r of kept) {
      const key = `${String(r.order_item_status ?? "").trim().toUpperCase()}|${Number(r.quantity) || 0}`;
      if (seen.has(key)) { stats.exactRepeats++; continue; }
      seen.add(key);
      out.push(r);
    }
  }
  stats.output = out.length;
  return { rows: out, stats };
}

/** The Flipkart order a line belongs to (one order can hold several lines). */
export function fkOrderIdOf(r: { order_id?: unknown; order_item_id?: unknown }): string {
  return String(r.order_id ?? "").trim() || String(r.order_item_id ?? "").trim();
}

/** Average order value: sales divided by distinct orders, both from the SAME non-cancelled,
 *  de-duplicated lines. 0 when there are no orders. */
export function averageOrderValue(sales: number, distinctOrders: number): number {
  return distinctOrders > 0 ? sales / distinctOrders : 0;
}

// ── Days missing from the ERP feed (fk_orders), filled from the daily upload (barm_daily_fk_orders) ──
// Same rule as Amazon (amazonWeeklyFillRules.ts), per ORDER LINE: a daily-upload line is added only
// when fk_orders does not have its order_item_id, so whole missing days AND partly missing days are
// completed, and the copy stops counting as soon as fk_orders receives the line. Production check
// (Oct–Nov 2026): fk_orders had no lines for 27–29 Nov (upload: 151 / 146 / 135 orders); on covered
// days only 5 of 9,310 upload lines were missing from fk_orders, and order dates agreed on all 12,148
// lines found in both.

const stripTag = (v: unknown) => String(v ?? "").trim().replace(/^(OI|OD|SKU):\s*/i, "").trim();

export interface FkFillResult<T> { rows: T[]; filledDays: string[] }

/** fk_orders rows (already mapped: order_item_id, order_date, …) plus daily-upload lines for the days in
 *  [start, end] that fk_orders has none for. `toRow` maps a barm_daily_fk_orders row to the same shape. */
export function fillMissingFkDays<T extends { order_item_id?: unknown; order_date?: unknown }>(
  fkRows: T[],
  dailyRows: Record<string, unknown>[],
  start: string,
  end: string,
  toRow: (d: { order_item_id: string; order_id: string; order_date: string; order_item_status: string; sku: string; quantity: number; created_at: string }) => T
): FkFillResult<T> {
  const fkIds = new Set(fkRows.map((r) => stripTag(r.order_item_id)).filter(Boolean));
  const latest = new Map<string, Record<string, unknown>>();
  for (const d of dailyRows) {
    const id = stripTag(d.order_item_id);
    const day = String(d.report_date ?? "").slice(0, 10);
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < start || day > end) continue;
    if (fkIds.has(id)) continue;
    const prev = latest.get(id);
    if (!prev || String(d.created_at ?? "") > String(prev.created_at ?? "")) latest.set(id, d);
  }
  const added = [...latest.values()].map((d) => toRow({
    order_item_id: stripTag(d.order_item_id),
    order_id: stripTag(d.order_id),
    order_date: String(d.report_date).slice(0, 10),
    order_item_status: String(d.order_status ?? "").trim(),
    sku: stripTag(d.sku),
    quantity: Math.round(Number(d.quantity) || 0),
    created_at: String(d.created_at ?? ""),
  }));
  const filledDays = [...new Set(added.map((r) => String(r.order_date).slice(0, 10)))].sort();
  return { rows: [...fkRows, ...added], filledDays };
}

// ── Actual invoiced sales (flipkart_monthly_mis_input) ──
// The ERP MIS books Flipkart sales as each sale event's Buyer Invoice Amount. fk_orders carries no
// money, so an order line's invoiced value is found by its Flipkart Order ID + SKU in the MIS input.
// Checked on production for October 2026: 5,271 order-line pairs matched; listing value ₹26,93,166 vs
// invoiced ₹20,22,209 for the same lines.

const misSku = (v: unknown) => String(v ?? "").trim().replace(/^"+|"+$/g, "").trim().replace(/^SKU:\s*/i, "");
const misOid = (v: unknown) => String(v ?? "").trim().replace(/^OD:\s*/i, "");
const money = (v: unknown) => {
  const n = Number(String(v ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

export interface FkInvoice { amount: number; units: number }

/** Sale-event invoice amounts keyed by `${orderId}|${sku}` (Return events are not sales). */
export function fkInvoiceIndex(misRows: Record<string, unknown>[]): Map<string, FkInvoice> {
  const out = new Map<string, FkInvoice>();
  for (const r of misRows) {
    if (String(r["Event Type"] ?? "").trim().toLowerCase() !== "sale") continue;
    const key = `${misOid(r["Order ID"])}|${misSku(r["SKU"])}`;
    const cur = out.get(key) || { amount: 0, units: 0 };
    cur.amount += money(r["Buyer Invoice Amount"]);
    cur.units += money(r["Item Quantity"]);
    out.set(key, cur);
  }
  return out;
}

export const fkInvoiceKey = (orderId: unknown, sku: unknown) => `${misOid(orderId)}|${misSku(sku)}`;

/** Days in [start, end] with no Flipkart order line at all in fk_orders. Flipkart sells every day, so
 *  such a day is missing data (not loaded yet, or a gap in the load), never a day of zero sales —
 *  reports list these days in a data-availability warning instead of showing them as ₹0. */
export function fkDaysWithoutData(orderDates: readonly unknown[], start: string, end: string): string[] {
  const have = new Set(orderDates.map((d) => String(d ?? "").slice(0, 10)).filter(Boolean));
  const out: string[] = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (!have.has(d)) out.push(d);
  }
  return out;
}
