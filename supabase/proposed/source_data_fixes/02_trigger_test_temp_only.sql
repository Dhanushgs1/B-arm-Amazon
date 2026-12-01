-- TEST ONLY: temporary tables + pg_temp copies of the proposed functions; each "upload" is its own
-- transaction (commit between them). Touches no real table.
create temp table t_amazon_orders ("amazon-order-id" text, sku text, "purchase-date" text, "last-updated-date" text, "order-status" text, "item-status" text, quantity text, "item-price" text, "item-tax" text, "shipping-price" text, "shipping-tax" text, "item-promotion-discount" text, "ship-promotion-discount" text);
create temp table t_amazon_fba_returns ("order-id" text, sku text, "license-plate-number" text, quantity text);
create temp table t_amazon_returns ("Order ID" text, "Merchant SKU" text, "Order Item ID" text, "Amazon RMA ID" text, "Return request date" text, "Return request status" text, "Return delivery date" text, "Resolution" text, "Refunded Amount" text, "Return quantity" text);
create temp table t_fk_returns (id serial, "Order ID" text, "SKU" text, "Return Status" text, created_at timestamptz default now());
-- PROPOSED — NOT APPLIED. B-ARM source tables only (Lkn untouched). Apply only with the owner's approval.
-- Rollback: 01_rollback.sql (restores the exact current trigger functions).
--
-- Why (cross-check vs the seller panels, 1 Dec 2026): the "skip duplicate" BEFORE INSERT triggers key
-- each table on Order ID + SKU and silently DROP every later row for that pair. That:
--   * t_amazon_orders       — keeps the FIRST status forever: an order loaded as Pending and later
--                           cancelled stays Pending (e.g. 404-2613771-8226766, B-IR-THERMO-WT-1).
--   * t_amazon_fba_returns  — drops the 2nd/3rd unit of a multi-unit return (each unit has its own
--                           license-plate-number), e.g. 171-4551972-0445945: 3 units, 1 stored.
--   * t_amazon_returns      — drops a 2nd return line of the same order + SKU and never updates status.
--   * t_fk_returns          — same as t_amazon_returns; the app already keeps the latest copy of each
--                           return (flipkartReturnRules.ts), so only identical rows need skipping.
-- fk_orders / meesho_* triggers already skip only fully identical rows — unchanged.
--
-- Rule after this change: one row per REAL line, updated in place when a newer load brings a new
-- status. No report calculation changes: every table still holds one row per line (Amazon) or the
-- load history the app already de-duplicates (Flipkart).

-- 1. t_amazon_orders: one row per (order, SKU) — Amazon's All Orders report has no order-item ID.
--    * Same upload (the stored row was written by THIS transaction): a 2nd line of the same order + SKU
--      is a genuine separate item, so its units and amounts are ADDED (it used to be dropped).
--    * Newer upload: the row's status and amounts are REPLACED by the newer snapshot (it used to be
--      dropped, so a cancellation never landed). An older file re-uploaded changes nothing.
--    Assumes one upload = one transaction (a bulk insert request); see README.
create or replace function pg_temp.barm_add_num(a text, b text) returns text language sql immutable as $f$
  select (coalesce(nullif(btrim(a), '')::numeric, 0) + coalesce(nullif(btrim(b), '')::numeric, 0))::text
$f$;

create or replace function pg_temp.prevent_duplicate_order_sku()
returns trigger language plpgsql as $function$
begin
  if not exists (select 1 from t_amazon_orders where "amazon-order-id" = new."amazon-order-id" and sku = new.sku) then
    return new;
  end if;
  -- same upload: another line of the same order + SKU -> add it
  update t_amazon_orders o set
    quantity                  = pg_temp.barm_add_num(o.quantity, new.quantity),
    "item-price"              = pg_temp.barm_add_num(o."item-price", new."item-price"),
    "item-tax"                = pg_temp.barm_add_num(o."item-tax", new."item-tax"),
    "shipping-price"          = pg_temp.barm_add_num(o."shipping-price", new."shipping-price"),
    "shipping-tax"            = pg_temp.barm_add_num(o."shipping-tax", new."shipping-tax"),
    "item-promotion-discount" = pg_temp.barm_add_num(o."item-promotion-discount", new."item-promotion-discount"),
    "ship-promotion-discount" = pg_temp.barm_add_num(o."ship-promotion-discount", new."ship-promotion-discount")
  where o."amazon-order-id" = new."amazon-order-id" and o.sku = new.sku
    and o.xmin = pg_current_xact_id()::xid;
  if found then return null; end if;
  -- newer upload: replace with the newer snapshot (an older or identical file changes nothing)
  update t_amazon_orders o set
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

