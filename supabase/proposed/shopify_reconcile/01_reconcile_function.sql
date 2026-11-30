-- PROPOSED — NOT APPLIED. Shopify order reconciliation (B-ARM only). Needs approval before applying.
--
-- Adds public.reconcile_shopify_order(jsonb): the only write path for the shopify-reconcile Edge Function.
-- The order JSON comes from the Shopify Admin REST API (same shape as the orders/* webhook payload), read with
-- the store's own Admin token, so it carries no webhook signature; instead this wrapper:
--   * only accepts a B-ARM order (admin_graphql_api_id + updated_at present),
--   * skips orders the table already holds at the same or a newer updated_at (no rewrite, no duplicate),
--   * writes through public.upsert_shopify_order (keyed by order_gid, advisory-locked, stale-safe),
--   * logs each write to barm_shopify_webhook_log when that table exists, with topic 'reconcile'.
-- Objects created: function public.reconcile_shopify_order(jsonb)
-- Not touched:     upsert_shopify_order, ingest_shopify_webhook, table data/columns
begin;

create or replace function public.reconcile_shopify_order(p_body jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_gid     text := p_body->>'admin_graphql_api_id';
  v_updated timestamptz := nullif(p_body->>'updated_at', '')::timestamptz;
  v_stored  timestamptz;
begin
  if v_gid is null or v_gid not like 'gid://shopify/Order/%' then
    raise exception 'reconcile: payload is not a Shopify order';
  end if;
  if v_updated is null then
    raise exception 'reconcile: % has no updated_at', v_gid;
  end if;
  select order_updated_at into v_stored
    from barm_shopify_orders_v2 where order_gid = v_gid and is_order_primary_row;
  if v_stored is not null and v_stored >= v_updated then
    return 0;  -- already current: nothing written
  end if;
  return public.upsert_shopify_order(p_body, 'reconcile', null, 'sjtpux-5d.myshopify.com', null);
end;
$$;

revoke all on function public.reconcile_shopify_order(jsonb) from public, anon, authenticated;
grant execute on function public.reconcile_shopify_order(jsonb) to service_role;

commit;
