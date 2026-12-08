-- 03_rollback.sql: restore the original status from the backup.
update public.barm_daily_ms_barm_orders d
   set order_status = b.order_status
  from public.backup_barm_daily_ms_barm_orders_20261208 b
 where b.id = d.id and d.order_status is distinct from b.order_status;
