-- PROPOSED — NOT APPLIED. B-ARM source tables only (Lkn untouched). Apply only with the owner's approval.
-- Rollback: 01_rollback.sql (restores the exact current trigger functions).
--
-- Why (cross-check vs the seller panels, 1 Dec 2026): the "skip duplicate" BEFORE INSERT triggers key
-- each table on Order ID + SKU and silently DROP every later row for that pair. That:
--   * amazon_orders       — keeps the FIRST status forever: an order loaded as Pending and later
--                           cancelled stays Pending (e.g. 404-2613771-8226766, B-IR-THERMO-WT-1).
--   * amazon_fba_returns  — drops the 2nd/3rd unit of a multi-unit return (each unit has its own
--                           license-plate-number), e.g. 171-4551972-0445945: 3 units, 1 stored.
--   * amazon_returns      — drops a 2nd return line of the same order + SKU and never updates status.
--   * fk_returns          — same as amazon_returns; the app already keeps the latest copy of each
--                           return (flipkartReturnRules.ts), so only identical rows need skipping.
-- fk_orders / meesho_* triggers already skip only fully identical rows — unchanged.
--
-- Rule after this change: one row per REAL line, updated in place when a newer load brings a new
-- status. No report calculation changes: every table still holds one row per line (Amazon) or the
-- load history the app already de-duplicates (Flipkart).

-- 1. amazon_orders: one row per (order, SKU) — Amazon's All Orders report has no order-item ID.
--    * Same upload (the stored row was written by THIS transaction): a 2nd line of the same order + SKU
--      is a genuine separate item, so its units and amounts are ADDED (it used to be dropped).
--    * Newer upload: the row's status and amounts are REPLACED by the newer snapshot (it used to be
--      dropped, so a cancellation never landed). An older file re-uploaded changes nothing.
--    Assumes one upload = one transaction (a bulk insert request); see README.
create or replace function public.barm_add_num(a text, b text) returns text language sql immutable as $f$
  select (coalesce(nullif(btrim(a), '')::numeric, 0) + coalesce(nullif(btrim(b), '')::numeric, 0))::text
$f$;

create or replace function public.prevent_duplicate_order_sku()
returns trigger language plpgsql as $function$
begin
  if not exists (select 1 from amazon_orders where "amazon-order-id" = new."amazon-order-id" and sku = new.sku) then
    return new;
  end if;
  -- same upload: another line of the same order + SKU -> add it
  update amazon_orders o set
    quantity                  = barm_add_num(o.quantity, new.quantity),
    "item-price"              = barm_add_num(o."item-price", new."item-price"),
    "item-tax"                = barm_add_num(o."item-tax", new."item-tax"),
    "shipping-price"          = barm_add_num(o."shipping-price", new."shipping-price"),
    "shipping-tax"            = barm_add_num(o."shipping-tax", new."shipping-tax"),
    "item-promotion-discount" = barm_add_num(o."item-promotion-discount", new."item-promotion-discount"),
    "ship-promotion-discount" = barm_add_num(o."ship-promotion-discount", new."ship-promotion-discount")
  where o."amazon-order-id" = new."amazon-order-id" and o.sku = new.sku
    and o.xmin = pg_current_xact_id()::xid;
  if found then return null; end if;
  -- newer upload: replace with the newer snapshot (an older or identical file changes nothing)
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
    and coalesce(new."last-updated-date", '') >= coalesce(o."last-updated-date", '')
    and (o."order-status", o."item-status", o.quantity, o."item-price", o."last-updated-date")
        is distinct from (new."order-status", new."item-status", new.quantity, new."item-price", new."last-updated-date");
  return null;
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
    -- Blank values never overwrite stored ones; and when Amazon lists one return twice in the same
    -- upload (one copy with the RMA, one blank), the blank copy never overwrites the RMA copy.
    update amazon_returns r set
      "Amazon RMA ID"         = coalesce(nullif(btrim(new."Amazon RMA ID"), ''), r."Amazon RMA ID"),
      "Return request status" = coalesce(nullif(btrim(new."Return request status"), ''), r."Return request status"),
      "Return delivery date"  = coalesce(nullif(btrim(new."Return delivery date"), ''), r."Return delivery date"),
      "Resolution"            = coalesce(nullif(btrim(new."Resolution"), ''), r."Resolution"),
      "Refunded Amount"       = coalesce(nullif(btrim(new."Refunded Amount"), ''), r."Refunded Amount"),
      "Return quantity"       = coalesce(nullif(btrim(new."Return quantity"), ''), r."Return quantity")
    where r."Order ID" = new."Order ID" and r."Merchant SKU" = new."Merchant SKU"
      and barm_id6(r."Order Item ID") = barm_id6(new."Order Item ID")
      and barm_ddmon_date(r."Return request date") is not distinct from barm_ddmon_date(new."Return request date")
      and not (r.xmin = pg_current_xact_id()::xid
               and btrim(coalesce(new."Amazon RMA ID", '')) = '' and btrim(coalesce(r."Amazon RMA ID", '')) <> '');
    return null;
  end if;
  return new;
end;
$function$;

-- 4. fk_returns: skip only a fully identical row (same rule as fk_orders). A newer load of a return
--    is kept; flipkartReturnRules.ts counts each return once, at its latest load.
create or replace function public.prevent_duplicate_fk_returns()
returns trigger language plpgsql as $function$
begin
  if exists (
    select 1 from fk_returns f
    where f."Order ID" = new."Order ID" and f."SKU" = new."SKU"
      and (to_jsonb(f) - 'id' - 'created_at') = (to_jsonb(new) - 'id' - 'created_at')
  ) then
    return null;
  end if;
  return new;
end;
$function$;
