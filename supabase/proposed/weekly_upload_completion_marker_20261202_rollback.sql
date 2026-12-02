-- PROPOSED — NOT APPLIED. Rollback for weekly_upload_completion_marker_20261202.sql (B-ARM only).
-- Nothing else depends on these objects except the report end-date resolver (src/lib/historicalEndDate.ts): revert
-- that first or set NEXT_PUBLIC_WEEKLY_END_DATE_PROXY=1. Export the history first if wanted:
--   select * from public.barm_weekly_upload_batch;  select * from public.barm_weekly_upload_file;
-- (also remove the Vault secret if it was created:  delete from vault.secrets where name = 'weekly_upload_bot_secret';)
begin;
drop view     if exists public.barm_weekly_reporting_date_v;
drop function if exists public.barm_weekly_manual_complete(text, date, text, text);
drop function if exists public.barm_weekly_complete(text, jsonb, text, date);
drop function if exists public._barm_weekly_secret_ok(text, text);
drop table    if exists public.barm_weekly_upload_file;
drop table    if exists public.barm_weekly_upload_batch;
drop table    if exists public.barm_weekly_allowed_closers;
drop table    if exists public.barm_weekly_source_config;
commit;
