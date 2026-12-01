-- PROPOSED - NOT APPLIED. B-ARM AMAZON source tables only (Flipkart, Meesho, Website, LKN untouched).
-- Apply only with the owner's approval. Rollback: 01_amazon_rollback.sql.
-- Extracted from supabase/proposed/source_data_fixes/01_line_key_triggers.sql (tested there on temporary tables).
--
-- Why (cross-check vs Seller Central raw files, 13-26 Nov 2026): the BEFORE INSERT "skip duplicate" triggers key on
-- order + SKU and silently drop every later row for that pair, so
--   amazon_orders       keeps the FIRST status forever (Pending lines that Amazon later cancelled),
--   amazon_fba_returns  drops the 2nd/3rd returned unit of an order (each unit has its own license-plate-number),
--   amazon_returns      drops a 2nd return line of the same order + SKU and never updates a status.
-- After this change: one row per REAL line, updated in place when a newer load brings a newer status.
-- Known limit: amazon_orders has no order-item-id column, so two items of ONE sku in ONE order (e.g.
-- 408-2061872-7269903 B-SUTPRAC-PAD-5, 2 items) are one row whose quantity is the total; a re-load of the same file
-- would write one item's quantity. Real fix = store order-item-id (loader change, outside this project).

-- 1. amazon_orders: one row per (order, SKU) as today (the All Orders report has no order-item ID),
--    but a newer load UPDATES that row's status and amounts instead of being dropped.
create or replace function public.prevent_duplicate_order_sku()
returns trigger language plpgsql as $function$
begin
  if exists (select 1 from amazon_orders where "amazon-order-id" = new."amazon-order-id" and sku = new.sku) then
    update amazon_orders o set
      "last-updated-date"       = new."last-updated-date",
      "order-status"            = new."order-status",
      "item-status"             = new."item-status",
      quantity                  = new.quantity,
      "item-price"              = new."item-price",
      "item-tax"                = new."item-tax",
      "shipping-price"          = new."shipping-price",
      "shipping-tax"            = new."shipping-tax",
      "item-promotion-discount" = new."item-promotion-discount",
      "ship-promotion-discount" = new."ship-promotion-discount"
    where o."amazon-order-id" = new."amazon-order-id" and o.sku = new.sku
      -- only a NEWER (or equal) snapshot may overwrite; an old file re-uploaded changes nothing
      and coalesce(new."last-updated-date", '') >= coalesce(o."last-updated-date", '')
      and (o."order-status", o."item-status", o.quantity) is distinct from (new."order-status", new."item-status", new.quantity);
    return null;
  end if;
  return new;
end;
$function$;

-- 2. amazon_fba_returns: one row per returned UNIT (license plate number).
create or replace function public.prevent_duplicate_fba_returns()
returns trigger language plpgsql as $function$
begin
  if exists (
    select 1 from amazon_fba_returns
    where "order-id" = new."order-id" and sku = new.sku
      and coalesce("license-plate-number", '') = coalesce(new."license-plate-number", '')
  ) then
    return null;
  end if;
  return new;
end;
$function$;

-- 3. amazon_returns (seller-fulfilled): one row per return = order + SKU + Order Item ID + return request
--    day. Verified against the seller panel (1 Dec 2026): the Order Item ID is stored without its leading
--    zero, and Excel-rounded ("3.5599E+13") in older loads, so it is compared in that 6-digit form
--    (barm_id6); the RMA ID is blank on most rows and filled later, so it is not part of the key; dates
--    arrive as 26-Nov-26 or 26-Nov-2026 (barm_ddmon_date). Status/dates are updated in place.
create or replace function public.barm_id6(v text) returns text language plpgsql immutable as $f$
declare s text := ltrim(btrim(coalesce(v, '')), '0'); n numeric; e int;
begin
  if s !~ '^[0-9]+(\.[0-9]+)?([eE]\+?[0-9]+)?$' then return s; end if;
  n := s::numeric; if n = 0 then return '0'; end if;
  e := floor(log(n));
  return round(n / power(10::numeric, e - 5))::text || 'e' || e::text;
end $f$;

create or replace function public.barm_ddmon_date(v text) returns date language plpgsql immutable as $f$
begin
  if v ~ '^\d{1,2}-[A-Za-z]{3}-\d{4}' then return to_date(left(v, 11), 'DD-Mon-YYYY'); end if;
  if v ~ '^\d{1,2}-[A-Za-z]{3}-\d{2}' then return to_date(left(v, 9), 'DD-Mon-YY'); end if;
  return null;
exception when others then return null;
end $f$;

create or replace function public.prevent_duplicate_returns()
returns trigger language plpgsql as $function$
begin
  if exists (
    select 1 from amazon_returns
    where "Order ID" = new."Order ID" and "Merchant SKU" = new."Merchant SKU"
      and barm_id6("Order Item ID") = barm_id6(new."Order Item ID")
      and barm_ddmon_date("Return request date") is not distinct from barm_ddmon_date(new."Return request date")
  ) then
    update amazon_returns r set
      "Amazon RMA ID"         = coalesce(nullif(btrim(new."Amazon RMA ID"), ''), r."Amazon RMA ID"),
      "Return request status" = new."Return request status",
      "Return delivery date"  = new."Return delivery date",
      "Resolution"            = new."Resolution",
      "Refunded Amount"       = new."Refunded Amount",
      "Return quantity"       = new."Return quantity"
    where r."Order ID" = new."Order ID" and r."Merchant SKU" = new."Merchant SKU"
      and barm_id6(r."Order Item ID") = barm_id6(new."Order Item ID")
      and barm_ddmon_date(r."Return request date") is not distinct from barm_ddmon_date(new."Return request date");
    return null;
  end if;
  return new;
end;
$function$;

