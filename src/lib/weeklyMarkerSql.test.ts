import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const up = readFileSync("supabase/proposed/weekly_upload_completion_marker_20261202.sql", "utf8");
const down = readFileSync("supabase/proposed/weekly_upload_completion_marker_20261202_rollback.sql", "utf8");
const code = up.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

test("migration never names a daily-upload table; config and function reject them", () => {
  assert.equal(/barm_daily_[a-z_]+/.test(code.replace(/!~\*\s*'\^barm_daily_'/g, "")), false);
  assert.ok(up.includes("check (table_name !~* '^barm_daily_')"));
  assert.ok(up.includes("daily-upload tables are never weekly sources"));
});
test("no cron, no triggers, no row-level monitoring", () => {
  assert.equal(/create trigger|cron\.schedule|for each (row|statement)|barm_weekly_monitor|lag_days/i.test(code), false);
});
test("every object the migration creates is dropped by the rollback", () => {
  const names = [...up.matchAll(/create (?:or replace )?(?:table|view|function) (?:public\.)?([a-z_0-9]+)/g)].map((m) => m[1]);
  assert.ok(names.length >= 8);
  for (const n of names) assert.ok(down.includes(n), `rollback misses ${n}`);
});
test("both write entry points check a Vault secret; internals are not callable by app roles", () => {
  for (const f of ["barm_weekly_complete", "barm_weekly_manual_complete"]) {
    const body = up.slice(up.indexOf(`function public.${f}`), up.indexOf("end $$;", up.indexOf(`function public.${f}`)));
    assert.ok(body.includes("_barm_weekly_secret_ok"), f);
  }
  assert.ok(up.includes("'weekly_upload_bot_secret'"));
  assert.ok(/revoke all on function public\._barm_weekly_secret_ok/.test(up));
});
test("a failed batch is inserted first and only flipped to complete when every source passes", () => {
  assert.ok(/values \(v_end, 'failed'/.test(up));
  assert.ok(up.includes("case when v_ok then 'complete' else 'failed' end"));
});
test("manual route is guarded; no route runs or accepts daily tables", () => {
  const close = readFileSync("src/pages/api/weekly-upload/close.ts", "utf8");
  assert.ok(close.includes("checkSessionOrInternal"));
  assert.equal(/barm_daily_/.test(close), false);
});
