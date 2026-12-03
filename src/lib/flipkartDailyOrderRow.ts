// Pure mapping for the daily Flipkart upload rows (no I/O, so it can be unit tested directly).
const tag = (v: unknown) => String(v ?? "").trim().replace(/^(OI|OD|SKU):\s*/i, "").trim();

/** A barm_daily_fk_orders row in the shape flipkartSkuPeriodData.ts reads off an fk_orders row.
 *  created_at is the load stamp (dedupeFkOrderLines keeps each line's latest load). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function dailyFkOrderRow(r: any) {
  const raw = (r.raw as Record<string, unknown>) || {};
  return {
    order_item_id: tag(r.order_item_id),
    order_id: tag(r.order_id),
    order_date: r.report_date ? String(r.report_date).slice(0, 10) : null,
    order_item_status: String(r.order_status ?? "").trim(),
    sku: tag(r.sku),
    fsn: tag(r.fsn),
    product_title: String(r.product_name ?? "").trim(),
    quantity: Math.round(Number(r.quantity) || 0),
    created_at: r.created_at ?? null,
    raw,
  };
}

