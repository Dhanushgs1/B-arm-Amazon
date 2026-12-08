// FC Forecast source reconciliation (2026-12-08): the sales the website reads from Supabase (fc_sales_lines(), the
// same RPC the page calls) against the raw tabs the team pasted into the manual workbook, for the workbook's own
// dates, at every stage: channel lines/units per month, SKU-wise units, product-wise months, and the forecast
// (run through the same engine with the workbook's SKUID,NAME and product list, Excel lookup).
//
//   node --experimental-strip-types scripts/fc-reconcile-db.ts "<FC_forecast_sheet_on 18.11.2026.xlsx>" <.env.local> [out dir]
//
// Read-only: one GET per one or two days with the anon key (NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY).
// Writes <out>/FC_source_reconciliation.xlsx and .md. Differences here are data-source differences, not engine ones.

import * as XLSX from "xlsx";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHANNEL_LABEL, FC_CHANNEL_ORDER, NA, runFcEngine, type FcChannel, type FcLine } from "../src/lib/fcEngine.ts";
import { readFcWorkbook } from "../src/lib/fcWorkbook.ts";

const [, , file, envPath, outDir = "docs/fc-forecast-reconciliation"] = process.argv;
if (!file || !envPath) { console.error("usage: fc-reconcile-db.ts <workbook.xlsx> <.env.local> [out dir]"); process.exit(2); }
const env = Object.fromEntries(readFileSync(envPath, "utf8").split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l))
  .map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "")]));
const URL_ = (env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || "").replace(/\/$/, "");
const KEY = env.NEXT_PUBLIC_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || "";
if (!URL_ || !KEY) { console.error("NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY missing in " + envPath); process.exit(2); }

