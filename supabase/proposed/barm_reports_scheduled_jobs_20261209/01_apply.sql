-- PREPARED ONLY — NOT APPLIED. Apply in production only after the owner's go-ahead (9 Dec 2026).
-- Lives outside supabase/migrations on purpose so nothing applies it automatically.
-- Blocks are independent except C, which needs B first. Rollbacks: 02_rollback.sql.

-- ════════════════════════════════════════════════════════════════════════════════════════
-- A. Cron job 11 "daily-ad-spend-report-generate" (0 4 * * *)
--    Its command still holds the literal placeholder '<SUPABASE_EDGE_URL>/generate-ad-spend-report',
--    and every run since 7 Dec fails ("Out of memory" while queueing the bad URL). Job 9
--    (ad-spend-report-catchup, every 30 min) already generates every date whose raw upload is newer
--    than its saved report — it produced 1–7 Dec — so job 11 is redundant. Fixing its URL would
--    start a second generation of the same date next to job 9's 04:00 tick; removing it is safer.
select cron.unschedule('daily-ad-spend-report-generate');

-- ════════════════════════════════════════════════════════════════════════════════════════
-- B. Catch-up could not see a report that died half-way (root cause of stuck job 626).
--    Job 626 (report 2026-12-08) started 04:00:09 UTC 9 Dec; the Edge worker stopped with
--    "CPU Time exceeded" at 04:00:35 after writing barm_ad_spend_history but before the workbook
--    (no daily_ad_spend_reports row for 2026-12-08). ad_spend_stale_report_dates counted that history
--    row as "saved", so the date never looked stale again and the job stayed "processing".
--    Fix: only a completed job or a saved workbook counts as saved, and only a pending/processing job
--    touched in the last 50 minutes blocks a retry. Tested read-only on 9 Dec: returns exactly 2026-12-08.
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
        and j.status in ('pending', 'processing')
        and j.updated_at > now() - interval '50 minutes')
  order by s.r desc;
$function$;

-- ════════════════════════════════════════════════════════════════════════════════════════
-- C. Recover job 626 (after B). Marks the dead run failed; the next ad-spend-report-catchup tick
--    (≤30 min) requeues 2026-12-08 on the same row. The generator never sends email
--    (generate-ad-spend-report only sets email_status 'not_sent'; the Ad Spend mail is sent by hand),
--    so this regenerates the workbook only — nothing is re-sent.
update report_generation_jobs
   set status = 'failed',
       error_message = 'Edge worker stopped: CPU Time exceeded at 2026-12-09 04:00:35 UTC; requeued by catch-up',
       updated_at = now()
 where id = 626 and status = 'processing';
-- Check afterwards (within 30 min):
--   select id, status, completed_at from report_generation_jobs where id = 626;
--   select report_date, updated_at from daily_ad_spend_reports where report_date = '2026-12-08';

-- ════════════════════════════════════════════════════════════════════════════════════════
-- D. Duplicate guard for the Monday sheet mails (found in the 6–7 Dec audit).
--    7 Dec: "Send now" request #23 sent the Stock Purchase Sheet at 10:34:41 UTC, and the scheduled
--    slot (16:00 IST = 10:30 UTC, reached by the 10:35 tick) sent it again at 10:35:20 to the same
--    15 recipients. A manual send never marked the slot as done.
--    Guard: the slot counts as sent when a manual request for the same sheet was sent from 60 minutes
--    before the slot onwards. The rest of run_due_sends is unchanged.
create or replace function public.run_due_sends()
 returns text language plpgsql security definer set search_path to 'public'
as $function$
declare
  r record; v_now_local timestamp; v_occ_local timestamp; v_occ_ts timestamptz;
  v_back int; v_target_dow int; v_res text; v_out text := ''; v_manual_id bigint; v_manual_at timestamptz;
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
      v_manual_id := null;
      select id, finished_at into v_manual_id, v_manual_at from public.sheet_send_request
       where sheet_name = r.sheet_name and status = 'sent' and finished_at >= v_occ_ts - interval '60 minutes'
       order by finished_at desc limit 1;
      if v_manual_id is not null then
        update public.send_schedule
           set last_sent_for = v_occ_ts, last_sent_at = v_manual_at,
               last_status = 'skipped: already sent by Send now request #' || v_manual_id
         where sheet_name = r.sheet_name;
        v_out := v_out || r.sheet_name || ': already sent manually; ';
      elsif v_now_local - v_occ_local > interval '24 hours' then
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
