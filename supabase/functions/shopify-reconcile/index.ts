// supabase/functions/shopify-reconcile/index.ts
// Daily safety net behind the Shopify webhook: re-reads B-ARM orders updated in a recent window from the
// Shopify Admin REST API and writes any the database is missing (or holds an older version of) through
// public.reconcile_shopify_order -> upsert_shopify_order. That upsert is keyed by order_gid and ignores
// older updated_at, so the pass is idempotent and can never create a duplicate order.
//
// Auth:    x-m360-internal: <INTERNAL_API_SECRET> (pg_cron sends it from Vault).
// Secrets: SHOPIFY_ADMIN_TOKEN (Admin API access token, read_orders scope), INTERNAL_API_SECRET.
//          SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided by the platform.
// Body:    { days?: number } | { since: ISO, until?: ISO }, plus dryRun?: boolean (report only, write nothing).
import { createClient } from "npm:@supabase/supabase-js@2.110.8";
import { rejectUnlessInternal } from "../_shared/internalAuth.ts";
import { B_ARM_SHOP, nextPageUrl, ordersUrl, planReconcile, reconcileWindow, type ShopifyOrderLike } from "../_shared/shopifyReconcileRules.ts";

const MAX_PAGES = 200; // 250 orders a page -> 50k orders; far above a 120-day window for this store

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  const denied = await rejectUnlessInternal(req);
  if (denied) return denied;
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const token = Deno.env.get("SHOPIFY_ADMIN_TOKEN");
  if (!token) return json({ error: "SHOPIFY_ADMIN_TOKEN is not configured" }, 503);
  const body = await req.json().catch(() => ({}));
  let win: { since: string; until: string };
  try { win = reconcileWindow(new Date(), body); } catch (e) { return json({ error: String((e as Error).message) }, 400); }
  const dryRun = body.dryRun === true;

  // 1. Read every order (any status) updated in the window, following Link-header pages.
  const fetched: ShopifyOrderLike[] = [];
  let url: string | null = ordersUrl(B_ARM_SHOP, win.since, win.until);
  for (let page = 0; url; page++) {
    if (page >= MAX_PAGES) return json({ error: "too many pages; narrow the window", window: win }, 400);
    let res = await fetch(url, { headers: { "X-Shopify-Access-Token": token, Accept: "application/json" } });
    if (res.status === 429) { // rate limited: wait as told, retry once
      await new Promise((r) => setTimeout(r, Math.min(10, Number(res.headers.get("Retry-After")) || 2) * 1000));
      res = await fetch(url, { headers: { "X-Shopify-Access-Token": token, Accept: "application/json" } });
    }
    if (!res.ok) return json({ error: `Shopify ${res.status}`, detail: (await res.text()).slice(0, 300), window: win }, 502);
    const data = await res.json();
    fetched.push(...(data.orders ?? []));
    url = nextPageUrl(res.headers.get("Link"));
  }

  // 2. Compare with what the database holds (primary row = one per order).
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const gids = [...new Set(fetched.map((o) => o.admin_graphql_api_id).filter(Boolean))] as string[];
  const stored: { order_gid: string; order_updated_at: string | null }[] = [];
  for (let i = 0; i < gids.length; i += 200) {
    const { data, error } = await db.from("barm_shopify_orders_v2").select("order_gid, order_updated_at")
      .eq("is_order_primary_row", true).in("order_gid", gids.slice(i, i + 200));
    if (error) return json({ error: `read barm_shopify_orders_v2: ${error.message}` }, 500);
    stored.push(...(data ?? []));
  }
  const plan = planReconcile(fetched, stored);
  const toWrite = [...plan.missing, ...plan.stale];
  const summary = {
    window: win, dryRun, fetched: fetched.length, alreadyCurrent: plan.current, invalid: plan.invalid,
    missing: plan.missing.map((o) => o.order_number), stale: plan.stale.map((o) => o.order_number),
  };
  if (dryRun || toWrite.length === 0) return json({ ...summary, written: 0 });

  // 3. Write through the idempotent upsert, one order per call (each call is its own transaction).
  let written = 0;
  const failed: { order_number?: number; error: string }[] = [];
  for (const o of toWrite) {
    const { data, error } = await db.rpc("reconcile_shopify_order", { p_body: o });
    if (error) failed.push({ order_number: o.order_number, error: error.message });
    else written += Number(data) > 0 ? 1 : 0;
  }
  return json({ ...summary, written, failed }, failed.length ? 207 : 200);
});
