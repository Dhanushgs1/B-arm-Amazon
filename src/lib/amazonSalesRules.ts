// ONE set of Amazon sales rules shared by every B-ARM Amazon report — Overview, Overall, Weekly,
// Monthly and Historical — so they cannot drift apart (audit 1 Dec 2026). Dependency-free so
// node --test can run it directly.
//
//  1. Gross Sales = Amazon's own item-price per order line (it is already the LINE TOTAL, so it is
//     never multiplied by quantity again). A counted line Amazon exported with no price is the only
//     exception: it is ESTIMATED at quantity × listing price and reported separately, never mixed
//     silently into the actual figure.
//  2. Returns = AM + FBA + SellerFlex, every return reported. Only genuine duplicate records are
//     removed, and a line never returns more units than were ordered. No "AM-first" source choice.
//  3. Return Value = what the returned units were worth — Amazon's actual refund when the return
//     row carries one, else the original order line's unit price, else an ESTIMATE at the SKU's
//     average price. The basis of every rupee is kept so reports can show actual vs estimated.
//  4. Net Sales = Gross Sales − Return Value.

// ── dates ───────────────────────────────────────────────────────────────────

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/** "08-May-26" or "08-May-2026" (also "8-May-26") -> "2026-05-08"; null for anything else.
 *  Two-digit years are 20YY. The MIS return tables carry both forms (new uploads use four digits). */
export function parseDDMonYear(v: unknown): string | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/.exec(String(v ?? "").trim());
  if (!m) return null;
  const mm = MONTHS[m[2].toLowerCase()];
  if (!mm) return null;
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return `${year}-${mm}-${m[1].padStart(2, "0")}`;
}

/** A return is capped at the units ordered, counting EARLIER returns of the same order line first. For the cap to
 *  give the same answer whatever date range a report covers, every report reads this many days of return history
 *  before its first day (it only matters for counting; nothing before the range is reported). */
export const RETURNS_LOOKBACK_DAYS = 120;

export function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ── order lines: gross sales ────────────────────────────────────────────────

export interface LineRevenue {
  /** Amazon's item-price (line total) when it is > 0. */
  actual: number;
  /** quantity × listing price for a counted line Amazon exported with no price. */
  estimated: number;
  /** Units of such lines (flagged in the reports). */
  estimatedUnits: number;
}

export function lineRevenue(quantity: number, itemPrice: number, listingUnitPrice: number): LineRevenue {
  const qty = Number(quantity) || 0;
  const price = Number(itemPrice) || 0;
  if (price > 0) return { actual: price, estimated: 0, estimatedUnits: 0 };
  if (qty > 0) return { actual: 0, estimated: qty * (listingUnitPrice > 0 ? listingUnitPrice : 0), estimatedUnits: qty };
  return { actual: 0, estimated: 0, estimatedUnits: 0 };
}

/** Per-SKU average ACTUAL unit price: Σ item-price ÷ Σ quantity over the lines that carry a price. */
export function averageUnitPriceBySku(lines: Iterable<{ sku: string; quantity: number; itemPrice: number }>): Map<string, number> {
  const acc = new Map<string, { amount: number; qty: number }>();
  for (const l of lines) {
    if (!l.sku || !(l.quantity > 0) || !(l.itemPrice > 0)) continue;
    const a = acc.get(l.sku) ?? { amount: 0, qty: 0 };
    a.amount += l.itemPrice;
    a.qty += l.quantity;
    acc.set(l.sku, a);
  }
  const out = new Map<string, number>();
  acc.forEach((a, sku) => out.set(sku, a.amount / a.qty));
  return out;
}

/** Unit price of each order line, "orderId|sku" -> Σ item-price ÷ Σ quantity of its priced lines.
 *  Used to value a return at what the customer actually paid. */
export function orderUnitPriceMap(lines: Iterable<{ orderId: string; sku: string; quantity: number; itemPrice: number }>): Map<string, number> {
  const acc = new Map<string, { amount: number; qty: number }>();
  for (const l of lines) {
    if (!l.orderId || !l.sku || !(l.quantity > 0) || !(l.itemPrice > 0)) continue;
    const k = `${l.orderId}|${l.sku}`;
    const a = acc.get(k) ?? { amount: 0, qty: 0 };
    a.amount += l.itemPrice;
    a.qty += l.quantity;
    acc.set(k, a);
  }
  const out = new Map<string, number>();
  acc.forEach((a, k) => out.set(k, a.amount / a.qty));
  return out;
}

