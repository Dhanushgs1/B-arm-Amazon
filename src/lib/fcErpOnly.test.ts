// Regression guard: FC Forecast must never depend on daily-upload data (user rule, 15 Dec 2026).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fcSourceViolations, FC_APPROVED_SOURCES } from "./fcForecastRules.ts";

const DAILY = /barm_daily_|barm_flipkart_order_report|barm_flipkart_fsn_report|flipkartDailyOrders|dailyOrderFallback|fetchMis(Fk|Amazon)Orders/;
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((l) => !/^\s*(\/\/|--)/.test(l)).join("\n").replace(/\s--[^\n]*/g, "");

test("approved source list names no daily table", () => {
  for (const list of Object.values(FC_APPROVED_SOURCES)) for (const s of list) assert.doesNotMatch(s, DAILY);
});

test("daily sources reported by the database are violations", () => {
  const live = [
    { channel: "amazon", source: "amazon_orders", max_day: "2026-12-10" },
    { channel: "amazon", source: "barm_daily_am_orders", max_day: "2026-12-13" },
    { channel: "flipkart", source: "barm_flipkart_order_report", max_day: "2026-12-13" },
    { channel: "meesho", source: "barm_daily_ms_barm_orders", max_day: "2026-12-13" },
  ];
  assert.deepEqual(fcSourceViolations(live), ["amazon: barm_daily_am_orders", "flipkart: barm_flipkart_order_report", "meesho: barm_daily_ms_barm_orders"]);
  assert.deepEqual(fcSourceViolations([
    { channel: "amazon", source: "amazon_orders", max_day: null }, { channel: "flipkart", source: "fk_orders", max_day: null },
    { channel: "meesho", source: "meesho_barm_ord", max_day: null }, { channel: "sellerflex", source: "barm_sellerflex_shipments", max_day: null },
    { channel: "website", source: "barm_shopify_orders_summary", max_day: null },
  ]), []);
});

test("FC TypeScript files reference no daily table or daily loader", () => {
  const dir = fileURLToPath(new URL("./", import.meta.url));
  const files = readdirSync(dir).filter((f) => /^fc[A-Z].*\.ts$/.test(f) && !f.endsWith(".test.ts"));
  assert.ok(files.length >= 6);
  for (const f of files) assert.doesNotMatch(strip(readFileSync(dir + f, "utf8")), DAILY, f);
});

test("ERP-only FC SQL migration reads no daily table", () => {
  const dir = fileURLToPath(new URL("../../supabase/migrations/", import.meta.url));
  const f = readdirSync(dir).find((x) => x.includes("fc_erp_only"));
  assert.ok(f, "migration file present");
  const sql = strip(readFileSync(dir + f, "utf8"));
  assert.doesNotMatch(sql, DAILY);
  for (const t of ["amazon_orders", "fk_orders", "meesho_barm_ord", "barm_sellerflex_shipments"]) assert.match(sql, new RegExp(t));
});