-- 2. t_amazon_fba_returns: one row per returned UNIT (license plate number).
create or replace function pg_temp.prevent_duplicate_fba_returns()
returns trigger language plpgsql as $function$
begin
  if exists (
    select 1 from t_amazon_fba_returns
    where "order-id" = new."order-id" and sku = new.sku
      and coalesce("license-plate-number", '') = coalesce(new."license-plate-number", '')
  ) then
    return null;
  end if;
  return new;
end;
$function$;

-- 3. t_amazon_returns (seller-fulfilled): one row per return = order + SKU + Order Item ID + return request
--    day. Verified against the seller panel (1 Dec 2026): the Order Item ID is stored without its leading
--    zero, and Excel-rounded ("3.5599E+13") in older loads, so it is compared in that 6-digit form
--    (barm_id6); the RMA ID is blank on most rows and filled later, so it is not part of the key; dates
--    arrive as 26-Nov-26 or 26-Nov-2026 (barm_ddmon_date). Status/dates are updated in place.
create or replace function pg_temp.barm_id6(v text) returns text language plpgsql immutable as $f$
declare s text := ltrim(btrim(coalesce(v, '')), '0'); n numeric; e int;
begin
  if s !~ '^[0-9]+(\.[0-9]+)?([eE]\+?[0-9]+)?$' then return s; end if;
  n := s::numeric; if n = 0 then return '0'; end if;
  e := floor(log(n));
  return round(n / power(10::numeric, e - 5))::text || 'e' || e::text;
end $f$;

create or replace function pg_temp.barm_ddmon_date(v text) returns date language plpgsql immutable as $f$
begin
  if v ~ '^\d{1,2}-[A-Za-z]{3}-\d{4}' then return to_date(left(v, 11), 'DD-Mon-YYYY'); end if;
  if v ~ '^\d{1,2}-[A-Za-z]{3}-\d{2}' then return to_date(left(v, 9), 'DD-Mon-YY'); end if;
  return null;
exception when others then return null;
end $f$;

create or replace function pg_temp.prevent_duplicate_returns()
returns trigger language plpgsql as $function$
begin
  if exists (
    select 1 from t_amazon_returns
    where "Order ID" = new."Order ID" and "Merchant SKU" = new."Merchant SKU"
      and pg_temp.barm_id6("Order Item ID") = pg_temp.barm_id6(new."Order Item ID")
      and pg_temp.barm_ddmon_date("Return request date") is not distinct from pg_temp.barm_ddmon_date(new."Return request date")
  ) then
    -- Blank values never overwrite stored ones; and when Amazon lists one return twice in the same
    -- upload (one copy with the RMA, one blank), the blank copy never overwrites the RMA copy.
    update t_amazon_returns r set
      "Amazon RMA ID"         = coalesce(nullif(btrim(new."Amazon RMA ID"), ''), r."Amazon RMA ID"),
      "Return request status" = coalesce(nullif(btrim(new."Return request status"), ''), r."Return request status"),
      "Return delivery date"  = coalesce(nullif(btrim(new."Return delivery date"), ''), r."Return delivery date"),
      "Resolution"            = coalesce(nullif(btrim(new."Resolution"), ''), r."Resolution"),
      "Refunded Amount"       = coalesce(nullif(btrim(new."Refunded Amount"), ''), r."Refunded Amount"),
      "Return quantity"       = coalesce(nullif(btrim(new."Return quantity"), ''), r."Return quantity")
    where r."Order ID" = new."Order ID" and r."Merchant SKU" = new."Merchant SKU"
      and pg_temp.barm_id6(r."Order Item ID") = pg_temp.barm_id6(new."Order Item ID")
      and pg_temp.barm_ddmon_date(r."Return request date") is not distinct from pg_temp.barm_ddmon_date(new."Return request date")
      and not (r.xmin = pg_current_xact_id()::xid
               and btrim(coalesce(new."Amazon RMA ID", '')) = '' and btrim(coalesce(r."Amazon RMA ID", '')) <> '');
    return null;
  end if;
  return new;
end;
$function$;

-- 4. t_fk_returns: skip only a fully identical row (same rule as fk_orders). A newer load of a return
--    is kept; flipkartReturnRules.ts counts each return once, at its latest load.
create or replace function pg_temp.prevent_duplicate_fk_returns()
returns trigger language plpgsql as $function$
begin
  if exists (
    select 1 from t_fk_returns f
    where f."Order ID" = new."Order ID" and f."SKU" = new."SKU"
      and (to_jsonb(f) - 'id' - 'created_at') = (to_jsonb(new) - 'id' - 'created_at')
  ) then
    return null;
  end if;
  return new;