// ── returns ─────────────────────────────────────────────────────────────────

export type ReturnSource = "AM" | "FBA" | "SF";

export interface ReturnRecord {
  source: ReturnSource;
  orderId: string;
  sku: string;
  qty: number;
  /** IST calendar day the return belongs to (AM request date, FBA return-date in IST, SF pick-up date). */
  day: string;
  /** False for courier RTO / undelivered / rejected parcels (still a return, not a customer return). */
  customer: boolean;
  /** AM: Order Item ID, compared on its last 6 digits (older loads lost a leading zero / rounded it). */
  itemId?: string;
  /** AM / SF: Amazon RMA id; may be blank on the first copy of a return and filled on a later one. */
  rmaId?: string;
  /** SF: Shipment ID. */
  shipmentId?: string;
  /** FBA: license plate number (one per returned unit) and the exact return timestamp. */
  lpn?: string;
  returnedAt?: string;
  /** AM: the refund Amazon actually reports for this return, when present. */
  refund?: number;
  /** AM: the order line the return row itself describes. */
  orderAmount?: number;
  orderedQty?: number;
}

export interface RemovedDuplicate { record: ReturnRecord; reason: string }

const tail6 = (s?: string) => String(s ?? "").replace(/\D/g, "").slice(-6);

/** Removes ONLY records that are the same return stored twice:
 *   - SellerFlex: same (Customer Order ID, Shipment ID, mSKU) — the table keeps one copy per re-upload;
 *   - FBA: same order, SKU, license plate and return time (each returned unit has its own plate);
 *   - AM: the same RMA repeated, or a blank-RMA row that mirrors a filled one (same order, SKU, item id,
 *     request day and quantity). Two AM rows with different RMA ids are two returns and both stay.
 *  Genuine separate returns of units of one order line are never merged. */
export function dedupeReturns(records: ReturnRecord[]): { kept: ReturnRecord[]; removed: RemovedDuplicate[] } {
  const kept: ReturnRecord[] = [];
  const removed: RemovedDuplicate[] = [];
  const seen = new Set<string>();
  // AM groups first, so a blank-RMA row can be matched to a filled one that comes later in the list.
  const amGroups = new Map<string, ReturnRecord[]>();
  for (const r of records) {
    if (r.source === "AM") {
      const k = `${r.orderId}|${r.sku}|${tail6(r.itemId)}|${r.day}`;
      const g = amGroups.get(k) ?? [];
      g.push(r);
      amGroups.set(k, g);
    }
  }
  const dropAm = new Set<ReturnRecord>();
  amGroups.forEach((g) => {
    if (g.length < 2) return;
    const filled = g.filter((r) => (r.rmaId ?? "").trim());
    const blank = g.filter((r) => !(r.rmaId ?? "").trim());
    const seenRma = new Set<string>();
    for (const r of filled) {
      const id = (r.rmaId as string).trim();
      if (seenRma.has(id)) { dropAm.add(r); removed.push({ record: r, reason: "same RMA id repeated" }); } else seenRma.add(id);
    }
    const unmatched = filled.filter((r) => !dropAm.has(r)).map((r) => r.qty);
    for (const b of blank) {
      const i = unmatched.indexOf(b.qty);
      if (i >= 0) { unmatched.splice(i, 1); dropAm.add(b); removed.push({ record: b, reason: "blank-RMA copy of a return that also has its RMA id" }); }
    }
    // Several identical blank-RMA rows with no filled twin: the export repeated one record.
    const blankLeft = blank.filter((b) => !dropAm.has(b));
    const seenBlank = new Set<number>();
    for (const b of blankLeft) {
      if (filled.length === 0 && seenBlank.has(b.qty)) { dropAm.add(b); removed.push({ record: b, reason: "identical blank-RMA row repeated" }); } else seenBlank.add(b.qty);
    }
  });
  for (const r of records) {
    if (r.source === "AM") {
      if (dropAm.has(r)) continue;
      kept.push(r);
      continue;
    }
    let key: string | null = null;
    if (r.source === "SF") key = `SF|${r.orderId}|${r.shipmentId ?? ""}|${r.sku}`;
    else if (r.lpn) key = `FBA|${r.orderId}|${r.sku}|${r.lpn}|${r.returnedAt ?? r.day}`;
    if (key && seen.has(key)) { removed.push({ record: r, reason: r.source === "SF" ? "SellerFlex re-upload copy" : "same license plate repeated" }); continue; }
    if (key) seen.add(key);
    kept.push(r);
  }
  return { kept, removed };
}

