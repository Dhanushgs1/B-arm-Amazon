-- 03_rollback.sql
delete from public.barm_flipkart_order_report where raw->>'source' = 'seller_panel_export_2026-12-08';   -- removes the 2,305 inserted rows only
update public.barm_flipkart_order_report r set order_item_status = b.order_item_status
  from public.backup_barm_flipkart_order_report_20261208 b where b.id = r.id;
