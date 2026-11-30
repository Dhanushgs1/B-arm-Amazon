-- B-ARM data-quality checks — READ-ONLY (SELECT only). Run in the Supabase SQL editor of the B ARM
-- project. Change the date range in each query as needed. These are the queries behind the
-- 30 Nov 2026 data-quality report.

-- 1. Orders per day: primary (ERP feed) vs fallback (daily upload); orders only the fallback has are
--    the ones the reports add automatically (per order, never twice).
with days as (select g::date as d from generate_series('2026-10-01'::date, '2026-11-30'::date, interval '1 day') g),
am_p as (select distinct "amazon-order-id" id, case when "purchase-date" ~ '(Z|[+-]\d{2}:?\d{2})$' then (("purchase-date")::timestamptz at time zone 'Asia/Kolkata')::date else substr("purchase-date",1,10)::date end d from amazon_orders where substr("purchase-date",1,10) between '2026-09-30' and '2026-11-30'),
am_f as (select distinct order_id id, report_date d from barm_daily_am_orders where report_date between '2026-10-01' and '2026-11-30' and order_id ~ '^\d{3}-\d{7}-\d{7}$'
           and purchase_datetime ~ '(Z|[+-]\d{2}:?\d{2})$' and report_date = ((purchase_datetime)::timestamptz at time zone 'Asia/Kolkata')::date),
fk_p as (select distinct regexp_replace(trim(order_item_id),'^OI:\s*','') id, substr(order_date,1,10)::date d from fk_orders where substr(order_date,1,10) between '2026-10-01' and '2026-11-30' and coalesce(trim(order_item_id),'')<>''),
fk_f as (select distinct regexp_replace(trim(order_item_id),'^OI:\s*','') id, report_date d from barm_daily_fk_orders where report_date between '2026-10-01' and '2026-11-30' and coalesce(trim(order_item_id),'')<>''),
ms_p as (select distinct btrim("Sub Order No") id, case when btrim("Order Date") ~ '^\d{4}-\d{2}-\d{2}' then substr(btrim("Order Date"),1,10)::date end d from meesho_barm_ord),
ms_f as (select distinct btrim(sub_order_no) id, report_date d from barm_daily_ms_barm_orders where report_date between '2026-10-01' and '2026-11-30'),
per as (
  select 'Amazon' mp, days.d, (select count(*) from am_p where am_p.d=days.d) p, (select count(*) from am_f where am_f.d=days.d) f, (select count(*) from am_f where am_f.d=days.d and id not in (select id from am_p)) only_f from days
  union all select 'Flipkart', days.d, (select count(*) from fk_p where fk_p.d=days.d), (select count(*) from fk_f where fk_f.d=days.d), (select count(*) from fk_f where fk_f.d=days.d and id not in (select id from fk_p)) from days
  union all select 'Meesho', days.d, (select count(*) from ms_p where ms_p.d=days.d), (select count(*) from ms_f where ms_f.d=days.d), (select count(*) from ms_f where ms_f.d=days.d and id not in (select id from ms_p where id is not null)) from days)
select mp, count(*) filter (where p>0 and only_f=0) days_ok, count(*) filter (where p=0 and f>0) days_missing_in_erp_filled,
  count(*) filter (where p>0 and only_f>0) days_partly_missing_filled, count(*) filter (where p=0 and f=0) days_no_data,
  string_agg(case when p=0 and f>0 then to_char(d,'DD Mon')||' ('||f||')' end, ', ' order by d) missing_days,
  string_agg(case when p>0 and only_f>0 then to_char(d,'DD Mon')||' (+'||only_f||')' end, ', ' order by d) partly_missing_days,
  sum(only_f) orders_from_fallback
from per group by mp order by mp;

-- 2. ERP load pattern (expected: Friday/Saturday load with data through Thursday).
select 'amazon_orders' t, created_at::date loaded_on, to_char(created_at,'Dy') load_day, count(*) n, max(substr("purchase-date",1,10)) data_through from amazon_orders where created_at >= now() - interval '60 days' group by 1,2,3
union all select 'fk_orders', created_at::date, to_char(created_at,'Dy'), count(*), max(substr(order_date,1,10)) from fk_orders where created_at >= now() - interval '60 days' group by 1,2,3
order by 1, 2;

-- 3. Duplicate records per source (raw rows vs distinct records; the reports de-duplicate these).
select 'fk_orders (lines)' src, count(*) raw_rows, count(distinct regexp_replace(trim(order_item_id),'^OI:\s*','')) distinct_records from fk_orders where substr(order_date,1,7) in ('2026-10','2026-11')
union all select 'fk_returns', count(*), count(distinct coalesce("Return ID",'')||'|'||coalesce("Order Item ID",'')) from fk_returns
union all select 'amazon_seller_flex_return', count(*), count(distinct coalesce("Customer Order ID",'')||'|'||coalesce("Shipment ID",'')||'|'||coalesce("mSKU",'')) from amazon_seller_flex_return
union all select 'meesho_barm_ord', count(*), count(distinct btrim("Sub Order No")) from meesho_barm_ord
union all select 'meesho_barm_return_delivered', count(*), count(distinct "Suborder Number") from meesho_barm_return_delivered
union all select 'amazon_orders Oct-Nov', count(*), count(distinct coalesce("amazon-order-id",'')||'|'||coalesce(sku::text,'')||'|'||coalesce(quantity::text,'')||'|'||coalesce("item-price"::text,'')) from amazon_orders where substr("purchase-date",1,10) between '2026-10-01' and '2026-11-30';

-- 4. Flipkart invoice coverage (months loaded into the ERP MIS input).
select mis_month, count(*) rows, count(*) filter (where btrim("Event Type")='Sale') sale_rows, min("Buyer Invoice Date") first_invoice, max("Buyer Invoice Date") last_invoice
from flipkart_monthly_mis_input group by 1 order by 1 desc limit 6;

-- 5. Shopify completeness: order numbers missing from the live table (Shopify numbers orders consecutively).
with n as (select distinct order_number::int num from barm_shopify_orders_v2 where order_number is not null)
select min(num) first_no, max(num) last_no, count(*) have, max(num)-min(num)+1 expected,
  (select string_agg(g::text, ', ') from generate_series((select min(num) from n),(select max(num) from n)) g where g not in (select num from n)) missing_numbers
from n;
