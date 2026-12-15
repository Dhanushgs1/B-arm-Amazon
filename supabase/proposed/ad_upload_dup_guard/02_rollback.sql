drop index if exists public.barm_daily_fk_ads_row_md5_uidx;
drop index if exists public.barm_daily_ms_barm_ads_row_md5_uidx;
alter table public.barm_daily_fk_ads drop column if exists row_md5;
alter table public.barm_daily_ms_barm_ads drop column if exists row_md5;
