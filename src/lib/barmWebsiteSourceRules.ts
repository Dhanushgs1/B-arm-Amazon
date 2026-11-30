// Pure rules for the BARM website's sales sources — dependency-free so node --test can run them.
//
// The website moved from WooCommerce to Shopify. WooCommerce orders are in barm_online_orders (they
// stop on 21 Sep 2026). Shopify orders arrive LIVE through Shopify's webhooks into
// barm_shopify_orders_v2; the dashboard reads them through the read-only database function
// barm_shopify_orders_summary (shopifyOrders.ts) — one row per real order (test orders removed), the
// same source and rules as the Shopify tab and the Overall page (agreed with the seller, 24 Oct 2026):
// order day in India time; cancelled orders left out; Sales = order total (incl. tax and shipping).
//
// Rule (user, 30 Nov 2026: "use the live table only"): every WooCommerce order (history) plus every
// live Shopify order. The two stores never share an order number (Woo 29xxx, Shopify #10xx), and both
// took orders on 17–21 Sep, so nothing is dropped and nothing is counted twice. The uploaded Shopify
// "Total sales by product" files and the hand-kept order rows (barm_daily_google_orders) are NOT used.

import { productMatchKey } from "./productNameMatch.ts";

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

/** Shopify product title → the SKU WooCommerce history knew it by (by name, ignoring case/spacing/
 *  punctuation only), for a Shopify line that has no SKU. A title matching two different SKUs, or
 *  none, keeps the title. */
export function skuIndexFromWoo(lines: { sku: string; name: string }[]): (title: string) => string | null {
  const byKey = new Map<string, Set<string>>();
  for (const l of lines) {
    const key = productMatchKey(l.name);
    if (!key || !l.sku) continue;
    const set = byKey.get(key) || new Set<string>();
    set.add(l.sku);
    byKey.set(key, set);
  }
  return (title: string) => {
    const set = byKey.get(productMatchKey(title));
    return set && set.size === 1 ? [...set][0] : null;
  };
}
