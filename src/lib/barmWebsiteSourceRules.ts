// Pure rules for the website (Shopify) sales lines — dependency-free so node --test can run them.
//
// The website moved from WooCommerce to Shopify. WooCommerce orders are in barm_online_orders (they
// stop on 21 Sep 2026). Shopify orders arrive LIVE through Shopify's webhooks into
// barm_shopify_orders_v2; the dashboard reads them through the read-only database function
// barm_shopify_orders_summary (shopifyOrders.ts) — one row per real order (test orders removed), the
// same source and rules as the Shopify tab and the Overall page (agreed with the seller, 24 Oct 2026):
// order day in India time; cancelled orders left out; Sales = order total (incl. tax and shipping).
//
// Rule (user, 30 Nov 2026): the Website is Shopify ONLY — WooCommerce, the uploaded Shopify "Total
// sales by product" files and the hand-kept order rows (barm_daily_google_orders) are not used.

export interface ShopifyLine {
  order_id: string;
  order_date: string; // India-time order day
  key: string;        // product: title (· variant), as the Shopify tab keys products
  title: string;
  quantity: number;   // units still sold: quantity − refunded quantity
  sales: number;      // this line's share of the order total (by line value)
}

/** The fields of shopifyOrderRules.ts' ShopifyOrder this needs. */
export interface ShopifyOrderLike {
  order_gid: string;
  order_date: string;
  is_cancelled: boolean;
  total: number;
  items: { title: string | null; variant_title: string | null; sku: string | null; quantity: number; refunded_quantity: number | null; price: number | null; line_total: number | null }[];
}

/** Shopify orders as per-product lines. Cancelled orders are left out (as Sales on the Shopify tab).
 *  Each order's total (incl. tax and shipping) is shared across its lines by line value, so the lines
 *  add up to exactly the Shopify tab's Sales for the same orders. Units = quantity − refunded. */
export function shopifyLinesFromOrders(orders: ShopifyOrderLike[]): ShopifyLine[] {
  const out: ShopifyLine[] = [];
  for (const o of orders) {
    if (o.is_cancelled || !o.order_date) continue;
    const items = o.items.length ? o.items : [];
    const value = (i: ShopifyOrderLike["items"][number]) => Math.max(0, i.line_total ?? (i.price ?? 0) * i.quantity);
    const totalValue = items.reduce((t, i) => t + value(i), 0);
    const totalQty = items.reduce((t, i) => t + Math.max(0, i.quantity), 0);
    items.forEach((i) => {
      const title = (i.title ?? "").trim() || i.sku || "Untitled product";
      const key = i.variant_title ? `${title} · ${i.variant_title}` : title;
      const share = totalValue > 0 ? value(i) / totalValue : totalQty > 0 ? Math.max(0, i.quantity) / totalQty : 1 / items.length;
      out.push({
        order_id: `shopify:${o.order_gid}`,
        order_date: o.order_date.slice(0, 10),
        key,
        title: key,
        quantity: Math.max(0, i.quantity - (i.refunded_quantity ?? 0)),
        sales: o.total * share,
      });
    });
  }
  return out;
}

/** Shopify numbers real orders consecutively (#1011, #1012, …), so a number missing between two
 *  orders the feed has is an order the feed never received. Returns each missing number with the
 *  dates of its neighbours (its own date lies between them), oldest first. `orders` = real orders
 *  only (test orders excluded). */
export function shopifyOrderNumberGaps(orders: readonly { order_number: number; order_date: string }[]): { number: number; after: string; before: string }[] {
  const byNo = [...new Map(orders.filter((o) => Number.isInteger(o.order_number)).map((o) => [o.order_number, o.order_date])).entries()].sort((a, b) => a[0] - b[0]);
  const gaps: { number: number; after: string; before: string }[] = [];
  for (let i = 1; i < byNo.length; i++) {
    const [prevNo, prevDate] = byNo[i - 1], [no, date] = byNo[i];
    for (let n = prevNo + 1; n < no; n++) gaps.push({ number: n, after: prevDate, before: date });
  }
  return gaps;
}
