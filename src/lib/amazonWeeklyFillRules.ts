// Pure rules for filling days the MIS (ERP) amazon_orders feed is missing, from the seller's own
// verified daily "AM ord" uploads (barm_daily_am_orders). Dependency-free so node --test can run them.
//
// The MIS feed is synced by an outside pipeline and has stopped for days at a time (27 Aug 2026 was
// the first gap found). A week that includes such a day read every order on it as zero, so the
// weekly email showed a fake drop. The daily upload is the seller's own Amazon "Last 7 days" order
// export, stored per order with its IST business day.
//
// Rules — conservative on purpose, so nothing is ever counted twice:
//   1. Only a day on which MIS has NO order rows at all is filled. A day MIS covers is never topped
//      up, even if the daily upload has more orders on it (that is reported as a warning instead).
//   2. A daily-upload row is only used when it is verified: a standard Amazon order id
//      (NNN-NNNNNNN-NNNNNNN), a purchase-date carrying its own UTC offset, and that timestamp's IST
//      day equal to the row's stored report_date.
//   3. A daily row whose order id exists anywhere in the MIS rows fetched is dropped — whatever its date.
//   4. Daily rows repeating one order line (same order-item-id, else order id + SKU + quantity + price)
//      count once.

import { istDateOf } from "./amazonOrderTimeRules.ts";

const STANDARD_ORDER_ID = /^\d{3}-\d{7}-\d{7}$/;
const HAS_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})$/i;

/** The shape loadAmazonSkuPeriodData reads (misAdapters.ts's mapped amazon_orders row). */
export interface AmOrderRow {
  amazon_order_id: string;
  order_item_id: string;
  purchase_date: string | null;
  purchase_datetime: string | null;
  order_status: string;
  sku: string;
  product_name: string;
  quantity: number;
  item_price: number;
  /** "mis" or "daily_upload" — which source the row came from. */
  source?: string;
}

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const num = (v: unknown) => {
  const n = Number(String(v ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

/** A barm_daily_am_orders row in the MIS row shape, or null when it fails verification (rule 2). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function verifiedDailyAmOrder(r: any): AmOrderRow | null {
  const raw = (r?.raw && typeof r.raw === "object" ? r.raw : {}) as Record<string, unknown>;
  const orderId = str(r?.order_id ?? raw["amazon-order-id"]);
  if (!STANDARD_ORDER_ID.test(orderId)) return null;
  const ts = str(r?.purchase_datetime ?? raw["purchase-date"]);
  if (!HAS_OFFSET.test(ts)) return null;
  const ms = Date.parse(ts.replace(" ", "T"));
  if (!Number.isFinite(ms)) return null;
  const utcIso = new Date(ms).toISOString();
  const istDay = istDateOf(utcIso);
  const reportDate = str(r?.report_date).slice(0, 10);
  if (!istDay || (reportDate && reportDate !== istDay)) return null;
  return {
    amazon_order_id: orderId,
    order_item_id: str(raw["order-item-id"]),
    purchase_date: istDay,
    purchase_datetime: utcIso,
    order_status: str(r?.order_status ?? raw["order-status"]),
    sku: str(r?.sku ?? raw["sku"]),
    product_name: str(r?.product_name ?? raw["product-name"]),
    quantity: Math.round(num(r?.quantity ?? raw["quantity"])),
    item_price: num(r?.item_price ?? raw["item-price"]),
    source: "daily_upload",
  };
}

function eachDay(start: string, end: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${start}T00:00:00Z`); d.toISOString().slice(0, 10) <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

export interface FillResult {
  /** MIS rows plus the filled-in daily-upload rows. */
  rows: AmOrderRow[];
  /** IST days filled from the daily upload, ascending. */
  filledDays: string[];
  /** IST days in the range with no orders in either source. */
  emptyDays: string[];
  /** Days MIS covers with fewer distinct orders than the daily upload (not filled — rule 1). */
  thinDays: { date: string; misOrders: number; dailyOrders: number }[];
  /** Daily rows dropped because MIS already has that order (rule 3) or the line repeats (rule 4). */
  duplicatesDropped: number;
  /** Daily rows that failed verification (rule 2). */
  unverified: number;
}

/** Rows for [start, end] (IST days): MIS rows as they are, plus verified daily-upload rows for the
 *  days MIS has none. `misRows` must be every MIS row fetched for the range (any status). */
export function fillMissingMisDays(misRows: AmOrderRow[], dailyRows: unknown[], start: string, end: string): FillResult {
  const misOrderIds = new Set(misRows.map((r) => r.amazon_order_id).filter(Boolean));
  const misOrdersByDay = new Map<string, Set<string>>();
  for (const r of misRows) {
    const day = r.purchase_date || istDateOf(r.purchase_datetime);
    if (!day) continue;
    let s = misOrdersByDay.get(day);
    if (!s) { s = new Set(); misOrdersByDay.set(day, s); }
    s.add(r.amazon_order_id);
  }

  let unverified = 0;
  let duplicatesDropped = 0;
  const seenLines = new Set<string>();
  const dailyByDay = new Map<string, AmOrderRow[]>();
  for (const raw of dailyRows) {
    const r = verifiedDailyAmOrder(raw);
    if (!r) { unverified++; continue; }
    if (!r.purchase_date || r.purchase_date < start || r.purchase_date > end) continue;
    if (misOrderIds.has(r.amazon_order_id)) { duplicatesDropped++; continue; }
    const lineKey = r.order_item_id
      ? `${r.amazon_order_id}|${r.order_item_id}`
      : `${r.amazon_order_id}|${r.sku}|${r.quantity}|${r.item_price}`;
    if (seenLines.has(lineKey)) { duplicatesDropped++; continue; }
    seenLines.add(lineKey);
    const list = dailyByDay.get(r.purchase_date) || [];
    list.push(r);
    dailyByDay.set(r.purchase_date, list);
  }

  const rows: AmOrderRow[] = misRows.map((r) => ({ ...r, source: r.source || "mis" }));
  const filledDays: string[] = [];
  const emptyDays: string[] = [];
  const thinDays: FillResult["thinDays"] = [];
  for (const day of eachDay(start, end)) {
    const misCount = misOrdersByDay.get(day)?.size || 0;
    const daily = dailyByDay.get(day) || [];
    if (misCount === 0) {
      if (daily.length) {
        rows.push(...daily);
        filledDays.push(day);
      } else emptyDays.push(day);
    }
  }
  // Rule 1's warning: a covered day where the upload saw clearly more orders than MIS. Rows whose
  // order id MIS already has were dropped above, so compare against every verified daily order id.
  const dailyIdsByDay = new Map<string, Set<string>>();
  for (const raw of dailyRows) {
    const r = verifiedDailyAmOrder(raw);
    if (!r?.purchase_date || r.purchase_date < start || r.purchase_date > end) continue;
    let s = dailyIdsByDay.get(r.purchase_date);
    if (!s) { s = new Set(); dailyIdsByDay.set(r.purchase_date, s); }
    s.add(r.amazon_order_id);
  }
  for (const [day, ids] of [...dailyIdsByDay.entries()].sort()) {
    const misCount = misOrdersByDay.get(day)?.size || 0;
    if (misCount > 0 && misCount < ids.size * 0.9) thinDays.push({ date: day, misOrders: misCount, dailyOrders: ids.size });
  }
  return { rows, filledDays, emptyDays, thinDays, duplicatesDropped, unverified };
}
