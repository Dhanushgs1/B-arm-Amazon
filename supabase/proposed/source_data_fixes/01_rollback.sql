-- Rollback for 01_line_key_triggers.sql — the trigger functions exactly as they were on 1 Dec 2026.

create or replace function public.prevent_duplicate_order_sku()
returns trigger language plpgsql as $function$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM amazon_orders
    WHERE "amazon-order-id" = NEW."amazon-order-id"
    AND sku = NEW.sku
  ) THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$function$;

create or replace function public.prevent_duplicate_fba_returns()
returns trigger language plpgsql as $function$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM amazon_fba_returns
    WHERE "order-id" = NEW."order-id"
    AND sku = NEW.sku
  ) THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$function$;

create or replace function public.prevent_duplicate_returns()
returns trigger language plpgsql as $function$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM amazon_returns
    WHERE "Order ID" = NEW."Order ID"
    AND "Merchant SKU" = NEW."Merchant SKU"
  ) THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$function$;

create or replace function public.prevent_duplicate_fk_returns()
returns trigger language plpgsql as $function$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM fk_returns
    WHERE "Order ID" = NEW."Order ID"
    AND "SKU" = NEW."SKU"
  ) THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$function$;

-- helpers added by 01_line_key_triggers.sql
drop function if exists public.barm_id6(text);
drop function if exists public.barm_ddmon_date(text);
drop function if exists public.barm_add_num(text, text);
