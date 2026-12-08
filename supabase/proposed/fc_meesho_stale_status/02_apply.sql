-- 02_apply.sql  (APPLIED 2026-12-08 after approval). Run 00_backup.sql first.
-- Updates status only; no inserts/deletes. Idempotent: 2nd run changes 0 rows.
-- Safe option: keep the date filter to apply only the 5 Oct rows panel-verified; remove it to include Nov (history-only).
update public.barm_daily_ms_barm_orders d
   set order_status = 'CANCELLED'
 where d.order_status = 'READY_TO_SHIP'
   and d.report_date <= date '2026-10-31'   -- remove for Nov rows
   and d.id in (select b.id from public.backup_barm_daily_ms_barm_orders_20261208 b)
   and (select o."Reason for Credit Entry" from public.meesho_barm_ord o
         where o."Sub Order No" = d.sub_order_no
         order by o.created_at desc, o.id desc limit 1) ilike 'cancel%';
-- AS EXECUTED 2026-12-08: (1) ids 12378,12381,12496,12723,12726 (Oct, panel-confirmed); (2) after the Nov panel export was
-- downloaded, 12 Nov ids 12771,12775,12784,12857,12859,13320,13333,13787,14305,14521,14663,15559 (all CANCELLED in the panel).
-- Backup table backup_barm_daily_ms_barm_orders_20261208 holds all 17 original rows. Rollback: 03_rollback.sql.
