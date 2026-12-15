-- PROPOSED, NOT APPLIED (user: no production change until approved).
-- Database backstop for the Flipkart / Meesho ad uploads. The uploader (combinedAdSpendUpload.ts) now skips
-- whole-row repeats inside a file and replaces each file's date range, so a repeated upload cannot duplicate
-- rows; this index only stops two uploads running at the same moment from inserting the same sheet row twice.
--
-- The key is the WHOLE sheet row (md5 of the original row kept in `raw`, plus its day), NOT the business key:
-- barm_daily_fk_ads legitimately holds same-key pairs (Flipkart's blank-product stub row + the named row,
-- 1-3 Sep 2026) and the reports sum both, so a unique index on date+campaign+ad group+SKU would reject real data.
--
-- Pre-check (run first; must return 0 rows for each table - verified 0 on 15 Dec 2026):
--   select report_date, md5(raw::text), count(*) from public.barm_daily_fk_ads     group by 1,2 having count(*) > 1;
--   select report_date, md5(raw::text), count(*) from public.barm_daily_ms_barm_ads group by 1,2 having count(*) > 1;
-- A violation makes the second concurrent upload's insert fail loudly (23505) instead of silently doubling spend.

alter table public.barm_daily_fk_ads
  add column if not exists row_md5 text generated always as (md5(coalesce(report_date::text, '') || '|' || coalesce(raw::text, ''))) stored;
create unique index if not exists barm_daily_fk_ads_row_md5_uidx on public.barm_daily_fk_ads (row_md5);

alter table public.barm_daily_ms_barm_ads
  add column if not exists row_md5 text generated always as (md5(coalesce(report_date::text, '') || '|' || coalesce(raw::text, ''))) stored;
create unique index if not exists barm_daily_ms_barm_ads_row_md5_uidx on public.barm_daily_ms_barm_ads (row_md5);
