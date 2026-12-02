// Isolated PGlite replica of amazon_orders with the REAL production indexes and the REAL BEFORE INSERT trigger
// (prevent_duplicate_order_sku, copied read-only from pg_get_functiondef). Measures weekly-load shapes.
// usage: node perf.mjs [extra-trigger.sql]   (extra SQL is applied AFTER baseline setup, to compare)
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";

const cols = `id uuid default gen_random_uuid(), "amazon-order-id" text, "merchant-order-id" text, "purchase-date" text, "last-updated-date" text, "order-status" text, "fulfillment-channel" text, "sales-channel" text, "order-channel" text, url text, "ship-service-level" text, "product-name" text, sku text, asin text, "item-status" text, quantity text, currency text, "item-price" text, "item-tax" text, "shipping-price" text, "shipping-tax" text, "gift-wrap-price" text, "gift-wrap-tax" text, "item-promotion-discount" text, "ship-promotion-discount" text, "ship-city" text, "ship-state" text, "ship-postal-code" text, "ship-country" text, "promotion-ids" text, "is-business-order" text, "purchase-order-number" text, "price-designation" text, "fulfilled-by" text, "is-iba" text, created_at timestamptz default now()`;

const setup = `
create table amazon_orders (${cols}, primary key (id));
create index idx_amazon_orders_order_sku on amazon_orders ("amazon-order-id", sku);
create unique index unique_order_sku on amazon_orders ("amazon-order-id", sku);
create index idx_amazon_orders_purchase_date_id on amazon_orders ("purchase-date", id);
create function barm_add_num(a text, b text) returns text language sql immutable as $$
  select (coalesce(nullif(btrim(a), '')::numeric, 0) + coalesce(nullif(btrim(b), '')::numeric, 0))::text $$;
create function prevent_duplicate_order_sku() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from amazon_orders where "amazon-order-id" = new."amazon-order-id" and sku = new.sku) then
    return new;
  end if;
  update amazon_orders o set
    quantity = barm_add_num(o.quantity, new.quantity), "item-price" = barm_add_num(o."item-price", new."item-price"),
    "item-tax" = barm_add_num(o."item-tax", new."item-tax"), "shipping-price" = barm_add_num(o."shipping-price", new."shipping-price"),
    "shipping-tax" = barm_add_num(o."shipping-tax", new."shipping-tax"),
    "item-promotion-discount" = barm_add_num(o."item-promotion-discount", new."item-promotion-discount"),
    "ship-promotion-discount" = barm_add_num(o."ship-promotion-discount", new."ship-promotion-discount")
  where o."amazon-order-id" = new."amazon-order-id" and o.sku = new.sku and o.xmin = pg_current_xact_id()::xid;
  if found then return null; end if;
  update amazon_orders o set
    "last-updated-date" = new."last-updated-date", "order-status" = new."order-status", "item-status" = new."item-status",
    quantity = new.quantity, "item-price" = new."item-price", "item-tax" = new."item-tax",
    "shipping-price" = new."shipping-price", "shipping-tax" = new."shipping-tax",
    "item-promotion-discount" = new."item-promotion-discount", "ship-promotion-discount" = new."ship-promotion-discount"
  where o."amazon-order-id" = new."amazon-order-id" and o.sku = new.sku
    and coalesce(new."last-updated-date", '') >= coalesce(o."last-updated-date", '')
    and (o."order-status", o."item-status", o.quantity, o."item-price", o."last-updated-date")
        is distinct from (new."order-status", new."item-status", new.quantity, new."item-price", new."last-updated-date");
  return null;
end; $$;
create trigger prevent_duplicate_orders before insert on amazon_orders for each row execute function prevent_duplicate_order_sku();
`;

const N_EXISTING = 150000, N_LOAD = 2500;
const row = (i, status) => `('402-${String(1000000 + i).padStart(7, "0")}-${String(i).padStart(7, "0")}','2026-11-${String(1 + (i % 25)).padStart(2, "0")}T10:00:00+00:00','2026-11-26T10:00:00+00:00','${status}','SKU-${i % 200}','1','499.00')`;
const insertCols = `("amazon-order-id","purchase-date","last-updated-date","order-status",sku,quantity,"item-price")`;
const rowsSql = (from, n, status) => Array.from({ length: n }, (_, k) => row(from + k, status)).join(",");
const time = async (label, fn) => { const t = performance.now(); await fn(); const ms = performance.now() - t; console.log(label.padEnd(58), ms.toFixed(0).padStart(7), "ms"); return ms; };

const db = new PGlite();
await db.exec(setup);
// production-like volume: pre-existing rows (bulk loaded without the trigger path for speed, then trigger enabled)
await db.exec("alter table amazon_orders disable trigger prevent_duplicate_orders");
for (let s = 0; s < N_EXISTING; s += 5000) await db.exec(`insert into amazon_orders ${insertCols} values ${rowsSql(s, Math.min(5000, N_EXISTING - s), "Shipped")}`);
await db.exec("alter table amazon_orders enable trigger prevent_duplicate_orders; analyze amazon_orders");
const extra = process.argv[2] ? fs.readFileSync(process.argv[2], "utf8") : null;
console.log(extra ? `== WITH extra SQL: ${process.argv[2]}` : "== BASELINE (existing trigger only)", `existing rows=${N_EXISTING}, load=${N_LOAD}`);
if (extra) await db.exec(extra);

await time(`A batch: 1 statement, ${N_LOAD} NEW rows`, () => db.exec(`insert into amazon_orders ${insertCols} values ${rowsSql(N_EXISTING, N_LOAD, "Pending")}`));
await time(`B row-by-row: ${N_LOAD} single-row statements, NEW`, async () => { for (let i = 0; i < N_LOAD; i++) await db.exec(`insert into amazon_orders ${insertCols} values ${rowsSql(N_EXISTING + N_LOAD + i, 1, "Pending")}`); });
await time(`C status refresh: 1 statement, ${N_LOAD} existing rows (updated)`, () => db.exec(`insert into amazon_orders ${insertCols} values ${rowsSql(N_EXISTING, N_LOAD, "Shipped")}`));
await time(`D identical duplicate re-load: 1 statement, ${N_LOAD} rows`, () => db.exec(`insert into amazon_orders ${insertCols} values ${rowsSql(N_EXISTING, N_LOAD, "Shipped")}`));
const c = await db.query("select count(*)::int n, count(*) filter (where \"order-status\"='Shipped')::int shipped from amazon_orders");
console.log("rows now", c.rows[0]);