end;
$function$;

create trigger tg1 before insert on t_amazon_orders for each row execute function pg_temp.prevent_duplicate_order_sku();
create trigger tg2 before insert on t_amazon_fba_returns for each row execute function pg_temp.prevent_duplicate_fba_returns();
create trigger tg3 before insert on t_amazon_returns for each row execute function pg_temp.prevent_duplicate_returns();
create trigger tg4 before insert on t_fk_returns for each row execute function pg_temp.prevent_duplicate_fk_returns();
commit;
-- UPLOAD 1 (Mon): order A pending; order B has two lines of one SKU; FBA return of 3 units; self-ship return, RMA not yet assigned; Flipkart return requested
insert into t_amazon_orders values ('A','B-IR','2026-11-19','2026-11-19T10:00:00+00:00','Pending','Unshipped','1','669','0','0','0','0','0'),
 ('B','B-PAD5','2026-11-20','2026-11-20T10:00:00+00:00','Shipped','Shipped','1','399','0','0','0','0','0'),
 ('B','B-PAD5','2026-11-20','2026-11-20T10:00:00+00:00','Shipped','Shipped','1','399','0','0','0','0','0'),
 ('Z','B-REPL','2026-11-20','2026-11-20T10:00:00+00:00','Shipped','Shipped','1','0.0','0','0','0','0','0');
insert into t_amazon_fba_returns values ('F','B-INST','LPN1','1'),('F','B-INST','LPN2','1'),('F','B-INST','LPN3','1');
insert into t_amazon_returns values ('R','B-INSEM','3.5599E+13','','19-Nov-26','Approved',null,null,null,'1');
insert into t_fk_returns ("Order ID","SKU","Return Status") values ('OD1','B-SENBR','requested');
commit;
-- UPLOAD 2 (Thu, newer Amazon file): A cancelled; B both lines delivered; FBA same 3 units + a 4th unit later; RMA now filled, full item id, 4-digit year; a 2nd real return of the item on another day; Amazon lists the 19-Nov return twice (blank RMA copy); Flipkart status completed + an identical reload
insert into t_amazon_orders values ('A','B-IR','2026-11-19','2026-11-21T09:00:00+00:00','Cancelled','Cancelled','0','0','0','0','0','0','0'),
 ('B','B-PAD5','2026-11-20','2026-11-24T08:00:00+00:00','Shipped - Delivered to Buyer','Shipped','1','399','0','0','0','0','0'),
 ('B','B-PAD5','2026-11-20','2026-11-24T08:00:00+00:00','Shipped - Delivered to Buyer','Shipped','1','399','0','0','0','0','0');
insert into t_amazon_fba_returns values ('F','B-INST','LPN1','1'),('F','B-INST','LPN2','1'),('F','B-INST','LPN3','1'),('F','B-INST','LPN4','1');
insert into t_amazon_returns values ('R','B-INSEM','035598988293211','DbwtRRMA','19-Nov-2026','Closed','22-Nov-2026','Refund',null,'1'),
 ('R','B-INSEM','035598988293211',' ','19-Nov-2026','Approved',null,null,null,'1'),
 ('R','B-INSEM','035598988293211','DSbFRRMA','24-Nov-2026','Approved',null,null,null,'1');
insert into t_fk_returns ("Order ID","SKU","Return Status") values ('OD1','B-SENBR','requested'),('OD1','B-SENBR','completed');
commit;
-- UPLOAD 3: the OLD Monday Amazon file re-uploaded by mistake — must change nothing
insert into t_amazon_orders values ('A','B-IR','2026-11-19','2026-11-19T10:00:00+00:00','Pending','Unshipped','1','669','0','0','0','0','0'),
 ('B','B-PAD5','2026-11-20','2026-11-20T10:00:00+00:00','Shipped','Shipped','1','399','0','0','0','0','0'),
 ('B','B-PAD5','2026-11-20','2026-11-20T10:00:00+00:00','Shipped','Shipped','1','399','0','0','0','0','0');
commit;
select json_build_object(
 'orders', (select json_object_agg("amazon-order-id", json_build_object('status',"order-status",'qty',quantity,'price',"item-price")) from t_amazon_orders),
 'fba_units', (select count(*) from t_amazon_fba_returns),
 'selfship', (select json_agg(json_build_object('rma',"Amazon RMA ID",'status',"Return request status",'date',"Return request date") order by "Return request date") from t_amazon_returns),
 'fk_returns', (select json_agg("Return Status" order by id) from t_fk_returns)
) result;
