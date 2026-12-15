import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import * as XLSX from "xlsx";
import { dedupeExactAdRows, adDedupeNote, canonicalRow } from "./adUploadDedupeRules.ts";

// ── Pure rule ──────────────────────────────────────────────────────────────────────────────────────────
const key = (r: Record<string, unknown>) => [r.d, r.c, r.s].join("|");
const spend = (r: Record<string, unknown>) => Number(r.spend) || 0;

test("whole-row repeats are skipped and reported with their spend", () => {
  const a = { d: "2026-12-01", c: "C1", s: "SKU1", spend: 10, raw: { Date: "2026-12-01", Spend: "10" } };
  const r = dedupeExactAdRows([a, { ...a, raw: { ...a.raw } }, { ...a }], key, spend);
  assert.equal(r.rows.length, 1);
  assert.equal(r.duplicates, 2);
  assert.equal(r.duplicateSpend, 20);
  assert.match(adDedupeNote(r, (n) => `₹${n}`), /2 exact duplicate rows/);
});

test("rows sharing a business key but differing in any column are kept (Flipkart stub + named split)", () => {
  const stub = { d: "2026-09-01", c: "OTZ", s: "B-PPBELT-GREEN", spend: 0, raw: { "Product Name": "", Views: 6 } };
  const named = { d: "2026-09-01", c: "OTZ", s: "B-PPBELT-GREEN", spend: 3.8, raw: { "Product Name": "Belt", Views: 121 } };
  const r = dedupeExactAdRows([stub, named], key, spend);
  assert.equal(r.rows.length, 2);
  assert.equal(r.duplicates, 0);
  assert.equal(r.sameKeyKept, 2);
});

test("different campaigns / days with identical figures are never merged; key order and padding do not matter", () => {
  const rows = [
    { d: "2026-12-01", c: "C1", s: "S", spend: 5, raw: { a: 1 } },
    { d: "2026-12-01", c: "C2", s: "S", spend: 5, raw: { a: 1 } },
    { d: "2026-12-02", c: "C1", s: "S", spend: 5, raw: { a: 1 } },
  ];
  assert.equal(dedupeExactAdRows(rows, key, spend).rows.length, 3);
  assert.equal(canonicalRow({ b: " x ", a: 1 }), canonicalRow({ a: 1, b: "x" }));
});

