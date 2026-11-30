// Pure rules for the BARM website's sales sources — dependency-free so node --test can run them.
//
// The website moved from WooCommerce to Shopify. WooCommerce orders are in barm_online_orders (they
// stop on 21 Sep 2026). Shopify orders arrive LIVE through Shopify's webhooks into
// barm_shopify_orders_v2, read through the view barm_shopify_order_lines_live (test orders removed):
// one row per order line, from 17 Sep 2026, updated on every create / update / cancel event.
//
// Rule (user, 30 Nov 2026: "use the live table only"): every WooCommerce order (history) plus every
// live Shopify order. The two stores never share an order number (Woo 29xxx, Shopify #10xx), and both
// took orders on 17–21 Sep, so nothing is dropped and nothing is counted twice. The uploaded Shopify
// "Total sales by product" files (barm_daily_google_orders, invoice SHOPIFY-…) are NOT used.

import { productMatchKey } from "./productNameMatch.ts";

export interface ShopifyLine {
  order_id: string;
  order_date: string; // IST calendar day the order was placed
  sku: string;        // cleaned; "" when Shopify has none
  title: string;
  quantity: number;   // units still sold: quantity − refunded quantity
  sales: number;      // Shopify line total (tax-inclusive, after line discounts, without shipping)
}

const num = (v: unknown) => {
  const n = Number(String(v ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
};
// Shopify SKUs sometimes carry invisible marks (a left-to-right mark was seen on "‎B-VD-PLAS-TPE").
const cleanSku = (v: unknown) => String(v ?? "").replace(/[​-‏‪-‮⁠﻿]/g, "").trim();

/** IST calendar day of a timestamp ("2026-10-12 18:45:00+00" or ISO). */
function istDay(ts: unknown): string | null {
  const s = String(ts ?? "").trim().replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms + 330 * 60_000).toISOString().slice(0, 10) : null;
}

/** Live Shopify order lines that count as sales: not test, not cancelled, not voided, with units left
 *  after refunds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function shopifyLiveLines(rows: any[]): ShopifyLine[] {
  const out: ShopifyLine[] = [];
  for (const r of rows) {
    if (r?.is_test === true) continue;
    if (r?.cancelled_at) continue;
    if (String(r?.financial_status ?? "").toLowerCase() === "voided") continue;
    const order_date = istDay(r?.order_created_at);
    const quantity = Math.max(0, Math.round(num(r?.quantity) - num(r?.refunded_quantity)));
    if (!order_date || quantity <= 0) continue;
    const fullQty = Math.max(1, num(r?.quantity));
    out.push({
      order_id: `shopify:${String(r?.order_gid ?? r?.shopify_order_id ?? "")}`,
      order_date,
      sku: cleanSku(r?.sku),
      title: String(r?.title ?? "").trim(),
      quantity,
      // line_total covers the full quantity; a partly refunded line keeps the share still sold.
      sales: (num(r?.line_total) * quantity) / fullQty,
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
