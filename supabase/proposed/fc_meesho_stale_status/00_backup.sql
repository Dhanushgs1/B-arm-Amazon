-- 00_backup.sql  (NOT APPLIED - needs approval). Snapshot of the rows 02_apply would touch.
create table if not exists public.backup_barm_daily_ms_barm_orders_20261208 as
select d.*, now() as backed_up_at
from public.barm_daily_ms_barm_orders d
where d.id in (
  select d2.id from public.barm_daily_ms_barm_orders d2
  where d2.order_status = 'READY_TO_SHIP'
    and (select o."Reason for Credit Entry" from public.meesho_barm_ord o
          where o."Sub Order No" = d2.sub_order_no
          order by o.created_at desc, o.id desc limit 1) ilike 'cancel%'
);
-- expect 13 rows
select count(*) from public.backup_barm_daily_ms_barm_orders_20261208;
