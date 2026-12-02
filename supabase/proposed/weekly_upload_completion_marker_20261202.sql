-- PROPOSED — NOT APPLIED. B-ARM project only (zslujuqitousvywjzqwc). Nothing here touches LKN.
-- Weekly upload completion marker, written by the EXISTING Friday uploader (the Grok bot) as its last step.
-- No cron job, no triggers on the loaded tables, no row-level work: one function call per weekly upload.
-- Rollback: supabase/proposed/weekly_upload_completion_marker_20261202_rollback.sql
--
-- Flow: Grok uploads the weekly files exactly as it does today. When ALL of them succeeded it calls
--   select barm_weekly_complete('<bot secret>', '<files json>', 'grok');
-- with one entry per file: {platform, source_key, table, file_name, period_start, period_end, row_count}.
-- The function (a) records every file's reporting period, (b) validates every required source, (c) completes the
-- batch or fails it atomically. A failed or partial upload leaves the previous completed date in force.
-- Daily uploads have no path here: barm_daily_* tables are rejected by a CHECK and by the function.
--
-- Security: the function is SECURITY DEFINER and callable with the public anon key, but does nothing unless the
-- caller passes the secret stored in Vault as 'weekly_upload_bot_secret' — a DEDICATED secret that authorises only
-- this one function (not the all-purpose INTERNAL_API_SECRET), so it can be given to Grok and rotated alone.

begin;

-- 1. Which tables count as WEEKLY sources and how each reporting DATE is read (used only at close time, as a
--    cross-check that the declared period is backed by rows actually in the table).
create table public.barm_weekly_source_config (
  platform   text not null check (platform in ('amazon','flipkart','meesho')),
  source_key text not null check (source_key in ('orders','returns')),
  table_name text not null,
  date_expr  text not null,
  primary key (platform, source_key, table_name),
  check (table_name !~* '^barm_daily_')
);

-- date_expr values were run read-only against the real tables on 2026-12-02 (orders: IST wall-clock text before
-- 25 Nov and +00:00 timestamps after; returns: "DD-Mon-YY" / "26-Nov-2026" / fk "26 November, 2026"; blanks ignored).
-- Advertising is NOT a weekly source: Flipkart and Meesho ads are loaded daily, Amazon ads are informational.
insert into public.barm_weekly_source_config (platform, source_key, table_name, date_expr) values
  ('amazon',  'orders',  'amazon_orders', $$case when "purchase-date" ~ '([+-][0-9]{2}:?[0-9]{2}|Z)$' then (("purchase-date")::timestamptz at time zone 'Asia/Kolkata')::date else left("purchase-date", 10)::date end$$),
  ('amazon',  'returns', 'amazon_returns', $$case when "Return request date" ~ '^[0-9]{1,2}-[A-Za-z]{3}-[0-9]{4}$' then to_date("Return request date", 'DD-Mon-YYYY') when "Return request date" ~ '^[0-9]{1,2}-[A-Za-z]{3}-[0-9]{2}$' then to_date("Return request date", 'DD-Mon-YY') end$$),
  ('amazon',  'returns', 'amazon_fba_returns', $$("return-date" at time zone 'Asia/Kolkata')::date$$),
  ('amazon',  'returns', 'amazon_seller_flex_return', $$case when "Pick -up date" ~ '^[0-9]{1,2}-[A-Za-z]{3}-[0-9]{4}$' then to_date("Pick -up date", 'DD-Mon-YYYY') when "Pick -up date" ~ '^[0-9]{1,2}-[A-Za-z]{3}-[0-9]{2}$' then to_date("Pick -up date", 'DD-Mon-YY') end$$),
  ('flipkart','orders',  'fk_orders', $$left(order_date, 10)::date$$),
  ('flipkart','returns', 'fk_returns', $$case when "Return Requested Date" ~ '^[0-9]{1,2}-[A-Za-z]{3}-[0-9]{4}$' then to_date("Return Requested Date", 'DD-Mon-YYYY') when "Return Requested Date" ~ '^[0-9]{1,2}-[A-Za-z]{3}-[0-9]{2}$' then to_date("Return Requested Date", 'DD-Mon-YY') when "Return Requested Date" ~ '^[0-9]{1,2} [A-Za-z]+, [0-9]{4}$' then to_date("Return Requested Date", 'DD FMMonth, YYYY') end$$),
  ('meesho',  'orders',  'meesho_barm_ord', $$case when "Order Date" ~ '^[0-9]{4}-' then left("Order Date", 10)::date else (to_date("Order Date" || '-' || extract(year from created_at)::int, 'DD-Mon-YYYY') - case when to_date("Order Date" || '-' || extract(year from created_at)::int, 'DD-Mon-YYYY') > created_at::date then interval '1 year' else interval '0' end)::date end$$),
  ('meesho',  'returns', 'meesho_barm_return_delivered', $$left("Return Created Date", 10)::date$$),
  ('meesho',  'returns', 'meesho_barm_return_intransit', 'created_at::date'),
  ('meesho',  'returns', 'meesho_barm_return_ofd', 'created_at::date');

