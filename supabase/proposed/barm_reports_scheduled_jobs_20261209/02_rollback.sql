-- Rollback for 01_apply.sql — restores the production definitions read on 9 Dec 2026.

-- A. Recreate cron job 11 exactly as it was (placeholder URL included — it fails as before).
select cron.schedule('daily-ad-spend-report-generate', '0 4 * * *', $cmd$
  with new_job as (
    insert into report_generation_jobs (report_date, report_type, status)
    values ((now() at time zone 'utc')::date - 1, 'ad_spend_daily', 'pending')
    on conflict (report_date, report_type, account_name) do nothing
    returning id, report_date
  )
  select net.http_post(
    url := '<SUPABASE_EDGE_URL>/generate-ad-spend-report',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-m360-internal', (select decrypted_secret from vault.decrypted_secrets where name = 'internal_api_secret')
    ),
    body := jsonb_build_object('job_id', new_job.id, 'report_date', new_job.report_date)
  )
  from new_job;
$cmd$);

-- B. Previous ad_spend_stale_report_dates.
create or replace function public.ad_spend_stale_report_dates(p_days integer default 14)
 returns table(report_date date, raw_uploaded_at timestamp with time zone, saved_at timestamp with time zone)
 language sql stable security definer set search_path to 'public'
as $function$
  with days as (
    select d::date as r
    from generate_series((now() at time zone 'Asia/Kolkata')::date - p_days,
                         (now() at time zone 'Asia/Kolkata')::date - 1,
                         interval '1 day') d
  ), s as (
    select
      r,
      (exists (select 1 from barm_daily_am_ads x where x.report_date = r)
        or exists (select 1 from barm_flipkart_fsn_report x where x.report_date = r)
        or exists (select 1 from barm_daily_ms_barm_ads x where x.report_date = r)) as has_ads,
      greatest(
        (select max(created_at) from barm_daily_am_ads x where x.report_date between r - 6 and r),
        (select max(created_at) from barm_flipkart_fsn_report x where x.report_date between r - 6 and r)
      ) as raw_at,
      greatest(
        (select max(created_at) from barm_ad_spend_history h where h.report_date = r),
        (select max(completed_at) from report_generation_jobs j
          where j.report_date = r and j.report_type = 'ad_spend_daily' and j.status = 'completed'),
        (select max(updated_at) from daily_ad_spend_reports a where a.report_date = r)
      ) as saved
    from days
  )
  select s.r, s.raw_at, s.saved
  from s
  where s.has_ads
    and (s.saved is null or s.raw_at > s.saved)
    and not exists (
      select 1 from report_generation_jobs j
      where j.report_date = s.r and j.report_type = 'ad_spend_daily'
        and j.updated_at > now() - interval '50 minutes')
  order by s.r desc;
$function$;

-- C. Nothing to roll back (job 626 is regenerated in place).

-- D. Previous run_due_sends (no manual-send guard).
create or replace function public.run_due_sends()
 returns text language plpgsql security definer set search_path to 'public'
as $function$
declare
  r record; v_now_local timestamp; v_occ_local timestamp; v_occ_ts timestamptz;
  v_back int; v_target_dow int; v_res text; v_out text := '';
begin
  for r in select * from public.send_schedule where enabled loop
    v_target_dow := array_position(array['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'], r.day_of_week) - 1;
    v_now_local := now() at time zone r.timezone;
    v_occ_local := date_trunc('day', v_now_local) + r.send_time;
    v_back := (extract(dow from v_now_local)::int - v_target_dow + 7) % 7;
    v_occ_local := v_occ_local - make_interval(days => v_back);
    if v_occ_local > v_now_local then v_occ_local := v_occ_local - make_interval(days => 7); end if;
    v_occ_ts := v_occ_local at time zone r.timezone;

    if r.last_sent_for is null then
      update public.send_schedule set last_sent_for = v_occ_ts, last_status = 'seeded (no send)' where sheet_name = r.sheet_name;
      v_out := v_out || r.sheet_name || ': seeded; ';
    elsif r.last_sent_for < v_occ_ts then
      if v_now_local - v_occ_local > interval '24 hours' then
        update public.send_schedule set last_sent_for = v_occ_ts, last_status = 'skipped (older than 24h)' where sheet_name = r.sheet_name;
        v_out := v_out || r.sheet_name || ': skipped stale; ';
      else
        begin
          v_res := case r.sheet_name
                     when 'Stock Purchase Sheet' then public.send_stock_purchase(true)
                     when 'Packaging Sheet'      then public.send_packaging(true)
                     when 'MIS Sheet'            then public.send_mis_sheet(true)
                   end;
          if v_res is null then
            v_out := v_out || r.sheet_name || ': no sender wired; ';
          else
            update public.send_schedule set last_sent_for = v_occ_ts, last_sent_at = now(), last_status = v_res where sheet_name = r.sheet_name;
            v_out := v_out || r.sheet_name || ': ' || v_res || '; ';
          end if;
        exception when others then
          -- not marked done, so the next tick tries again (until 24h after the slot)
          update public.send_schedule set last_status = 'failed: ' || left(sqlerrm, 300) where sheet_name = r.sheet_name;
          v_out := v_out || r.sheet_name || ': failed ' || sqlerrm || '; ';
        end;
      end if;
    else
      v_out := v_out || r.sheet_name || ': up to date; ';
    end if;
  end loop;
  if v_out = '' then v_out := 'nothing enabled'; end if;
  return v_out;
end $function$;