export interface CappedLine { orderId: string; sku: string; returned: number; ordered: number }

/** Caps counted units per order line at the units ordered (largest of the AM row's own order quantity and
 *  `orderedByLine`, "orderId|sku"). Earlier days fill the allowance first. A line whose ordered quantity is
 *  unknown, or a return with no order id, is never capped. Returns counted units aligned with `records`. */
export function countReturnedUnits(records: ReturnRecord[], orderedByLine: Map<string, number>): { counted: number[]; capped: CappedLine[] } {
  const counted = records.map((r) => Math.max(0, Number(r.qty) || 0));
  const groups = new Map<string, number[]>();
  records.forEach((r, i) => {
    if (!r.orderId || !r.sku) return;
    const k = `${r.orderId}|${r.sku}`;
    const g = groups.get(k) ?? [];
    g.push(i);
    groups.set(k, g);
  });
  const capped: CappedLine[] = [];
  groups.forEach((idx, k) => {
    const ordered = Math.max(orderedByLine.get(k) ?? 0, ...idx.map((i) => records[i].orderedQty ?? 0));
    if (!(ordered > 0)) return;
    const total = idx.reduce((t, i) => t + counted[i], 0);
    if (total <= ordered) return;
    let left = ordered;
    [...idx].sort((a, b) => records[a].day.localeCompare(records[b].day) || a - b).forEach((i) => {
      const take = Math.min(counted[i], left);
      counted[i] = take;
      left -= take;
    });
    capped.push({ orderId: records[idx[0]].orderId, sku: records[idx[0]].sku, returned: total, ordered });
  });
  return { counted, capped };
}

// ── return value ────────────────────────────────────────────────────────────

export type ReturnValueBasis = "refund" | "order_price" | "estimated";

export interface ReturnValue { value: number; basis: ReturnValueBasis }

/** Value of `counted` returned units of one record, best evidence first:
 *   refund       — the refund Amazon reports on the return row (scaled when only part of the row counts);
 *   order_price  — the unit price the customer paid on the original order line (order lines, else the
 *                  return row's own Order Amount ÷ Order quantity);
 *   estimated    — the SKU's average price (`estimateUnitPrice`), flagged as an estimate. */
export function valueReturn(
  r: ReturnRecord,
  counted: number,
  orderUnitPrice: (orderId: string, sku: string) => number | undefined,
  estimateUnitPrice: number,
): ReturnValue {
  if (!(counted > 0)) return { value: 0, basis: "estimated" };
  if ((r.refund ?? 0) > 0 && r.qty > 0) return { value: (r.refund as number) * (counted / r.qty), basis: "refund" };
  const paid = orderUnitPrice(r.orderId, r.sku);
  if (paid !== undefined && paid > 0) return { value: counted * paid, basis: "order_price" };
  if ((r.orderAmount ?? 0) > 0 && (r.orderedQty ?? 0) > 0) return { value: counted * ((r.orderAmount as number) / (r.orderedQty as number)), basis: "order_price" };
  return { value: counted * (estimateUnitPrice > 0 ? estimateUnitPrice : 0), basis: "estimated" };
}

/** Preference for the estimate price of returns that have no evidence of their own: the SKU's average
 *  actual price in another period of the same report, else the listing price. 0 when neither is known. */
export function estimatePrice(opts: { averageActual?: number; listing?: number }): number {
  for (const v of [opts.averageActual, opts.listing]) if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  return 0;
}

/** Net Sales = Gross Sales − Return Value. */
export const netSales = (gross: number, returnValue: number) => gross - returnValue;
