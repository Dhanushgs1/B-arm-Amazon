-- Rollback for 01_reconcile_function.sql
begin;
drop function if exists public.reconcile_shopify_order(jsonb);
commit;
