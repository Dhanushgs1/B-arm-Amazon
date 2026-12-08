-- FC Forecast: read Meesho sales from before the daily table starts out of meesho_barm_ord.
--
-- Why: fc_sales_lines reads Meesho only from barm_daily_ms_barm_orders, whose first date is
-- 2026-08-13. The 1-12 Aug sales are already in meesho_barm_ord (MIS orders upload), so they are
-- re-used, not copied. Verified against the Meesho Supplier Panel export for August 2026:
-- 300 non-cancelled lines / 301 units for 1-12 Aug, identical SKU by SKU.
--
-- meesho_barm_ord keeps one row per status change and holds the same date in two spellings
-- ('09-Aug' from the 22 Aug text load, '2026-08-09' from later loads). The latest row per
-- (Sub Order No, order day) is the current status. CANCELLED is excluded, as everywhere else.
--
-- Nothing is copied and no data changes: this only replaces the function body.
-- It only adds rows for days BEFORE the first day in barm_daily_ms_barm_orders, so the two
-- sources can never count the same day twice.
-- Rollback: supabase/proposed/fc_meesho_early_aug/01_rollback.sql
-- APPLIED 2026-12-08 to project zslujuqitousvywjzqwc (B ARM) after user approval; verified.

create or replace function public.fc_sales_lines(p_from date, p_to date)
 returns table(day date, channel text, sku text, title text, units numeric)
 language sql
 stable
as $function$
  with
  am_max as (select max(left("purchase-date", 10))::date d from public.amazon_orders where "fulfillment-channel" = 'Merchant'),
  fk_max as (select max(order_date) d from public.barm_flipkart_order_report),
  ms_first as (select min(report_date) d from public.barm_daily_ms_barm_orders),
  woo_latest as (
    select distinct on (btrim("Order Number"), btrim("SKU")) *
    from public.barm_online_orders
    where btrim(coalesce("Order Number", '')) <> ''
    order by btrim("Order Number"), btrim("SKU"), "created at" desc nulls last
  ),
  woo_dated as (
    select w.*, case when w."Order Date" ~ '^(0[1-9]|[12][0-9]|3[01])-(0[1-9]|1[0-2])-\d{4}'
                     then to_date(left(w."Order Date", 10), 'DD-MM-YYYY') end as order_day
    from woo_latest w
  ),
  -- Meesho days before the daily table starts: latest status per sub-order and day.
  ms_early as (
    select distinct on (o."Sub Order No", od.d) od.d as order_day, o."SKU" as sku, o."Product Name" as title,
           o."Reason for Credit Entry" as status,
           coalesce(nullif(regexp_replace(coalesce(o."Quantity", ''), '[^0-9.]', '', 'g'), '')::numeric, 0) as q
    from public.meesho_barm_ord o
    cross join ms_first
    cross join lateral (
      select case
               when o."Order Date" ~ '^\d{4}-\d\d-\d\d' then left(o."Order Date", 10)::date
               when o."Order Date" ~ '^\d\d-Aug$' then to_date('2026-08-' || left(o."Order Date", 2), 'YYYY-MM-DD')
             end as d
    ) od
    where od.d is not null
      and od.d between p_from and least(p_to, coalesce(ms_first.d, p_to + 1) - 1)
    order by o."Sub Order No", od.d, o.created_at desc, o.id desc
  )
  select left(o."purchase-date", 10)::date, 'amazon', o.sku, o."product-name", coalesce(nullif(o.quantity, '')::numeric, 0)
  from public.amazon_orders o, am_max
  where o."fulfillment-channel" = 'Merchant'
    and coalesce(o."order-status", '') not ilike 'cancel%'
    and o."purchase-date" >= p_from::text
    and o."purchase-date" < (least(p_to, am_max.d) + 1)::text
  union all
  select d.report_date, 'amazon', d.sku, d.product_name, coalesce(d.quantity, 0)
  from public.barm_daily_am_orders d, am_max
  where d.raw->>'fulfillment-channel' = 'Merchant'
    and coalesce(d.order_status, '') not ilike 'cancel%'
    and d.report_date between greatest(p_from, coalesce(am_max.d, p_from - 1) + 1) and p_to
  union all
  select f.order_date, 'flipkart', f.sku, f.product_title, coalesce(f.quantity, 0)
  from public.barm_flipkart_order_report f, fk_max
  where coalesce(f.fulfilment_type, f.raw->>'fulfilment_type', '') <> 'FBF'
    and coalesce(f.order_item_status, f.raw->>'order_item_status', '') not ilike 'cancel%'
    and f.order_date between p_from and least(p_to, fk_max.d)
  union all
  select d.report_date, 'flipkart', d.sku, d.product_name, coalesce(d.quantity, 0)
  from public.barm_daily_fk_orders d, fk_max
  where coalesce(d.raw->>'fulfilment_type', '') <> 'FBF'
    and coalesce(d.order_status, '') not ilike 'cancel%'
    and d.report_date between greatest(p_from, coalesce(fk_max.d, p_from - 1) + 1) and p_to
  union all
  select m.report_date, 'meesho', m.sku, m.product_name, coalesce(m.quantity, 0)
  from public.barm_daily_ms_barm_orders m
  where coalesce(m.order_status, '') not ilike 'cancel%'
    and m.report_date between p_from and p_to
  union all
  select e.order_day, 'meesho', e.sku, e.title, e.q
  from ms_early e
  where coalesce(e.status, '') not ilike 'cancel%'
  union all
  select o.order_date, 'website', it->>'sku', it->>'title',
         greatest(coalesce((it->>'quantity')::numeric, 0) - coalesce((it->>'refunded_quantity')::numeric, 0), 0)
  from public.barm_shopify_orders_summary() o, jsonb_array_elements(coalesce(o.items, '[]'::jsonb)) it
  where not o.is_cancelled
    and o.order_date between p_from and p_to
  union all
  select w.order_day, 'website', btrim(w."SKU"), w."Item Name",
         coalesce(nullif(regexp_replace(coalesce(w."Quantity", ''), '[^0-9.]', '', 'g'), '')::numeric, 1)
  from woo_dated w
  where w.order_day between p_from and p_to
    and lower(btrim(coalesce(w."Order Status", ''))) = 'received'
    and lower(btrim(coalesce(w."Order Total Tax Amount", ''))) <> 'cancelled'
    and lower(btrim(coalesce(w."COD Fee", ''))) <> 'returned'
  union all
  select x.shipment_creation_date, 'sellerflex', x.sku, null::text, x.units::numeric
  from public.barm_sellerflex_shipments x
  where coalesce(x.status, '') not ilike 'cancel%'
    and x.shipment_creation_date between p_from and p_to
$function$;