const d = readFcWorkbook(XLSX.read(readFileSync(file), { type: "buffer" }));
const LIMIT = 1000;
const addDay = (s: string, n: number) => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function linesFor(a: string, b: string): Promise<FcLine[]> {
  const r = await fetch(`${URL_}/rest/v1/rpc/fc_sales_lines?p_from=${a}&p_to=${b}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
  if (!r.ok) throw new Error(`fc_sales_lines ${a}–${b}: HTTP ${r.status} ${await r.text()}`);
  const rows = (await r.json()) as { day: string; channel: FcChannel; sku: string | null; title: string | null; units: number | string | null }[];
  if (rows.length >= LIMIT) {
    if (a === b) throw new Error(`more than ${LIMIT - 1} lines on ${a}`);
    return [...(await linesFor(a, a)), ...(await linesFor(b, b))];
  }
  return rows.map((x) => ({ date: String(x.day).slice(0, 10), channel: x.channel, sku: x.sku, title: x.title, qty: Number(x.units ?? 0) }));
}

const from = d.months[0][0];
const to = d.months[2][1] > d.last30[1] ? d.months[2][1] : d.last30[1];
const db: FcLine[] = [];
for (let s = from; s <= to; s = addDay(s, 2)) db.push(...(await linesFor(s, addDay(s, 1) > to ? to : addDay(s, 1))));
db.sort((x, y) => x.date.localeCompare(y.date) || x.channel.localeCompare(y.channel) || (x.sku ?? "").localeCompare(y.sku ?? ""));

type Row = (string | number | null)[];
const monthOf = (date: string) => ["M1", "M2", "M3"][d.months.findIndex((m) => date >= m[0] && date <= m[1])] ?? "out";
const labels = d.months.map((m) => new Date(`${m[0]}T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" }));

// Stage 1: channel x month lines and units
const s1: Row[] = [["Channel", "Month", "Lines — workbook", "Lines — database", "Lines diff", "Units — workbook", "Units — database", "Units diff", "Status"]];
for (const ch of FC_CHANNEL_ORDER) for (let i = 0; i < 3; i++) {
  const w = d.lines3m.filter((l) => l.channel === ch && monthOf(l.date) === `M${i + 1}`);
  const b = db.filter((l) => l.channel === ch && monthOf(l.date) === `M${i + 1}`);
  const wu = w.reduce((a, l) => a + l.qty, 0), bu = b.reduce((a, l) => a + l.qty, 0);
  s1.push([CHANNEL_LABEL[ch], labels[i], w.length, b.length, b.length - w.length, wu, bu, bu - wu, w.length === b.length && wu === bu ? "PASS" : "DIFF"]);
}
for (const ch of FC_CHANNEL_ORDER) {
  const w = d.lines30.filter((l) => l.channel === ch), b = db.filter((l) => l.channel === ch && l.date >= d.last30[0] && l.date <= d.last30[1]);
  const wu = w.reduce((a, l) => a + l.qty, 0), bu = b.reduce((a, l) => a + l.qty, 0);
  s1.push([CHANNEL_LABEL[ch], `30 days ${d.last30[0]}–${d.last30[1]}`, w.length, b.length, b.length - w.length, wu, bu, bu - wu, w.length === b.length && wu === bu ? "PASS" : "DIFF"]);
}

// Stage 2: SKU-wise units per channel and month (only differences)
const key = (l: FcLine) => `${l.channel}|${l.sku ?? ""}|${monthOf(l.date)}`;
const agg = (xs: FcLine[]) => { const m = new Map<string, number>(); for (const l of xs) m.set(key(l), (m.get(key(l)) ?? 0) + l.qty); return m; };
const wa = agg(d.lines3m), ba = agg(db.filter((l) => monthOf(l.date) !== "out"));
const s2: Row[] = [["Channel", "SKU", "Month", "Units — workbook", "Units — database", "Diff"]];
for (const k of [...new Set([...wa.keys(), ...ba.keys()])].sort()) {
  const [ch, sku, m] = k.split("|");
  const w = wa.get(k) ?? 0, b = ba.get(k) ?? 0;
  if (w !== b) s2.push([CHANNEL_LABEL[ch as FcChannel], sku, labels[Number(m.slice(1)) - 1] ?? m, w, b, b - w]);
}

// Stage 3+: the forecast from database sales, with the workbook's SKUID,NAME and product list (Excel lookup)
const fromDb = runFcEngine({ lines: db, map: d.map, products: d.products, months: d.months, last30: d.last30, mode: "excel", addMissingProducts: false });
const fromWb = runFcEngine({ lines: d.lines3m, lines30: d.lines30, map: d.map, products: d.products, months: d.months, last30: d.last30, mode: "excel", addMissingProducts: false });
const s3: Row[] = [["Product", ...labels.flatMap((l) => [`${l} — workbook`, `${l} — database`]), "Peak — wb", "Peak — db", "Last 30 — wb", "Last 30 — db", "Min stock — wb", "Min stock — db", "Min stock diff", "Status"]];
let pass = 0;
fromWb.forecast.forEach((w, i) => {
  const b = fromDb.forecast[i];
  const ok = w.months.every((v, j) => v === b.months[j]) && w.peak === b.peak && w.last30 === b.last30 && w.minStock === b.minStock;
  if (ok) pass++;
  s3.push([w.product, ...w.months.flatMap((v, j) => [v, b.months[j]]), w.peak, b.peak, w.last30, b.last30, w.minStock, b.minStock,
    typeof w.minStock === "number" && typeof b.minStock === "number" ? b.minStock - w.minStock : "n/a", ok ? "PASS" : "DIFF"]);
});

mkdirSync(outDir, { recursive: true });
const out = XLSX.utils.book_new();
const add = (n: string, rows: Row[]) => XLSX.utils.book_append_sheet(out, XLSX.utils.aoa_to_sheet(rows), n);
add("SUMMARY", [
  ["FC Forecast — database sales vs the workbook's raw tabs"], ["Workbook", file.split(/[\\/]/).pop() ?? file], ["Supabase", URL_],
  ["Window", `${from} to ${to}`], ["Database lines read", db.length], ["Workbook lines (3 months)", d.lines3m.length],
  ["Channel-month checks passed", `${s1.slice(1).filter((r) => r[8] === "PASS").length} / ${s1.length - 1}`],
  ["SKU-month rows with a different quantity", s2.length - 1], ["Products with identical forecast", `${pass} / ${fromWb.forecast.length}`],
  ["#N/A units from database sales (3 months)", fromDb.allInOne3m.filter((r) => r.name === NA).reduce((a, r) => a + r.qty, 0)],
]);
add("CHANNEL MONTHS", s1);
add("SKU DIFFERENCES", s2);
add("PRODUCT FORECAST", s3);
XLSX.writeFile(out, join(outDir, "FC_source_reconciliation.xlsx"));
const md = [
  "# FC Forecast — database sales vs the workbook's raw tabs", "",
  `Window ${from} – ${to}; database lines ${db.length}; workbook lines ${d.lines3m.length}.`, "",
  "| Channel | Month | Lines wb | Lines db | Units wb | Units db | Status |", "|---|---|---:|---:|---:|---:|---|",
  ...s1.slice(1).map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} | ${r[3]} | ${r[5]} | ${r[6]} | ${r[8]} |`), "",
  `SKU-month rows with a different quantity: ${s2.length - 1}. Products with an identical forecast: ${pass} / ${fromWb.forecast.length}.`, "",
  "Details: FC_source_reconciliation.xlsx (CHANNEL MONTHS, SKU DIFFERENCES, PRODUCT FORECAST).",
];
writeFileSync(join(outDir, "FC_source_reconciliation.md"), md.join("\n"));
console.log(`db lines ${db.length}; channel-month PASS ${s1.slice(1).filter((r) => r[8] === "PASS").length}/${s1.length - 1}; sku diffs ${s2.length - 1}; products ${pass}/${fromWb.forecast.length}`);
