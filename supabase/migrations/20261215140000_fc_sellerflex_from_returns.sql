-- Seller Flex = amazon_seller_flex_return (user decision 15 Dec 2026, approved read-only comparison):
--   one record per Shipment ID + mSKU (never the internal X00 SKU), Units = MAX over the status-history rows,
--   date = EARLIEST valid "Pick -up date"; pairs with no valid pick-up date are left out (counted by the page).
--   Returns are NOT sales: this is the user-approved source and its limits are documented on the FC page.
-- Rollback: supabase/proposed/fc_sellerflex_returns/02_rollback.sql
create or replace function public.fc_sf_return_day(p text)
returns date language sql stable as $f$
  select case
    when btrim(p) ~ '^\d{1,2}-[A-Za-z]{3}-\d{4}$' then to_date(btrim(p), 'DD-Mon-YYYY')
    when btrim(p) ~ '^\d{1,2}-[A-Za-z]{3}-\d{2}$' then to_date(btrim(p), 'DD-Mon-YY')
  end
$f$;

create or replace function public.fc_sales_lines(p_from date, p_to date)
returns table(day date, channel text, sku text, title text, units numeric)
language sql stable security invoker as $$
  with
  fk_lines as (
    select distinct on (btrim(regexp_replace(coalesce(f.order_item_id, ''), '^(OI|OD|SKU):\s*', '', 'i')))
           left(f.order_date, 10)::date as order_day, f.sku, f.product_title, f.quantity, f.order_item_status, f.fulfilment_type
    from public.fk_orders f
    where left(f.order_date, 10) ~ '^\d{4}-\d{2}-\d{2}$'
      and left(f.order_date, 10)::date between p_from and p_to
    order by btrim(regexp_replace(coalesce(f.order_item_id, ''), '^(OI|OD|SKU):\s*', '', 'i')), f.created_at desc nulls last, f.id desc
  ),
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
  sf_pairs as (
    select btrim(r."Shipment ID") as shipment_id, btrim(r."mSKU") as sku,
           max(coalesce(nullif(regexp_replace(coalesce(r."Units", ''), '[^0-9]', '', 'g'), '')::numeric, 0)) as units,
           min(public.fc_sf_return_day(r."Pick -up date")) as day
    from public.amazon_seller_flex_return r
    where btrim(coalesce(r."Shipment ID", '')) <> '' and btrim(coalesce(r."mSKU", '')) <> ''
    group by 1, 2
  ),
  ms_erp as (
    select distinct on (o."Sub Order No", od.d) od.d as order_day, o."SKU" as sku, o."Product Name" as title,
           o."Reason for Credit Entry" as status,
           coalesce(nullif(regexp_replace(coalesce(o."Quantity", ''), '[^0-9.]', '', 'g'), '')::numeric, 0) as q
    from public.meesho_barm_ord o
    cross join lateral (
      select case
               when o."Order Date" ~ '^\d{4}-\d\d-\d\d' then left(o."Order Date", 10)::date
               -- legacy "DD-Mon" rows carry no year: the latest year that is not after the row's load date
               when o."Order Date" ~ '^\d\d-[A-Za-z]{3}$' then
                 case when to_date(o."Order Date" || '-' || extract(year from o.created_at)::int, 'DD-Mon-YYYY') > o.created_at::date
                      then to_date(o."Order Date" || '-' || (extract(year from o.created_at)::int - 1), 'DD-Mon-YYYY')
                      else to_date(o."Order Date" || '-' || extract(year from o.created_at)::int, 'DD-Mon-YYYY') end
             end as d
    ) od
    where od.d is not null and od.d between p_from and p_to
    order by o."Sub Order No", od.d, o.created_at desc, o.id desc
  )
  select left(o."purchase-date", 10)::date, 'amazon', o.sku, o."product-name", coalesce(nullif(o.quantity, '')::numeric, 0)
  from public.amazon_orders o
  where o."fulfillment-channel" = 'Merchant'
    and coalesce(o."order-status", '') not ilike 'cancel%'
    and o."purchase-date" >= p_from::text
    and o."purchase-date" < (p_to + 1)::text
  union all
  select k.order_day, 'flipkart', btrim(regexp_replace(coalesce(k.sku, ''), '^(SKU):\s*', '', 'i')), k.product_title,
         coalesce(nullif(regexp_replace(coalesce(k.quantity, ''), '[^0-9.]', '', 'g'), '')::numeric, 0)
  from fk_lines k
  where coalesce(k.fulfilment_type, '') <> 'FBF'
    and coalesce(k.order_item_status, '') not ilike 'cancel%'
  union all
  select e.order_day, 'meesho', e.sku, e.title, e.q
  from ms_erp e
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
  select s.day, 'sellerflex', s.sku, null::text, s.units
  from sf_pairs s
  where s.day is not null and s.day between p_from and p_to
$$;

-- "Data up to" line: ERP sources only.
create or replace function public.fc_source_dates()
returns table(channel text, source text, max_day date)
language sql stable security invoker as $$
  select 'amazon', 'amazon_orders', (select max(left("purchase-date", 10))::date from public.amazon_orders where "fulfillment-channel" = 'Merchant')
  union all select 'flipkart', 'fk_orders', (select max(left(order_date, 10)::date) from public.fk_orders where left(order_date, 10) ~ '^\d{4}-\d{2}-\d{2}$')
  union all select 'meesho', 'meesho_barm_ord', (select max(left("Order Date", 10)::date) from public.meesho_barm_ord where "Order Date" ~ '^\d{4}-\d\d-\d\d')
  union all select 'website', 'barm_shopify_orders_summary', (select max(order_date) from public.barm_shopify_orders_summary() where not is_cancelled)
  union all select 'sellerflex', 'amazon_seller_flex_return', (select max(public.fc_sf_return_day("Pick -up date")) from public.amazon_seller_flex_return)
$$;