// ── Repeated uploads through the real uploader, against an in-memory Supabase ───────────────────────────
const SRC_POSIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const FAKE = fs.mkdtempSync(path.join(os.tmpdir(), "adup-")).replace(/\\/g, "/");
fs.writeFileSync(`${FAKE}/amazonReportUpload.ts`, `
export const DB = { tables: {}, nextId: 1 };
const rowsOf = (t) => (DB.tables[t] ||= []);
function builder(table) {
  return {
    delete() {
      const f = [];
      const q = {
        in(c, v) { f.push((r) => v.includes(r[c])); return q; },
        eq(c, v) { f.push((r) => String(r[c]) === String(v)); return q; },
        gte(c, v) { f.push((r) => String(r[c]) >= v); return q; },
        lte(c, v) { f.push((r) => String(r[c]) <= v); return q; },
        then(res) { DB.tables[table] = rowsOf(table).filter((r) => !f.every((x) => x(r))); res({ error: null }); },
      };
      return q;
    },
    insert(part) { for (const r of part) rowsOf(table).push({ id: DB.nextId++, ...r }); return Promise.resolve({ error: null }); },
    upsert(part, { onConflict }) {
      const cols = onConflict.split(",");
      for (const r of part) {
        const k = (x) => cols.map((c) => x[c]).join("|");
        const i = rowsOf(table).findIndex((x) => k(x) === k(r));
        if (i >= 0) rowsOf(table)[i] = { ...rowsOf(table)[i], ...r }; else rowsOf(table).push({ id: DB.nextId++, ...r });
      }
      return Promise.resolve({ error: null });
    },
  };
}
export const supabasePublic = { from: (t) => builder(t) };
export function dedupeExactRows(rows) { const seen = new Set(); return rows.filter((r) => { const k = JSON.stringify(r); if (seen.has(k)) return false; seen.add(k); return true; }); }
`);
const jiti = createJiti(import.meta.url, { alias: { "@/lib/amazonReportUpload": `${FAKE}/amazonReportUpload.ts`, "@/": `${SRC_POSIX}/` } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const up: any = jiti(`${SRC_POSIX}/lib/combinedAdSpendUpload.ts`);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const DB = (jiti(`${FAKE}/amazonReportUpload.ts`) as any).DB;

const FK_HEAD = ["Date", "Campaign ID", "Campaign Name", "AdGroup ID", "AdGroup Name", "Sku Id", "Product Name", "Views", "Clicks", "Direct Units Sold", "Indirect Units Sold", "Total Revenue (Rs.)", "Conversion Rate", "ROI", "Ad Spend"];
const fk = (date: string, camp: string, ag: string, sku: string, prod: string, views: number, spendV: number) =>
  [date, camp, `Name ${camp}`, `AG-${ag}`, ag, sku, prod, views, 1, 0, 0, 0, 0, 0, spendV];
const MS_HEAD = ["Date", "Campaign name", "Product", "SKU ID", "Spend", "Views", "Clicks", "Orders by ad"];
const ms = (date: string, camp: string, prod: string, sku: string, spendV: number) => [date, camp, prod, sku, spendV, 100, 3, 1];

function fileOf(sheets: Record<string, unknown[][]>) {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" });
  return { arrayBuffer: async () => buf } as unknown as File;
}
const reset = () => { DB.tables = {}; DB.nextId = 1; };
const count = (t: string) => (DB.tables[t] || []).length;
const sum = (t: string, col: string) => Math.round((DB.tables[t] || []).reduce((s: number, r: Record<string, unknown>) => s + (Number(r[col]) || 0), 0) * 100) / 100;

test("Flipkart ads: the same file uploaded three times leaves the tables unchanged", async () => {
  reset();
  const f = fileOf({ "FK ads": [FK_HEAD, fk("2026-12-01", "C1", "Baby", "S1", "P1", 50, 10), fk("2026-12-01", "C2", "Baby", "S1", "P1", 40, 7), fk("2026-12-02", "C1", "Baby", "S1", "P1", 60, 12)] });
  await up.uploadCombinedWorkbook(f);
  const first = [count("barm_daily_fk_ads"), count("barm_flipkart_fsn_report"), sum("barm_daily_fk_ads", "ad_spend"), sum("barm_flipkart_fsn_report", "ad_spend")];
  await up.uploadCombinedWorkbook(f);
  await up.uploadCombinedWorkbook(f);
  assert.deepEqual(first, [3, 3, 29, 29]);
  assert.deepEqual([count("barm_daily_fk_ads"), count("barm_flipkart_fsn_report"), sum("barm_daily_fk_ads", "ad_spend"), sum("barm_flipkart_fsn_report", "ad_spend")], first);
});

test("Flipkart ads: a line repeated inside the file is stored once, reported, and not summed twice", async () => {
  reset();
  const dup = fk("2026-12-01", "C1", "Baby", "S1", "P1", 50, 10);
  const r = await up.uploadCombinedWorkbook(fileOf({ "FK ads": [FK_HEAD, dup, [...dup], fk("2026-12-01", "C2", "Baby", "S1", "P1", 40, 7)] }));
  assert.equal(count("barm_daily_fk_ads"), 2);
  assert.equal(sum("barm_daily_fk_ads", "ad_spend"), 17);
  assert.equal(sum("barm_flipkart_fsn_report", "ad_spend"), 17); // FSN merge-and-sum no longer doubles the repeated line
  const out = r.results.find((x: { sheet: string }) => x.sheet === "FK ads");
  assert.match(out.detail, /1 exact duplicate row repeated in the file skipped/);
  assert.equal(out.status, "ok");
});

test("Flipkart ads: the stub + named split rows are BOTH kept in the daily table and merged in the FSN table", async () => {
  reset();
  const stub = fk("2026-09-01", "OTZ", "Baby Care", "B-PPBELT-GREEN", "", 6, 0);
  const named = fk("2026-09-01", "OTZ", "Baby Care", "B-PPBELT-GREEN", "Belt", 121, 3.8);
  await up.uploadCombinedWorkbook(fileOf({ "FK ads": [FK_HEAD, stub, named] }));
  assert.equal(count("barm_daily_fk_ads"), 2);
  assert.equal(sum("barm_daily_fk_ads", "ad_spend"), 3.8);
  assert.equal(count("barm_flipkart_fsn_report"), 1);
  assert.equal(sum("barm_flipkart_fsn_report", "views"), 127); // existing merge-before-upsert behaviour, unchanged
});

test("Flipkart ads: an overlapping later file replaces the shared day, never doubling it", async () => {
  reset();
  await up.uploadCombinedWorkbook(fileOf({ "FK ads": [FK_HEAD, fk("2026-12-01", "C1", "B", "S1", "P", 50, 10), fk("2026-12-02", "C1", "B", "S1", "P", 50, 11)] }));
  await up.uploadCombinedWorkbook(fileOf({ "FK ads": [FK_HEAD, fk("2026-12-02", "C1", "B", "S1", "P", 50, 11), fk("2026-12-03", "C1", "B", "S1", "P", 50, 12)] }));
  assert.equal(count("barm_daily_fk_ads"), 3);
  assert.equal(sum("barm_daily_fk_ads", "ad_spend"), 33);
  assert.equal(sum("barm_flipkart_fsn_report", "ad_spend"), 33);
});

test("Meesho ads: repeated upload is idempotent; a line repeated in the file is stored once; separate campaigns/products are kept", async () => {
  reset();
  const a = ms("2026-12-01", "Camp A", "Brush", "B-SENBR", 20);
  const f = fileOf({ "MS BARM ads": [MS_HEAD, a, [...a], ms("2026-12-01", "Camp B", "Brush", "B-SENBR", 20), ms("2026-12-01", "Camp A", "Ball", "B-SENBR", 20), ms("2026-12-02", "Camp A", "Brush", "B-SENBR", 20)] });
  const r = await up.uploadCombinedWorkbook(f);
  assert.equal(count("barm_daily_ms_barm_ads"), 4); // 5 rows - 1 exact repeat; same figures on other campaign / product / day all kept
  assert.equal(sum("barm_daily_ms_barm_ads", "spend"), 80);
  assert.match(r.results.find((x: { sheet: string }) => x.sheet === "MS BARM ads").detail, /1 exact duplicate row repeated in the file skipped/);
  await up.uploadCombinedWorkbook(f);
  await up.uploadCombinedWorkbook(f);
  assert.equal(count("barm_daily_ms_barm_ads"), 4);
  assert.equal(sum("barm_daily_ms_barm_ads", "spend"), 80);
});
