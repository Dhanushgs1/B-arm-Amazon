-- Validation queries, run AFTER the migration is applied (read-only). Expected values from the approved read-only comparison.
-- 1. Seller Flex units, last 30 days (11 Nov – 10 Dec 2026): expect 54
select coalesce(sum(units), 0) as sf_last30 from public.fc_sales_lines('2026-11-11', '2026-12-10') where channel = 'sellerflex';
-- 2. Seller Flex units per month: expect Sep 42, Oct 60, Nov 51
select to_char(day, 'YYYY-MM') m, sum(units) units from public.fc_sales_lines('2026-09-01', '2026-11-30') where channel = 'sellerflex' group by 1 order by 1;
-- 3. Source line: expect amazon_seller_flex_return, max_day 2026-12-10; no barm_sellerflex_shipments, no barm_daily_*
select * from public.fc_source_dates() order by channel;
-- 4. Pairs and excluded (no valid pick-up date) over the whole table: expect 315 pairs
select count(*) pairs, count(*) filter (where d is null) excluded from (
  select btrim("Shipment ID"), btrim("mSKU"), min(public.fc_sf_return_day("Pick -up date")) d
  from public.amazon_seller_flex_return where btrim(coalesce("Shipment ID",'')) <> '' and btrim(coalesce("mSKU",'')) <> '' group by 1, 2) x;
-- 5. No FC function reads a shipment table or a daily table: expect 0
select count(*) from pg_proc p join pg_namespace s on s.oid = p.pronamespace
where s.nspname = 'public' and p.proname like 'fc\_%' and pg_get_functiondef(p.oid) ~* 'barm_sellerflex_shipments|barm_daily_|barm_flipkart_order_report';
-- 6. Total minimum stock (17,299) and the 23 changed products: run  node scripts/fc-sf-returns-verify.cjs  (uses the page engine on fc_sales_lines)