-- 2. One row per completion attempt: who / when / result / how (audit history).
create table public.barm_weekly_upload_batch (
  batch_id           uuid primary key default gen_random_uuid(),
  reporting_end_date date not null,
  status             text not null check (status in ('complete','failed')),
  completion_kind    text check (completion_kind in ('uploader','manual')),
  attempt            int  not null default 1,
  failure_reason     text,
  opened_by          text,
  created_at         timestamptz not null default now(),
  completed_at       timestamptz,
  manual_reason      text
);
-- Duplicate prevention: a date can complete once.
create unique index barm_weekly_batch_one_complete on public.barm_weekly_upload_batch (reporting_end_date) where status = 'complete';

-- 3. Per batch and file: the ACTUAL reporting period the uploader declared, its row count and the validation result.
create table public.barm_weekly_upload_file (
  batch_id          uuid not null references public.barm_weekly_upload_batch(batch_id) on delete cascade,
  platform          text not null,
  source_key        text not null,
  table_name        text not null,
  file_name         text,
  period_start      date,
  period_end        date,
  row_count         bigint,
  table_min_date    date,           -- cross-check evidence read from the table at close time
  table_max_date    date,
  validation_status text not null check (validation_status in ('pass','fail')),
  validation_detail text,
  primary key (batch_id, platform, source_key, table_name),
  foreign key (platform, source_key, table_name) references public.barm_weekly_source_config (platform, source_key, table_name)
);

-- 4. Manual completion backup: limited to named people. The app has one shared password, so this is a named
--    allow-list checked against the typed name + a logged reason (an audit control, not authentication).
create table public.barm_weekly_allowed_closers (
  closer_name text primary key,
  added_at    timestamptz not null default now()
);

-- 5. Vault secret check. 'weekly_upload_bot_secret' = the uploader; 'internal_api_secret' = the dashboard's server routes.
create or replace function public._barm_weekly_secret_ok(p_secret text, p_name text)
returns boolean language plpgsql security definer set search_path = public as $$
declare v text;
begin
  select decrypted_secret into v from vault.decrypted_secrets where name = p_name;
  return v is not null and p_secret is not null and p_secret = v;
end $$;

