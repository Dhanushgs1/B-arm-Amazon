// Pure rules for which source the BARM website's sales come from — dependency-free so node --test
// can run them.
//
// The website moved from WooCommerce to Shopify. WooCommerce orders are in barm_online_orders (filled
// outside this app); since 24 Oct 2026 the seller uploads Shopify's daily "Total sales by product"
// export instead, which the Google/Website upload card saves into barm_daily_google_orders with
// invoice keys "SHOPIFY-<date>-<product title>" (barmOfflineOrderRules.ts). The BARM Overview and
// BARM Weekly Sales Report still read only barm_online_orders, so every day after the move read 0.
//
// Rule: the cut-over day is the first day any Shopify file covers. Before it, WooCommerce (history,
// unchanged); from it on, Shopify only — so a day is never counted from both sources.

import { productMatchKey } from "./productNameMatch.ts";

export interface ShopifyLine {
  order_date: string;
  title: string;
  quantity: number;
  /** Shopify "Total sales" for the line (tax-inclusive, after discounts) — price × quantity. */
  sales: number;
}

const num = (v: unknown) => {
  const n = Number(String(v ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

/** barm_daily_google_orders rows that came from a Shopify file, as lines. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function shopifyLinesFrom(rows: any[]): ShopifyLine[] {
  const out: ShopifyLine[] = [];
  for (const r of rows) {
    if (!String(r?.invoice ?? "").startsWith("SHOPIFY-")) continue;
    const order_date = String(r.order_date ?? "").slice(0, 10);
    const quantity = Math.round(num(r.quantity));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(order_date) || quantity <= 0) continue;
    out.push({ order_date, title: String(r.product_name ?? "").trim(), quantity, sales: quantity * num(r.price) });
  }
  return out;
}

/** First day a Shopify file covers, or null when there is none yet. */
export function shopifyCutover(lines: ShopifyLine[]): string | null {
  let min: string | null = null;
  for (const l of lines) if (!min || l.order_date < min) min = l.order_date;
  return min;
}

/** WooCommerce orders before the cut-over (all of them when there is no Shopify data); the count of
 *  WooCommerce orders on/after it, which are left out because Shopify covers those days. */
export function wooBeforeCutover<T extends { order_date: string }>(orders: T[], cutover: string | null): { kept: T[]; droppedAfterCutover: number } {
  if (!cutover) return { kept: orders, droppedAfterCutover: 0 };
  const kept = orders.filter((o) => o.order_date < cutover);
  return { kept, droppedAfterCutover: orders.length - kept.length };
}

/** Shopify product title → the SKU WooCommerce history knew it by (by name, ignoring case/spacing/
 *  punctuation only), so a product's row continues across the cut-over and week-on-week growth
 *  compares like with like. A title matching two different SKUs, or none, keeps the title. */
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
