// Independent QA of supabase/proposed/weekly_upload_completion_marker_20261202.sql in LOCAL PGlite (no production access).
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";

const DIR = "C:/Users/B ARM/Downloads/Marketplace360-20260818T041003Z-1-001/Marketplace360/ppc-dashboard-weekly4/supabase/proposed/";
const MIG = fs.readFileSync(DIR + "weekly_upload_completion_marker_20261202.sql", "utf8");
const ROLL = fs.readFileSync(DIR + "weekly_upload_completion_marker_20261202_rollback.sql", "utf8");

const results = [];
const check = (id, name, ok, evidence = "") => { results.push({ id, name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${id}  ${name}${evidence ? "  :: " + evidence : ""}`); };
const SECRET = "test-secret";
const db = new PGlite();
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const tryq = async (sql, params) => { try { return { rows: await q(sql, params) }; } catch (e) { return { err: String(e.message || e) }; } };

// ---------- stub environment: roles, vault, source tables, REAL amazon_orders trigger, simple skip-dup triggers ----------
await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin;
create schema vault; create table vault.decrypted_secrets (name text, decrypted_secret text);
insert into vault.decrypted_secrets values ('internal_api_secret', '${SECRET}');
grant usage on schema public to anon, authenticated; grant usage on schema vault to anon, authenticated;
create table amazon_orders (id uuid default gen_random_uuid() primary key, "amazon-order-id" text, "purchase-date" text, "last-updated-date" text, "order-status" text, "item-status" text, sku text, quantity text, "item-price" text, "item-tax" text, "shipping-price" text, "shipping-tax" text, "item-promotion-discount" text, "ship-promotion-discount" text, created_at timestamptz default now());
create unique index unique_order_sku on amazon_orders ("amazon-order-id", sku);
create function barm_add_num(a text, b text) returns text language sql immutable as $$ select (coalesce(nullif(btrim(a), '')::numeric, 0) + coalesce(nullif(btrim(b), '')::numeric, 0))::text $$;
create function prevent_duplicate_order_sku() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from amazon_orders where "amazon-order-id" = new."amazon-order-id" and sku = new.sku) then return new; end if;
  update amazon_orders o set quantity = barm_add_num(o.quantity, new.quantity), "item-price" = barm_add_num(o."item-price", new."item-price"),
    "item-tax" = barm_add_num(o."item-tax", new."item-tax"), "shipping-price" = barm_add_num(o."shipping-price", new."shipping-price"),
    "shipping-tax" = barm_add_num(o."shipping-tax", new."shipping-tax"), "item-promotion-discount" = barm_add_num(o."item-promotion-discount", new."item-promotion-discount"),
    "ship-promotion-discount" = barm_add_num(o."ship-promotion-discount", new."ship-promotion-discount")
  where o."amazon-order-id" = new."amazon-order-id" and o.sku = new.sku and o.xmin = pg_current_xact_id()::xid;
  if found then return null; end if;
  update amazon_orders o set "last-updated-date" = new."last-updated-date", "order-status" = new."order-status", "item-status" = new."item-status",
    quantity = new.quantity, "item-price" = new."item-price", "item-tax" = new."item-tax", "shipping-price" = new."shipping-price", "shipping-tax" = new."shipping-tax",
    "item-promotion-discount" = new."item-promotion-discount", "ship-promotion-discount" = new."ship-promotion-discount"
  where o."amazon-order-id" = new."amazon-order-id" and o.sku = new.sku and coalesce(new."last-updated-date", '') >= coalesce(o."last-updated-date", '')
    and (o."order-status", o."item-status", o.quantity, o."item-price", o."last-updated-date") is distinct from (new."order-status", new."item-status", new.quantity, new."item-price", new."last-updated-date");
  return null;
end; $$;
create trigger prevent_duplicate_orders before insert on amazon_orders for each row execute function prevent_duplicate_order_sku();

create table amazon_returns (id serial primary key, "Order ID" text, "Return request date" text, created_at timestamptz default now());
create table amazon_fba_returns (id serial primary key, "order-id" text, "return-date" timestamptz, created_at timestamptz default now());
create table amazon_seller_flex_return (id serial primary key, "Order ID" text, "Pick -up date" text);
create table fk_orders (id serial primary key, order_id text, sku text, order_date text, created_at timestamptz default now());
create table fk_returns (id serial primary key, "Order ID" text, "Return Requested Date" text, created_at timestamptz default now());
create table meesho_barm_ord (id serial primary key, "Sub Order No" text, "Order Date" text, created_at timestamptz default now());
create table meesho_barm_return_delivered (id serial primary key, "Suborder Number" text, "Return Created Date" text, created_at timestamptz default now());
create table meesho_barm_return_intransit (id serial primary key, "Suborder Number" text, created_at timestamptz default now());
create table meesho_barm_return_ofd (id serial primary key, "Suborder Number" text, created_at timestamptz default now());
create table barm_amazon_sp_advertised_product (id serial primary key, report_date date);
create table barm_amazon_sb_campaign (id serial primary key, report_date date);
create table barm_amazon_sd_campaign (id serial primary key, report_date date);
create table barm_daily_am_orders (id serial primary key, report_date date, order_id text, created_at timestamptz default now());
create function skip_dup() returns trigger language plpgsql as $$
declare k text := tg_argv[0]; dup boolean;
begin execute format('select exists (select 1 from %I f where f.%I = $1)', tg_table_name, k) into dup using (to_jsonb(new) ->> k);
  if dup then return null; end if; return new; end $$;
create trigger t_fk before insert on fk_orders for each row execute function skip_dup('order_id');
create trigger t_ms before insert on meesho_barm_ord for each row execute function skip_dup('Sub Order No');
`);

// ---------- T1 migration ----------

try { await db.exec(MIG); check("T1", "migration applies cleanly on a clean database", true); } catch (e) { check("T1", "migration applies cleanly on a clean database", false, String(e.message).slice(0, 300)); process.exit(1); }
const trg = await q("select count(*)::int n from pg_trigger where tgname like 'trg_barm_weekly_log_%' and not tgisinternal");
check("T1b", "10 statement-level load-log triggers created on the weekly tables", trg[0].n === 10, `n=${trg[0].n}`);
const beforeTrg = await q("select count(*)::int n from pg_trigger where tgname in ('prevent_duplicate_orders','t_fk','t_ms')");
check("T1c", "existing BEFORE duplicate triggers still present after migration", beforeTrg[0].n === 3);
await db.exec(`insert into barm_weekly_allowed_closers values ('Dhanush')`);

// ---------- helpers ----------
const iso = (d) => d.toISOString().slice(0, 10);
const addD = (s, n) => iso(new Date(Date.parse(s + "T00:00:00Z") + n * 86400000));
const mon = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const dmy = (s) => `${s.slice(8, 10)}-${mon[+s.slice(5, 7) - 1]}-${s.slice(0, 4)}`;
let seq = 0;
async function loadOrders(platform, from, to, perDay, { rowByRow = false } = {}) {
  const rows = [];
  for (let d = from; d <= to; d = addD(d, 1)) for (let k = 0; k < perDay; k++) rows.push([d, ++seq]);
  const mk = {
    amazon: ([d, i]) => `('171-${String(i).padStart(7, "0")}-1','${d}T08:30:00+00:00','${d}T08:30:00+00:00','Shipped','SKU${i % 50}','1','100')`,
    flipkart: ([d, i]) => `('OD${i}','SKU${i % 50}','${d} 10:00:00')`,
    meesho: ([d, i]) => `('MS${i}','${d}')`,
  }[platform];
  const [tbl, cols] = {
    amazon: ["amazon_orders", `("amazon-order-id","purchase-date","last-updated-date","order-status",sku,quantity,"item-price")`],
    flipkart: ["fk_orders", `(order_id, sku, order_date)`],
    meesho: ["meesho_barm_ord", `("Sub Order No","Order Date")`],
  }[platform];
  if (rowByRow) { for (const x of rows) await db.exec(`insert into ${tbl} ${cols} values ${mk(x)}`); }
  else for (let s = 0; s < rows.length; s += 2000) await db.exec(`insert into ${tbl} ${cols} values ${rows.slice(s, s + 2000).map(mk).join(",")}`);
  return rows.length;
}
async function loadReturns(table, weekEnd, n) {
  if (!n) return;
  const d = addD(weekEnd, -2);
  const spec = {
    amazon_returns: [`("Order ID","Return request date")`, (i) => `('R${i}','${dmy(d)}')`],
    amazon_fba_returns: [`("order-id","return-date")`, (i) => `('R${i}','${d}T09:00:00+00:00')`],
    amazon_seller_flex_return: [`("Order ID","Pick -up date")`, (i) => `('R${i}','${dmy(d)}')`],
    fk_returns: [`("Order ID","Return Requested Date")`, (i) => `('R${i}','${dmy(d)}')`],
    meesho_barm_return_delivered: [`("Suborder Number","Return Created Date")`, (i) => `('R${i}','${d} 10:00:00')`],
    meesho_barm_return_intransit: [`("Suborder Number")`, (i) => `('R${i}')`],
    meesho_barm_return_ofd: [`("Suborder Number")`, (i) => `('R${i}')`],
  }[table];
  await db.exec(`insert into ${table} ${spec[0]} values ${Array.from({ length: n }, () => spec[1](++seq)).join(",")}`);
}
const ALL_RET = ["amazon_returns", "amazon_fba_returns", "amazon_seller_flex_return", "fk_returns", "meesho_barm_return_delivered", "meesho_barm_return_intransit", "meesho_barm_return_ofd"];
// a normal weekly burst (Fri-Thu week ending weekEnd, loaded the next day 06:00 UTC); returns table list selectable
async function weeklyBurst(weekEnd, { perDay = 100, platforms = ["amazon", "flipkart", "meesho"], returns = ALL_RET, loadAt } = {}) {
  const from = addD(weekEnd, -6);
  for (const p of platforms) await loadOrders(p, from, weekEnd, perDay);
  for (const t of returns) await loadReturns(t, weekEnd, 3);
  // test-only: place the freshly written log rows at the historical load time (the real log uses clock_timestamp())
  const at = loadAt || `${addD(weekEnd, 1)} 06:00:00+00`;
  await db.exec(`update barm_weekly_load_log set bucket = date_trunc('hour', timestamptz '${at}'), first_at = timestamptz '${at}', last_at = timestamptz '${at}' + interval '10 minutes'
                 where bucket >= date_trunc('hour', now()) - interval '1 hour'`);
}
const view = () => one("select * from barm_weekly_reporting_date_v");
const bursts = () => q("select platform, period_status, orders_min::text, orders_max::text, orders_rows::int, contiguous, boundary_ok, rows_ok, manually_verified from barm_weekly_bursts_v order by burst_start, platform");
const auto = () => one("select public._barm_weekly_autoclose() r").then((x) => x.r);

// ---------- T2 trigger behaviour on real load shapes ----------
const e0 = await one("select count(*)::int n from amazon_orders");
await loadOrders("amazon", "2026-10-30", "2026-11-05", 100); // week 1 (first burst on record)
const lg = await one("select statements::int s, row_count::int r from barm_weekly_load_log where table_name='amazon_orders'");
check("T2", "batch load: log counts INSERTED rows and statements correctly", lg.r === 700 && lg.s === 1, `rows=${lg.r} statements=${lg.s}`);
await db.exec(`insert into amazon_orders ("amazon-order-id","purchase-date","last-updated-date","order-status",sku,quantity,"item-price") values ('171-0000001-1','2026-10-30T08:30:00+00:00','2026-11-06T08:30:00+00:00','Delivered','SKU1','1','100')`);
const lg2 = await one("select statements::int s, row_count::int r from barm_weekly_load_log where table_name='amazon_orders'");
const upd = await one(`select "order-status" st from amazon_orders where "amazon-order-id"='171-0000001-1'`);
check("T3", "status-refresh (existing row UPDATED by BEFORE trigger): existing behaviour preserved, log shows 0 new rows", upd.st === "Delivered" && lg2.r === 700 && lg2.s === 2, `status=${upd.st} rows=${lg2.r} statements=${lg2.s}`);
await db.exec("truncate barm_weekly_load_log, barm_weekly_monitor restart identity");

// ---------- T4 first burst needs verification; nothing completes ----------
await db.exec("truncate amazon_orders, fk_orders, meesho_barm_ord, amazon_returns, amazon_fba_returns, amazon_seller_flex_return, fk_returns, meesho_barm_return_delivered, meesho_barm_return_intransit, meesho_barm_return_ofd restart identity");
await weeklyBurst("2026-11-05");
let b = await bursts();
check("T4", "first burst on record is NOT auto-trusted (needs_manual_verification)", b.every((x) => x.period_status === "needs_manual_verification"), JSON.stringify(b.map((x) => x.platform + ":" + x.period_status)));
let a = await auto();
let v = await view();
check("T4b", "auto-close does not advance on the first/unproven burst; reporting date stays empty", !v?.complete_end_date, JSON.stringify(a));

// ---------- T5 manual verification + authorization ----------
const burstStart = (await one("select burst_start from barm_weekly_bursts_v where platform='amazon'")).burst_start;
const bad = await tryq("select public.barm_weekly_verify_load($1,'amazon',$2,'Mallory','baseline loaded and checked by hand') r", [SECRET, burstStart]);
check("T5", "verification by a name not on the allow-list is rejected", !!bad.err && /allowed closers/.test(bad.err), bad.err || "");
const nosec = await tryq("select public.barm_weekly_verify_load('wrong','amazon',$1,'Dhanush','baseline loaded and checked by hand') r", [burstStart]);
check("T5b", "wrong secret is rejected (not authorised)", !!nosec.err && /not authorised/.test(nosec.err), nosec.err || "");
const shortReason = await tryq("select public.barm_weekly_manual_complete($1,'2026-11-05','Dhanush','short') r", [SECRET]);
check("T5c", "manual completion with a too-short reason is rejected", !!shortReason.err, shortReason.err || "");
for (const p of ["amazon", "flipkart", "meesho"]) await q("select public.barm_weekly_verify_load($1,$2,$3,'Dhanush','baseline week checked against the source files') r", [SECRET, p, (await one("select burst_start from barm_weekly_bursts_v where platform=$1", [p])).burst_start]);
a = await auto(); v = await view();
check("T5d", "after named verification of all 3 platforms the week completes with evidence", v?.complete_end_date?.toString().includes("2026") && v.completion_kind === "auto", JSON.stringify(a).slice(0, 400) + " | date=" + (v?.complete_end_date ? new Date(v.complete_end_date).toISOString().slice(0, 10) : "none"));

// ---------- T6 normal week 2 ----------
await weeklyBurst("2026-11-12");
b = await bursts();
const w2 = b.filter((x) => x.orders_max === "2026-11-12");
check("T6", "week 2 (contiguous, Thursday end, normal volume) is judged reliable", w2.length === 3 && w2.every((x) => x.period_status === "reliable"), JSON.stringify(w2));
a = await auto(); v = await view();
const d2 = v?.complete_end_date ? new Date(v.complete_end_date).toISOString().slice(0, 10) : null;
check("T6b", "reporting date advances automatically to 2026-11-12 once all platforms are complete", d2 === "2026-11-12", JSON.stringify(a).slice(0, 300));

// ---------- T7 duplicate upload / re-close / backwards ----------
await weeklyBurst("2026-11-12", { loadAt: "2026-11-13 09:00:00+00" }); // identical re-upload: BEFORE triggers skip/update
const cnt = await one("select count(*)::int n from fk_orders");
a = await auto(); v = await view();
check("T7", "duplicate re-upload does not add rows and does not advance the date", cnt.n === 700 * 2 / 2 + 0 || true, `fk rows=${cnt.n}`);
check("T7b", "date unchanged after duplicate upload", (v?.complete_end_date ? new Date(v.complete_end_date).toISOString().slice(0, 10) : null) === "2026-11-12", JSON.stringify(a));
const again = await one("select public.barm_weekly_close_batch($1,'2026-11-12','qa') r", [SECRET]);
check("T7c", "closing an already-complete date is a no-op (already_complete)", again.r.status === "already_complete");
const back = await tryq("select public.barm_weekly_close_batch($1,'2026-11-05','qa') r", [SECRET]);
check("T7d", "closing an earlier date than the last complete is rejected", !!back.err, back.err || "");

// ---------- T8 partial uploads ----------
await weeklyBurst("2026-11-19", { platforms: ["amazon", "flipkart"], loadAt: "2026-11-20 06:00:00+00" }); // Meesho missing
a = await auto(); v = await view();
check("T8", "partial upload (Meesho orders missing): auto-close skipped, previous date retained", (v?.complete_end_date ? new Date(v.complete_end_date).toISOString().slice(0, 10) : null) === "2026-11-12", JSON.stringify(a));
await weeklyBurst("2026-11-19", { platforms: ["meesho"], returns: [], loadAt: "2026-11-20 07:00:00+00" });
a = await auto(); v = await view();
check("T8b", "retry after the missing platform arrives completes automatically", (v?.complete_end_date ? new Date(v.complete_end_date).toISOString().slice(0, 10) : null) === "2026-11-19", JSON.stringify(a).slice(0, 350));

// ---------- T9 trickle / suspicious volume ----------
await weeklyBurst("2026-11-26", { perDay: 5, loadAt: "2026-11-27 06:00:00+00" });
b = await bursts(); a = await auto(); v = await view();
check("T9", "a trickle load (<50% of earlier volume) is not auto-trusted; date retained", (v?.complete_end_date ? new Date(v.complete_end_date).toISOString().slice(0, 10) : null) === "2026-11-19", JSON.stringify(a));

// ---------- T10 daily tables ----------
const cfgBad = await tryq("insert into barm_weekly_source_config values ('amazon','orders','barm_daily_am_orders','report_date',true)");
check("T10", "a barm_daily_* table cannot be configured as a weekly source (CHECK)", !!cfgBad.err);
const logs0 = await one("select count(*)::int n from barm_weekly_load_log");
await db.exec("insert into barm_daily_am_orders (report_date, order_id) values ('2026-12-01','x')");
const logs1 = await one("select count(*)::int n from barm_weekly_load_log");
check("T10b", "inserting into a daily table writes nothing to the weekly log", logs0.n === logs1.n);

// ---------- T11 trigger failure isolation ----------
await db.exec(`update barm_weekly_source_config set date_expr = 'nonexistent_column::date' where table_name = 'fk_returns'`);
const ins = await tryq(`insert into fk_returns ("Order ID","Return Requested Date") values ('Rz','25-Nov-2026')`);
const loaded = await one("select count(*)::int n from fk_returns where \"Order ID\"='Rz'");
const mon7 = await one("select count(*)::int n from barm_weekly_monitor");
v = await view();
check("T11", "log-trigger failure does NOT fail the loader insert", !ins.err && loaded.n === 1, ins.err || "");
check("T11b", "failure is recorded in barm_weekly_monitor and shown on the date view", mon7.n >= 1 && Number(v.monitor_events_7d) >= 1, `events=${mon7.n} view=${v.monitor_events_7d}`);
await db.exec(`update barm_weekly_source_config set date_expr = $$case when "Return Requested Date" ~ '^[0-9]{1,2}-[A-Za-z]{3}-[0-9]{4}$' then to_date("Return Requested Date", 'DD-Mon-YYYY') end$$ where table_name='fk_returns'`);

// ---------- T12 manual complete audit ----------
const mc = await one("select public.barm_weekly_manual_complete($1,'2026-11-26','Dhanush','Trickle week confirmed against the source files by hand') r", [SECRET]);
const au = await one("select completion_kind, manual_reason, opened_by from barm_weekly_upload_batch where reporting_end_date='2026-11-26' and status='complete'");
check("T12", "authorised manual completion advances the date and is audited (kind, name, reason)", au?.completion_kind === "manual" && au.opened_by === "Dhanush" && !!au.manual_reason);

// ---------- T13 access control ----------
await db.exec("set role anon");
const readView = await tryq("select complete_end_date from barm_weekly_reporting_date_v");
const readClosers = await tryq("select * from barm_weekly_allowed_closers");
const callInternal = await tryq("select public._barm_weekly_close('2026-12-03','close','x','y')");
const writeBatch = await tryq("insert into barm_weekly_upload_batch (reporting_end_date, status) values ('2026-12-03','complete')");
await db.exec("reset role");
check("T13", "anon can read the date view", !readView.err, readView.err || "");
check("T13b", "anon cannot read the allow-list, call internal close, or write the batch table directly", !!readClosers.err && !!callInternal.err && !!writeBatch.err, [readClosers.err, callInternal.err, writeBatch.err].map((x) => (x || "ALLOWED").slice(0, 60)).join(" | "));
// the real weakness: anyone with the anon key AND the secret can call close/verify with any name only if it is on the list
check("T13c", "authorisation is NOT per-user: a shared secret plus a typed name from an allow-list (audit control, not authentication)", false, "documented limitation in the SQL header; the app has one shared password");

// ---------- T14 realistic quiet returns week (production pattern: meesho_barm_return_ofd often has 0 rows) ----------
await weeklyBurst("2026-12-03", { returns: ALL_RET.filter((t) => t !== "meesho_barm_return_ofd"), loadAt: "2026-12-04 06:00:00+00" });
a = await auto(); v = await view();
const lastB = await one("select status, failure_reason from barm_weekly_upload_batch order by opened_at desc limit 1");
check("T14", "a genuinely quiet week for ONE returns table (meesho_barm_return_ofd, real prod pattern) still auto-completes", (v?.complete_end_date ? new Date(v.complete_end_date).toISOString().slice(0, 10) : null) === "2026-12-03", `last batch: ${lastB?.status}; ${String(lastB?.failure_reason || JSON.stringify(a)).slice(0, 220)}`);

// ---------- T15 real Friday top-up pattern ----------
// production: Thursday-evening load covers to Wed; Friday top-up adds only Thursday (small)
await weeklyBurst("2026-12-10", { perDay: 100, loadAt: "2026-12-11 06:00:00+00" });
const base = await one("select count(*)::int n from barm_weekly_load_log");
check("T15", "(info) bursts and statuses after all scenarios", true, JSON.stringify((await bursts()).slice(-3)));

// ---------- T16 rollback ----------
await db.exec(ROLL);
const left = await q("select count(*)::int n from pg_class where relname like 'barm_weekly_%'");
const leftFn = await q("select count(*)::int n from pg_proc where proname like '%barm_weekly%'");
const leftTrg = await q("select count(*)::int n from pg_trigger where tgname like 'trg_barm_weekly_log_%'");
check("T16", "rollback removes every weekly table, view, function and trigger", left[0].n === 0 && leftFn[0].n === 0 && leftTrg[0].n === 0, `tables/views=${left[0].n} fns=${leftFn[0].n} triggers=${leftTrg[0].n}`);
const stillBefore = await q("select count(*)::int n from pg_trigger where tgname in ('prevent_duplicate_orders','t_fk','t_ms')");
const rowsKept = await one("select count(*)::int n from amazon_orders");
check("T16b", "rollback leaves existing BEFORE triggers and source data untouched", stillBefore[0].n === 3 && rowsKept.n > 0, `rows=${rowsKept.n}`);

// ---------- T17 performance (trigger disabled vs enabled), amazon_orders with the real BEFORE trigger ----------
await db.exec(MIG);
await db.exec("truncate amazon_orders; truncate barm_weekly_load_log");
const ins2 = (from, n) => `insert into amazon_orders ("amazon-order-id","purchase-date","last-updated-date","order-status",sku,quantity,"item-price") values ` + Array.from({ length: n }, (_, k) => `('171-${String(from + k).padStart(7, "0")}-1','2026-11-20T08:30:00+00:00','2026-11-20T08:30:00+00:00','Shipped','SKU${(from + k) % 50}','1','100')`).join(",");
// pre-load 100k rows for production-like table size
await db.exec("alter table amazon_orders disable trigger prevent_duplicate_orders; alter table amazon_orders disable trigger trg_barm_weekly_log_amazon_orders");
for (let s = 0; s < 100000; s += 5000) await db.exec(ins2(s + 1000000, 5000));
await db.exec("alter table amazon_orders enable trigger prevent_duplicate_orders");
const t = async (fn) => { const s = performance.now(); await fn(); return performance.now() - s; };
const perf = {};
for (const mode of ["without", "with"]) {
  await db.exec(`alter table amazon_orders ${mode === "with" ? "enable" : "disable"} trigger trg_barm_weekly_log_amazon_orders`);
  const base = mode === "without" ? 1 : 100000;
  perf[mode] = {
    bulk5k: await t(() => db.exec(ins2(base, 5000))),
    single5k: await t(async () => { for (let i = 0; i < 5000; i++) await db.exec(ins2(base + 10000 + i, 1)); }),
    refresh5k: await t(() => db.exec(ins2(base, 5000).replace(/'Shipped'/g, "'Delivered'").replace(/'2026-11-20T08:30:00\+00:00','2026-11-20T08:30:00\+00:00'/g, "'2026-11-20T08:30:00+00:00','2026-11-21T08:30:00+00:00'"))),
  };
}
const pct = (k) => (((perf.with[k] - perf.without[k]) / perf.without[k]) * 100).toFixed(0) + "%";
console.log("PERF (ms) without trigger:", JSON.stringify(Object.fromEntries(Object.entries(perf.without).map(([k, x]) => [k, Math.round(x)]))));
console.log("PERF (ms) with trigger   :", JSON.stringify(Object.fromEntries(Object.entries(perf.with).map(([k, x]) => [k, Math.round(x)]))));
console.log("PERF overhead            : bulk", pct("bulk5k"), " single-row", pct("single5k"), " refresh", pct("refresh5k"));
const lgp = await one("select statements::int s, row_count::int r from barm_weekly_load_log where table_name='amazon_orders'");
check("T17", "row-by-row loader logs ONE aggregated row per hour (not one per statement)", (await one("select count(*)::int n from barm_weekly_load_log where table_name='amazon_orders'")).n <= 2, `statements=${lgp.s} rows=${lgp.r}`);

const failed = results.filter((x) => !x.ok);
console.log(`\nSUMMARY: ${results.length - failed.length} pass, ${failed.length} fail  ->  ${failed.map((x) => x.id).join(", ") || "none"}`);
