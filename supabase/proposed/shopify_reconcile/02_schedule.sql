-- PROPOSED — NOT APPLIED. Daily reconciliation run at 02:10 IST (20:40 UTC), before the 09:00 IST report cron.
-- Re-reads the last 3 days of updated orders; the webhook stays the primary feed.
-- Needs: Vault secret 'internal_api_secret'; Edge Function secret SHOPIFY_ADMIN_TOKEN (read_orders).
create or replace function public.shopify_reconcile_tick()
returns void language plpgsql security definer set search_path = public as $$
declare v_secret text;
begin
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'internal_api_secret';
  if v_secret is null then raise exception 'internal_api_secret missing from Vault'; end if;
  perform net.http_post(
    url := 'https://zslujuqitousvywjzqwc.supabase.co/functions/v1/shopify-reconcile',  -- B-ARM project
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-m360-internal', v_secret),
    body := jsonb_build_object('days', 3),
    timeout_milliseconds := 300000);
end; $$;
revoke all on function public.shopify_reconcile_tick() from public, anon, authenticated;
select cron.schedule('shopify-reconcile', '40 20 * * *', 'select public.shopify_reconcile_tick()');
-- Rollback: select cron.unschedule('shopify-reconcile'); drop function public.shopify_reconcile_tick();
-- One-off recovery of the 31 missing orders (after review of a dryRun): POST the function with
--   { "since": "<first gap date>T00:00:00+05:30", "until": "<last gap date>T23:59:59+05:30", "dryRun": true }
-- then the same body without dryRun. Note the window is by updated_at, which is on or after created_at.
