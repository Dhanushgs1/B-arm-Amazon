// Pure rules for the Shopify order reconciliation (supabase/functions/shopify-reconcile).
// The webhook is the primary feed; this pass re-reads orders from the Shopify Admin REST API for a
// recent window and writes only the ones the database lacks or holds an older version of. Writing goes
// through public.reconcile_shopify_order -> upsert_shopify_order, which is keyed by order_gid and ignores
// stale updated_at, so running it twice (or alongside the webhook) can never create a duplicate.

export const SHOPIFY_API_VERSION = "2025-10";
export const B_ARM_SHOP = "sjtpux-5d.myshopify.com";
export const DEFAULT_LOOKBACK_DAYS = 3;
export const MAX_LOOKBACK_DAYS = 120;
const FIELDS = ""; // full order JSON: same shape as the orders/updated webhook payload

/** First page URL: every order (any status, including cancelled/closed) updated in [since, until). */
export function ordersUrl(shop: string, sinceIso: string, untilIso: string, version = SHOPIFY_API_VERSION): string {
  const q = new URLSearchParams({ status: "any", limit: "250", updated_at_min: sinceIso, updated_at_max: untilIso, order: "updated_at asc" });
  if (FIELDS) q.set("fields", FIELDS);
  return `https://${shop}/admin/api/${version}/orders.json?${q.toString()}`;
}

/** Next page from Shopify's Link header (cursor pagination), or null on the last page. */
export function nextPageUrl(link: string | null | undefined): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?next"?/);
    if (m) return m[1];
  }
  return null;
}

/** The window to re-read: `days` back from `now` (clamped 1..MAX_LOOKBACK_DAYS), or an explicit range. */
export function reconcileWindow(now: Date, opts: { days?: number; since?: string; until?: string } = {}): { since: string; until: string } {
  const until = opts.until ? new Date(opts.until) : now;
  if (opts.since) {
    const since = new Date(opts.since);
    if (isNaN(since.getTime()) || isNaN(until.getTime()) || since >= until) throw new Error("invalid since/until");
    if ((until.getTime() - since.getTime()) / 86400000 > MAX_LOOKBACK_DAYS) throw new Error(`window longer than ${MAX_LOOKBACK_DAYS} days`);
    return { since: since.toISOString(), until: until.toISOString() };
  }
  const days = Math.min(MAX_LOOKBACK_DAYS, Math.max(1, Math.floor(opts.days ?? DEFAULT_LOOKBACK_DAYS)));
  return { since: new Date(until.getTime() - days * 86400000).toISOString(), until: until.toISOString() };
}

export interface ShopifyOrderLike { admin_graphql_api_id?: string; updated_at?: string; order_number?: number; test?: boolean }
export interface StoredOrder { order_gid: string; order_updated_at: string | null }

/** Which fetched orders need writing: missing from the DB, or newer than the stored copy.
 *  Orders without an id or updated_at are reported, never written (the upsert would refuse them). */
export function planReconcile(fetched: readonly ShopifyOrderLike[], stored: readonly StoredOrder[]): {
  missing: ShopifyOrderLike[]; stale: ShopifyOrderLike[]; current: number; invalid: number;
} {
  const have = new Map(stored.map((s) => [s.order_gid, s.order_updated_at ? Date.parse(s.order_updated_at) : NaN]));
  const seen = new Set<string>();
  const missing: ShopifyOrderLike[] = [], stale: ShopifyOrderLike[] = [];
  let current = 0, invalid = 0;
  for (const o of fetched) {
    const gid = o.admin_graphql_api_id, t = o.updated_at ? Date.parse(o.updated_at) : NaN;
    if (!gid || isNaN(t)) { invalid++; continue; }
    if (seen.has(gid)) continue; // the same order on two pages (updated while paging) is written once
    seen.add(gid);
    if (!have.has(gid)) missing.push(o);
    else if (!(have.get(gid)! >= t)) stale.push(o);
    else current++;
  }
  return { missing, stale, current, invalid };
}
