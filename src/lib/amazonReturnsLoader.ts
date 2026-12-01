import { isGenuineAmReturn, isGenuineFbaReturn, isStandardOrderId, isCancelledOrder, istDateOnly } from "@/lib/amazonReportShared";
import { fetchMisAmazonOrdersByIds } from "@/lib/misAdapters";
import { dedupeReturns, countReturnedUnits, orderUnitPriceMap, type ReturnRecord, type RemovedDuplicate, type CappedLine } from "@/lib/amazonSalesRules";

// The ONE place the three Amazon return sources (AM, FBA, SellerFlex) are turned into counted returns, for
// every report - Weekly / Monthly / Overview / Overall (amazonSkuPeriodData.ts) and Historical
// (historicalAnalysisReportExport.ts): same records, same duplicate removal, same cap, same ordered-unit
// source. Rules: amazonSalesRules.ts.

/** The mapped MIS rows (misAdapters.ts) of the three sources as ReturnRecords. `inRange(day)` keeps only
 *  the days the caller reports on. SellerFlex rows with no mSKU or no pick-up date never count. */
export function buildReturnRecords(src: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  am: any[]; fba: any[]; sf: any[];
}, inRange: (day: string) => boolean): ReturnRecord[] {
  const out: ReturnRecord[] = [];
  for (const r of src.am) {
    if (!r.merchant_sku || !r.return_request_date) continue;
    const day = String(r.return_request_date).slice(0, 10);
    if (!inRange(day)) continue;
    out.push({
      source: "AM", orderId: r.order_id || "", sku: r.merchant_sku, qty: r.return_quantity || 0, day, customer: isGenuineAmReturn(r),
      itemId: r.order_item_id || "", rmaId: r.amazon_rma_id || "",
      refund: Number(r.refunded_amount) > 0 ? Number(r.refunded_amount) : undefined,
      orderAmount: Number(r.order_amount) || 0, orderedQty: Number(r.order_quantity) || 0,
    });
  }
  for (const r of src.fba) {
    if (!r.sku || !r.return_date) continue;
    const day = istDateOnly(r.return_date); // IST calendar day - return_date is a timestamptz
    if (!inRange(day)) continue;
    out.push({ source: "FBA", orderId: r.order_id || "", sku: r.sku, qty: r.quantity || 0, day, customer: isGenuineFbaReturn(r), lpn: r.license_plate_number || "", returnedAt: r.return_date });
  }
  for (const r of src.sf) {
    if (!r.msku || !r.pickup_date || !inRange(r.pickup_date)) continue; // pickup_date is already an IST date
    out.push({ source: "SF", orderId: r.customer_order_id || "", sku: r.msku, qty: r.units || 0, day: r.pickup_date, customer: isGenuineAmReturn(r), shipmentId: r.shipment_id || "", rmaId: r.rma_id || "" });
  }
  return out;
}

export interface OrderLineIn { orderId: string; sku: string; quantity: number; itemPrice: number; label?: string }

export interface ResolvedReturns {
  /** Records left after genuine duplicates were removed. */
  records: ReturnRecord[];
  removed: RemovedDuplicate[];
  /** Units counted per record (aligned with `records`) after the ordered-quantity cap. */
  counted: number[];
  capped: CappedLine[];
  /** "orderId|sku" -> unit price the customer paid (window lines + older orders fetched by id). */
  orderUnitPrice: Map<string, number>;
  /** Set when the older orders could not be read; callers print it in their Notes. */
  note: string | null;
}

/** Dedupes, reads the order lines of returned orders that are not among `orderLines` (older orders), and caps
 *  counted units at the ordered quantity. `orderLines` are the caller's counted (non-cancelled, standard-id)
 *  order lines; the function adds the older ones to the price map but never changes the caller's array. */
export async function resolveReturns(all: ReturnRecord[], orderLines: OrderLineIn[], isReportedDay: (day: string) => boolean): Promise<ResolvedReturns> {
  const { kept, removed } = dedupeReturns(all);
  const lines: OrderLineIn[] = [...orderLines];
  const known = new Set(lines.map((l) => `${l.orderId}|${l.sku}`));
  // Only orders that have a return inside the reported days need their lines (price + ordered units); earlier
  // returns of the same order still count towards the cap but need nothing of their own.
  const reportedOrders = new Set(kept.filter((r) => isReportedDay(r.day)).map((r) => `${r.orderId}|${r.sku}`));
  const missing = [...new Set(kept.filter((r) => r.orderId && reportedOrders.has(`${r.orderId}|${r.sku}`) && !known.has(`${r.orderId}|${r.sku}`)).map((r) => r.orderId))];
  let note: string | null = null;
  if (missing.length) {
    try {
      const older = await fetchMisAmazonOrdersByIds(missing);
      for (const r of older) {
        if (!r.sku || isCancelledOrder(r) || !isStandardOrderId(r.amazon_order_id)) continue;
        lines.push({ orderId: r.amazon_order_id, sku: r.sku, quantity: r.quantity || 0, itemPrice: r.item_price || 0 });
      }
    } catch (e) {
      note = `WARNING: the order lines of ${missing.length} older order(s) with returns could not be read (${e instanceof Error ? e.message : String(e)}); those returns are valued from the return row itself or estimated.`;
    }
  }
  const orderedByLine = new Map<string, number>();
  for (const l of lines) {
    if (!l.orderId) continue;
    const k = `${l.orderId}|${l.sku}`;
    orderedByLine.set(k, (orderedByLine.get(k) || 0) + (l.quantity || 0));
  }
  const { counted, capped } = countReturnedUnits(kept, orderedByLine);
  return { records: kept, removed, counted, capped, orderUnitPrice: orderUnitPriceMap(lines), note };
}