-- 6. THE uploader entry point. Atomic: files recorded + validated + batch completed or failed in one transaction.
--    p_files: json array of {platform, source_key, table, file_name, period_start, period_end, row_count}.
--    The reporting end date = the OLDEST period_end among the files (every platform must reach it) unless p_end is
--    given (then it must not exceed that). Never advances for a partial, failed, ambiguous or duplicate upload:
--      * every required source (all orders + returns tables below) must be present in p_files;
--      * its period_end must reach the reporting date; orders files must start no later than the day after the last
--        completed date (no gap); orders files must carry rows;
--      * a returns file with 0 rows is a genuine zero (its period is declared), orders with 0 rows is a failed upload;
--      * cross-check: the orders table itself must hold dates up to the reporting date (declared period backed by data).
create or replace function public.barm_weekly_complete(p_secret text, p_files jsonb, p_by text default 'uploader', p_end date default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c record; f jsonb; v_end date; v_last date; v_batch uuid; v_attempt int; v_ok boolean := true; v_fail text[] := '{}';
  v_ps date; v_pe date; v_rows bigint; v_min date; v_max date; v_status text; v_detail text;
begin
  if not _barm_weekly_secret_ok(p_secret, 'weekly_upload_bot_secret') then raise exception 'not authorised'; end if;
  if jsonb_typeof(p_files) <> 'array' or jsonb_array_length(p_files) = 0 then raise exception 'p_files must be a non-empty json array'; end if;
  if exists (select 1 from jsonb_array_elements(p_files) e where (e ->> 'table') ~* '^barm_daily_') then
    raise exception 'daily-upload tables are never weekly sources';
  end if;
  perform pg_advisory_xact_lock(hashtext('barm_weekly_complete'));  -- one completion at a time (safe retries / double calls)

  -- reporting date = the oldest period_end declared by any file
  select min((e ->> 'period_end')::date) into v_end from jsonb_array_elements(p_files) e;
  if p_end is not null then
    if p_end > v_end then raise exception 'p_end % is after the oldest file period end %', p_end, v_end; end if;
    v_end := p_end;
  end if;

  select batch_id into v_batch from barm_weekly_upload_batch where reporting_end_date = v_end and status = 'complete';
  if found then return jsonb_build_object('status','already_complete','batch_id',v_batch,'reporting_end_date',v_end); end if;  -- duplicate upload
  select max(reporting_end_date) into v_last from barm_weekly_upload_batch where status = 'complete';
  if v_last is not null and v_end <= v_last then
    return jsonb_build_object('status','not_newer','reporting_end_date',v_end,'last_complete',v_last);  -- stale re-run: nothing changes
  end if;

  select coalesce(max(attempt),0) + 1 into v_attempt from barm_weekly_upload_batch where reporting_end_date = v_end;
  insert into barm_weekly_upload_batch (reporting_end_date, status, attempt, opened_by) values (v_end, 'failed', v_attempt, p_by) returning batch_id into v_batch;

  for c in select * from barm_weekly_source_config order by 1, 2, 3 loop
    v_status := 'pass'; v_detail := null; v_ps := null; v_pe := null; v_rows := null; v_min := null; v_max := null;
    select e into f from jsonb_array_elements(p_files) e
      where e ->> 'platform' = c.platform and e ->> 'source_key' = c.source_key and e ->> 'table' = c.table_name limit 1;
    if f is null then
      v_status := 'fail'; v_detail := 'no file reported for this required source';
    else
      begin
        v_ps := (f ->> 'period_start')::date; v_pe := (f ->> 'period_end')::date; v_rows := (f ->> 'row_count')::bigint;
        if v_ps is null or v_pe is null or v_ps > v_pe then v_status := 'fail'; v_detail := 'invalid reporting period';
        elsif v_pe < v_end then v_status := 'fail'; v_detail := format('file period ends %s, before the reporting date %s', v_pe, v_end);
        elsif c.source_key = 'orders' and coalesce(v_rows, 0) = 0 then v_status := 'fail'; v_detail := 'orders file has no rows';
        elsif c.source_key = 'orders' and v_last is not null and v_ps > v_last + 1 then v_status := 'fail'; v_detail := format('gap: file starts %s but the last complete week ended %s', v_ps, v_last);
        elsif c.source_key = 'orders' then
          -- cross-check against the table itself (one aggregate per orders table, at completion time only)
          execute format('select min((%1$s)::date), max((%1$s)::date) from public.%2$I', c.date_expr, c.table_name) into v_min, v_max;
          if v_max is null or v_max < v_end then
            v_status := 'fail'; v_detail := format('declared period reaches %s but the table only holds dates up to %s', v_end, coalesce(v_max::text, 'n/a'));
          end if;
        end if;
      exception when others then
        v_status := 'fail'; v_detail := 'validation error: ' || sqlerrm;
      end;
    end if;
    if v_status = 'fail' then v_ok := false; v_fail := v_fail || (c.platform || '.' || c.source_key || '.' || c.table_name || ': ' || v_detail); end if;
    insert into barm_weekly_upload_file (batch_id, platform, source_key, table_name, file_name, period_start, period_end, row_count, table_min_date, table_max_date, validation_status, validation_detail)
      values (v_batch, c.platform, c.source_key, c.table_name, f ->> 'file_name', v_ps, v_pe, v_rows, v_min, v_max, v_status, v_detail);
  end loop;

  update barm_weekly_upload_batch set
    status = case when v_ok then 'complete' else 'failed' end,
    completion_kind = case when v_ok then 'uploader' end,
    completed_at = case when v_ok then now() end,
    failure_reason = case when v_ok then null else array_to_string(v_fail, '; ') end
  where batch_id = v_batch;

  return jsonb_build_object('status', case when v_ok then 'complete' else 'failed' end, 'batch_id', v_batch,
                            'reporting_end_date', v_end, 'previous_complete_date', v_last, 'failures', to_jsonb(v_fail));
end $$;

-- 7. Restricted manual completion (backup when the uploader could not report). Dashboard server route only
--    (internal secret). Allow-listed name + reason; recorded as completion_kind = 'manual'.
create or replace function public.barm_weekly_manual_complete(p_secret text, p_end date, p_by text, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_last date; v_batch uuid; v_attempt int;
begin
  if not _barm_weekly_secret_ok(p_secret, 'internal_api_secret') then raise exception 'not authorised'; end if;
  if p_by is null or not exists (select 1 from barm_weekly_allowed_closers where lower(closer_name) = lower(p_by)) then
    raise exception 'manual completion is limited to the allowed closers list';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 10 then raise exception 'a reason of at least 10 characters is required'; end if;
  perform pg_advisory_xact_lock(hashtext('barm_weekly_complete'));
  select max(reporting_end_date) into v_last from barm_weekly_upload_batch where status = 'complete';
  if v_last is not null and p_end <= v_last then raise exception 'Reporting end date % must be after the last completed weekly date %', p_end, v_last; end if;
  select coalesce(max(attempt),0) + 1 into v_attempt from barm_weekly_upload_batch where reporting_end_date = p_end;
  insert into barm_weekly_upload_batch (reporting_end_date, status, completion_kind, attempt, opened_by, completed_at, manual_reason)
    values (p_end, 'complete', 'manual', v_attempt, p_by, now(), btrim(p_reason)) returning batch_id into v_batch;
  return jsonb_build_object('status','complete','kind','manual','batch_id',v_batch,'reporting_end_date',p_end);
end $$;

-- 8. What the reports read: the last completed date, plus the latest attempt so a failure is visible.
create or replace view public.barm_weekly_reporting_date_v as
with done as (
  select batch_id, reporting_end_date, completed_at, completion_kind from barm_weekly_upload_batch
  where status = 'complete' order by reporting_end_date desc limit 1
), latest as (
  select reporting_end_date, status, failure_reason from barm_weekly_upload_batch order by created_at desc limit 1
)
select d.reporting_end_date as complete_end_date, d.batch_id as complete_batch_id, d.completed_at, d.completion_kind,
       l.reporting_end_date as latest_attempt_date, l.status as latest_attempt_status, l.failure_reason as latest_failure_reason
from done d left join latest l on true;

-- 9. Access: reports read with the anon key; the only writers are the two secret-checked functions.
alter table public.barm_weekly_source_config   enable row level security;
alter table public.barm_weekly_upload_batch    enable row level security;
alter table public.barm_weekly_upload_file     enable row level security;
alter table public.barm_weekly_allowed_closers enable row level security;
create policy weekly_read_config on public.barm_weekly_source_config for select to anon, authenticated using (true);
create policy weekly_read_batch  on public.barm_weekly_upload_batch  for select to anon, authenticated using (true);
create policy weekly_read_file   on public.barm_weekly_upload_file   for select to anon, authenticated using (true);
-- the allow-list has no read policy: only the definer functions see it.
revoke all on function public._barm_weekly_secret_ok(text, text) from public, anon, authenticated;
revoke all on function public.barm_weekly_complete(text, jsonb, text, date), public.barm_weekly_manual_complete(text, date, text, text) from public;
grant execute on function public.barm_weekly_complete(text, jsonb, text, date), public.barm_weekly_manual_complete(text, date, text, text) to anon, authenticated;
grant select on public.barm_weekly_reporting_date_v to anon, authenticated;

commit;

-- NOT part of this migration (needs approval): the Vault secret  select vault.create_secret('<random>', 'weekly_upload_bot_secret');
-- the allowed closers  insert into barm_weekly_allowed_closers (closer_name) values ('<name>');  and one validated
-- seed call (or a logged manual completion) for the current week — no date is hardcoded in code.
