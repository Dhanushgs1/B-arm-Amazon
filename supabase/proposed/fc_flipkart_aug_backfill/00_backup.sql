-- 00_backup.sql (APPLIED 2026-12-08). Only existing row that gets UPDATED is backed up; inserted rows are tagged raw->>'source' for rollback.
create table if not exists public.backup_barm_flipkart_order_report_20261208 as
select r.*, now() as backed_up_at from public.barm_flipkart_order_report r
where r.order_item_id = '338477675417868101';
select count(*) from public.backup_barm_flipkart_order_report_20261208; -- expect 1
