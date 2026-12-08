-- 01_dry_run.sql  (read-only). Expect 13 rows: 5 in Oct (ids 12378,12381,12496,12723,12726), 8 in Nov.
select d.id, d.report_date, d.sub_order_no, d.sku, d.quantity, d.order_status as current_status, 'CANCELLED' as new_status
from public.barm_daily_ms_barm_orders d
where d.order_status = 'READY_TO_SHIP'
  and (select o."Reason for Credit Entry" from public.meesho_barm_ord o
        where o."Sub Order No" = d.sub_order_no
        order by o.created_at desc, o.id desc limit 1) ilike 'cancel%'
order by d.report_date, d.id;
