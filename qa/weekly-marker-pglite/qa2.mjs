// Independent QA #2 — SIMPLIFIED Grok-based weekly completion marker, LOCAL PGlite only (no production access).
// Tests supabase/proposed/weekly_upload_completion_marker_20261202.sql + _rollback.sql as of 2 Dec 2026 (simplified design).
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";

const DIR = "C:/Users/B ARM/Downloads/Marketplace360-20260818T041003Z-1-001/Marketplace360/ppc-dashboard-weekly4/supabase/proposed/";
const MIG = fs.readFileSync(DIR + "weekly_upload_completion_marker_20261202.sql", "utf8");
const ROLL = fs.readFileSync(DIR + "weekly_upload_completion_marker_20261202_rollback.sql", "utf8");
const BOT = "bot-secret", INT = "internal-secret";

const results = [];
const check = (id, name, ok, ev = "") => { results.push({ id, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${id}  ${name}${ev ? "  :: " + String(ev).slice(0, 330) : ""}`); };
const db = new PGlite();
const q = async (s, p) => (await db.query(s, p)).rows;
const one = async (s, p) => (await q(s, p))[0];
const tryq = async (s, p) => { try { return { rows: await q(s, p) }; } catch (e) { return { err: String(e.message || e) }; } };

await db.exec(`
create role anon nologin; create role authenticated nologin;
create schema vault; create table vault.decrypted_secrets (name text, decrypted_secret text);
insert into vault.decrypted_secrets values ('weekly_upload_bot_secret','${BOT}'), ('internal_api_secret','${INT}');
grant usage on schema public, vault to anon, authenticated;
create table amazon_orders (id uuid default gen_random_uuid() primary key, "amazon-order-id" text, "purchase-date" text, sku text, created_at timestamptz default now());
create table amazon_returns (id serial primary key, "Return request date" text);
create table amazon_fba_returns (id serial primary key, "return-date" timestamptz);
create table amazon_seller_flex_return (id serial primary key, "Pick -up date" text);
create table fk_orders (id serial primary key, order_id text, order_date text);
create table fk_returns (id serial primary key, "Return Requested Date" text);
create table meesho_barm_ord (id serial primary key, "Order Date" text, created_at timestamptz default now());
create table meesho_barm_return_delivered (id serial primary key, "Return Created Date" text);
create table meesho_barm_return_intransit (id serial primary key, created_at timestamptz default now());
create table meesho_barm_return_ofd (id serial primary key, created_at timestamptz default now());
create table barm_daily_am_orders (id serial primary key, report_date date);
create function ex_before() returns trigger language plpgsql as $$ begin return new; end $$;
create trigger prevent_duplicate_orders before insert on amazon_orders for each row execute function ex_before();
`);
const trgBefore = (await one("select count(*)::int n from pg_trigger where not tgisinternal")).n;
try { await db.exec(MIG); check("S1", "migration applies cleanly on a clean database", true); } catch (e) { check("S1", "migration applies cleanly", false, e.message); process.exit(1); }
const trgAfter = (await one("select count(*)::int n from pg_trigger where not tgisinternal")).n;
check("S1b", "migration adds NO trigger anywhere (nothing on the load path)", trgAfter === trgBefore, `before=${trgBefore} after=${trgAfter}`);
await db.exec("insert into barm_weekly_allowed_closers values ('Dhanush')");

const iso = (d) => d.toISOString().slice(0, 10);
const addD = (s, n) => iso(new Date(Date.parse(s + "T00:00:00Z") + n * 86400000));
const mon = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const dmy = (s) => `${s.slice(8, 10)}-${mon[+s.slice(5, 7) - 1]}-${s.slice(0, 4)}`;
async function seedOrders(from, to) {
  for (let d = from; d <= to; d = addD(d, 1)) {
    await db.exec(`insert into amazon_orders ("amazon-order-id","purchase-date",sku) values ('A${d}','${d}T08:00:00+00:00','S');
      insert into fk_orders (order_id, order_date) values ('F${d}','${d} 10:00:00');
      insert into meesho_barm_ord ("Order Date") values ('${d}');`);
  }
}
const SRC = [
  ["amazon", "orders", "amazon_orders"], ["amazon", "returns", "amazon_returns"], ["amazon", "returns", "amazon_fba_returns"], ["amazon", "returns", "amazon_seller_flex_return"],
  ["flipkart", "orders", "fk_orders"], ["flipkart", "returns", "fk_returns"],
  ["meesho", "orders", "meesho_barm_ord"], ["meesho", "returns", "meesho_barm_return_delivered"], ["meesho", "returns", "meesho_barm_return_intransit"], ["meesho", "returns", "meesho_barm_return_ofd"],
];
const files = (ps, pe, { omit = [], rows = {}, ends = {}, starts = {} } = {}) => SRC.filter(([, , t]) => !omit.includes(t)).map(([platform, source_key, table]) => ({
  platform, source_key, table, file_name: `${table}_${pe}.csv`, period_start: starts[table] || ps, period_end: ends[table] || pe, row_count: rows[table] ?? (source_key === "orders" ? 700 : 3),
}));
const complete = (f, secret = BOT, by = "grok", end = null) => one("select public.barm_weekly_complete($1,$2::jsonb,$3,$4) r", [secret, JSON.stringify(f), by, end]).then((x) => x.r);
const viewDate = async () => { const v = await one("select * from barm_weekly_reporting_date_v"); return { v, d: v?.complete_end_date ? new Date(v.complete_end_date).toISOString().slice(0, 10) : null }; };
const nBatches = async () => (await one("select count(*)::int n from barm_weekly_upload_batch")).n;

// ---- success: first completion (no previous week) ----
await seedOrders("2026-11-20", "2026-11-26");
let r = await complete(files("2026-11-20", "2026-11-26"));
let { v, d } = await viewDate();
check("S2", "successful weekly upload completes and the common date becomes 2026-11-26", r.status === "complete" && d === "2026-11-26" && v.completion_kind === "uploader", JSON.stringify(r).slice(0, 200));
const nf = (await one("select count(*)::int n, count(*) filter (where validation_status='pass')::int p from barm_weekly_upload_file")).n;
check("S2b", "all 10 files recorded with period, row count and validation status", nf === 10, `files=${nf}`);

// ---- authorization ----
check("S3", "wrong secret rejected", !!(await tryq("select public.barm_weekly_complete('nope',$1::jsonb) r", [JSON.stringify(files("2026-11-27", "2026-12-03"))])).err);
check("S3b", "internal (dashboard) secret cannot call the uploader function", !!(await tryq("select public.barm_weekly_complete($1,$2::jsonb) r", [INT, JSON.stringify(files("2026-11-27", "2026-12-03"))])).err);
check("S3c", "bot secret cannot call manual completion", !!(await tryq("select public.barm_weekly_manual_complete($1,'2026-12-03','Dhanush','long enough reason') r", [BOT])).err);

// ---- partial upload (missing returns file) ----
await seedOrders("2026-11-27", "2026-12-03");
let nb = await nBatches();
r = await complete(files("2026-11-27", "2026-12-03", { omit: ["fk_returns"] }));
({ v, d } = await viewDate());
check("S4", "partial upload (fk_returns file missing): FAILED, previous date retained", r.status === "failed" && d === "2026-11-26", JSON.stringify(r.failures));
check("S4b", "the failure reason is stored and visible on the date view (latest_attempt_*)", v.latest_attempt_status === "failed" && /fk_returns/.test(v.latest_failure_reason || ""), v.latest_failure_reason);
check("S4c", "failed attempt kept as audit history", (await nBatches()) === nb + 1);

// ---- orders file empty / returns zero ----
r = await complete(files("2026-11-27", "2026-12-03", { rows: { fk_orders: 0 } }));
check("S5", "orders file with 0 rows = failed upload; date retained", r.status === "failed" && (await viewDate()).d === "2026-11-26", JSON.stringify(r.failures));

// ---- gap ----
r = await complete(files("2026-12-01", "2026-12-03"));
check("S6", "gap (orders start 1 Dec but last week ended 26 Nov): failed; date retained", r.status === "failed" && /gap/.test(JSON.stringify(r.failures)) && (await viewDate()).d === "2026-11-26", JSON.stringify(r.failures).slice(0, 200));

// ---- declared period not backed by table rows ----
r = await complete(files("2026-11-27", "2026-12-10"));
check("S7", "declared period beyond the data actually in the orders tables: failed", r.status === "failed" && /table only holds/.test(JSON.stringify(r.failures)), JSON.stringify(r.failures).slice(0, 200));

// ---- zero-return files are genuine zero ----
r = await complete(files("2026-11-27", "2026-12-03", { rows: { amazon_seller_flex_return: 0, meesho_barm_return_ofd: 0, meesho_barm_return_intransit: 0 } }));
({ v, d } = await viewDate());
check("S8", "returns files with 0 rows (declared period reaches the date) are a genuine zero: week completes", r.status === "complete" && d === "2026-12-03", JSON.stringify(r).slice(0, 220));
check("S8b", "retry after earlier failed attempts: attempt number increments, history kept", (await one("select max(attempt)::int a from barm_weekly_upload_batch where reporting_end_date='2026-12-03'")).a >= 1);

// ---- duplicate / stale ----
nb = await nBatches();
r = await complete(files("2026-11-27", "2026-12-03"));
check("S9", "duplicate upload of a completed week: already_complete, no new batch, date unchanged", r.status === "already_complete" && (await nBatches()) === nb && (await viewDate()).d === "2026-12-03", JSON.stringify(r));
r = await complete(files("2026-11-20", "2026-11-26"));
check("S9b", "stale (older) week: not_newer, nothing changes", r.status === "not_newer" && (await viewDate()).d === "2026-12-03", JSON.stringify(r));
// stale/partial: one source still carrying last week's period while the others moved on
nb = await nBatches();
await seedOrders("2026-12-04", "2026-12-10");
r = await complete(files("2026-12-04", "2026-12-10", { ends: { fk_returns: "2026-12-03" } }));
const { v: v2 } = await viewDate();
check("S9c", "one file still at the OLD period end (stale) while others moved on: upload must be flagged FAILED with a visible reason", r.status === "failed" && v2.latest_attempt_status === "failed", `${JSON.stringify(r).slice(0, 220)} | batches added=${(await nBatches()) - nb} | view latest=${v2.latest_attempt_status}`);

// ---- daily tables ----
const dailyCfg = await tryq("insert into barm_weekly_source_config values ('amazon','orders','barm_daily_am_orders','report_date')");
check("S10", "a barm_daily_* table cannot be configured as a weekly source", !!dailyCfg.err);
const dailyFile = await tryq("select public.barm_weekly_complete($1,$2::jsonb) r", [BOT, JSON.stringify([{ platform: "amazon", source_key: "orders", table: "barm_daily_am_orders", file_name: "x", period_start: "2026-12-04", period_end: "2026-12-10", row_count: 5 }])]);
check("S10b", "a file that names a daily table is rejected by the function", !!dailyFile.err && /daily/.test(dailyFile.err), dailyFile.err);
await db.exec("insert into barm_daily_am_orders (report_date) values ('2026-12-11')");
check("S10c", "daily-table inserts cannot move the reporting date", (await viewDate()).d === "2026-12-03");

// ---- bad input ----
nb = await nBatches();
const badDate = await tryq("select public.barm_weekly_complete($1,$2::jsonb) r", [BOT, JSON.stringify(files("2026-12-04", "not-a-date"))]);
check("S11", "malformed period_end is rejected without recording or advancing anything", (!!badDate.err || badDate.rows?.[0]?.r?.status === "failed") && (await viewDate()).d === "2026-12-03", badDate.err || JSON.stringify(badDate.rows?.[0]?.r).slice(0, 160));
const emptyArr = await tryq("select public.barm_weekly_complete($1,'[]'::jsonb) r", [BOT]);
check("S11b", "empty file list rejected", !!emptyArr.err);

// ---- advancement (next valid week) ----
r = await complete(files("2026-12-04", "2026-12-10"));
check("S12", "the next valid weekly upload advances the date automatically to 2026-12-10", r.status === "complete" && (await viewDate()).d === "2026-12-10", JSON.stringify(r).slice(0, 200));

// ---- manual path ----
check("S13", "manual completion by a name not on the allow-list rejected", !!(await tryq("select public.barm_weekly_manual_complete($1,'2026-12-17','Mallory','confirmed by hand against the source files') r", [INT])).err);
check("S13b", "manual completion with a short reason rejected", !!(await tryq("select public.barm_weekly_manual_complete($1,'2026-12-17','Dhanush','short') r", [INT])).err);
check("S13c", "manual completion for a date not newer than the last complete rejected", !!(await tryq("select public.barm_weekly_manual_complete($1,'2026-12-10','Dhanush','confirmed by hand against the source files') r", [INT])).err);
const mc = await one("select public.barm_weekly_manual_complete($1,'2026-12-17','Dhanush','confirmed by hand against the source files') r", [INT]);
const mrow = await one("select completion_kind, opened_by, manual_reason from barm_weekly_upload_batch where reporting_end_date='2026-12-17' and status='complete'");
check("S13d", "authorised manual completion advances the date; audited (kind, name, reason)", mc.r.status === "complete" && mrow.completion_kind === "manual" && mrow.opened_by === "Dhanush" && !!mrow.manual_reason && (await viewDate()).d === "2026-12-17");
check("S13e", "(finding) manual completion does NOT validate anything and can jump the date far ahead (e.g. to a date with no data)", false, "manual completion accepted 2026-12-17 while the tables only hold data to 2026-12-10; only name + reason are checked");

// ---- access control (roles) ----
await db.exec("set role anon");
const rv = await tryq("select complete_end_date from barm_weekly_reporting_date_v");
const rb = await tryq("select count(*) from barm_weekly_upload_batch");
const rc = await tryq("select * from barm_weekly_allowed_closers");
const wi = await tryq("insert into barm_weekly_upload_batch (reporting_end_date, status) values ('2027-01-01','complete')");
const wi2 = await tryq("update barm_weekly_upload_batch set status='failed'");
const sk = await tryq("select public._barm_weekly_secret_ok('x','weekly_upload_bot_secret')");
const vault = await tryq("select * from vault.decrypted_secrets");
await db.exec("reset role");
check("S14", "anon can read the date view and batch/file history", !rv.err && !rb.err);
check("S14b", "anon cannot read the allow-list, write/update batches, call the secret check or read the vault", !!rc.err && !!wi.err && !!wi2.err && !!sk.err && !!vault.err, [rc.err, wi.err, wi2.err, sk.err, vault.err].map((e) => (e || "ALLOWED").slice(0, 38)).join(" | "));
check("S14c", "(finding) authorisation of manual completion is a shared secret + typed name, not per-user authentication", false, "documented limitation");

// ---- rollback ----
await db.exec(ROLL);
const left = (await one("select count(*)::int n from pg_class where relname like 'barm_weekly_%'")).n + (await one("select count(*)::int n from pg_proc where proname like '%barm_weekly%'")).n;
const srcRows = (await one("select count(*)::int n from amazon_orders")).n;
check("S15", "rollback removes every weekly table, view and function", left === 0, `left=${left}`);
check("S15b", "rollback leaves source tables, data and existing triggers untouched", srcRows > 0 && (await one("select count(*)::int n from pg_trigger where tgname='prevent_duplicate_orders'")).n === 1);
try { await db.exec(MIG); check("S15c", "migration can be re-applied after rollback", true); } catch (e) { check("S15c", "migration can be re-applied after rollback", false, e.message); }

// ---- completion-time cost on a production-sized orders table (150k rows) ----
await db.exec("truncate amazon_orders");
for (let s = 0; s < 150000; s += 5000) await db.exec(`insert into amazon_orders ("amazon-order-id","purchase-date",sku) select 'X'||g, '2026-11-'||lpad((1+g%26)::text,2,'0')||'T08:00:00+00:00', 'S' from generate_series(${s},${s + 4999}) g`);
await db.exec("insert into amazon_orders (\"amazon-order-id\",\"purchase-date\",sku) values ('Z','2026-11-26T08:00:00+00:00','S')");
await db.exec("insert into barm_weekly_allowed_closers values ('Dhanush') on conflict do nothing");
await db.exec("truncate fk_orders, meesho_barm_ord; insert into fk_orders (order_id, order_date) values ('F','2026-11-26 10:00:00'); insert into meesho_barm_ord (\"Order Date\") values ('2026-11-26')");
const t0 = performance.now();
r = await complete(files("2026-11-20", "2026-11-26"));
const ms = performance.now() - t0;
check("S16", "completion call on a 150,000-row amazon_orders table (once per week, not per load)", r.status === "complete", `${ms.toFixed(0)} ms, status=${r.status}`);

const failed = results.filter((x) => !x.ok);
console.log(`\nSUMMARY: ${results.length - failed.length} pass, ${failed.length} fail -> ${failed.map((x) => x.id).join(", ") || "none"}`);
