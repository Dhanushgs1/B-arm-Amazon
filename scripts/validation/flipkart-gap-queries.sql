-- READ-ONLY queries (SELECT only) for the Flipkart ₹27.5L (dashboard, de-duplicated) vs ₹21.3L (ERP MIS)
-- investigation. Run in the Supabase SQL editor of the dashboard's project. Change the dates as needed.

-- 1. How many copies of each order line the feed holds, and over how many statuses.
select count(*) as raw_rows,
       count(distinct order_item_id) as order_lines,
       count(*) filter (where coalesce(trim(order_item_id), '') = '') as skeleton_rows,
       round(count(*)::numeric / nullif(count(distinct order_item_id), 0), 2) as copies_per_line
from fk_orders
where order_date >= '2026-10-01' and order_date < '2026-11-01';

-- 2. Which load stamp the feed carries (decides how "latest status" is chosen). Lists the columns.
select column_name, data_type from information_schema.columns
where table_schema = 'public' and table_name = 'fk_orders' order by ordinal_position;

-- 3. Latest status mix for the month (one row per order line, most advanced status).
with ranked as (
  select order_item_id, order_item_status, quantity::numeric as qty, sku,
         row_number() over (partition by order_item_id order by
           case when upper(order_item_status) ~ '^(CANCEL|RETURNED|RETURN_COMPLETED|REPLACED)' then 7
                when upper(order_item_status) ~ '^RETURN' then 6
                when upper(order_item_status) ~ '^DELIVERED' then 5
                when upper(order_item_status) ~ '^(SHIPPED|PICKUP_COMPLETE|DISPATCHED|IN_TRANSIT)' then 4
                when upper(order_item_status) ~ '^(READY_TO_DISPATCH|READY_TO_SHIP)' then 3
                when upper(order_item_status) ~ '^(PACKED|PACKING)' then 2
                when upper(order_item_status) ~ '^(APPROVED|PENDING|ON_HOLD)' then 1 else 0 end desc) as rn
  from fk_orders
  where order_date >= '2026-10-01' and order_date < '2026-11-01' and coalesce(trim(order_item_id), '') <> ''
)
select upper(order_item_status) as latest_status, count(*) as lines, sum(qty) as units
from ranked where rn = 1 group by 1 order by units desc;

-- 4. Units with no listing price (they add ₹0 to the dashboard's figure).
select f.sku, sum(f.quantity::numeric) as units
from fk_orders f
left join barm_flipkart_listings l on l.seller_sku_id = regexp_replace(f.sku, '^SKU:', '')
where f.order_date >= '2026-10-01' and f.order_date < '2026-11-01' and l.seller_sku_id is null
group by 1 order by 2 desc;
