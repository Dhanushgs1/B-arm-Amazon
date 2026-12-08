/* eslint-disable @typescript-eslint/no-explicit-any -- read-only diagnostic script over loosely typed API rows */
// FC weekly job dry run on the live B-ARM data (read-only): real reads, the real job (src/lib/fcWeekly.ts), but the
// snapshot, storage upload and mail are captured to files instead of written or sent.
//   NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/fc-weekly-dryrun.ts <.env> <out dir> [yesterday YYYY-MM-DD]
import * as XLSX from "xlsx";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FcChannel, FcLine } from "../src/lib/fcEngine.ts";
import { runFcWeekly, type FcSnapshotRecord } from "../src/lib/fcWeekly.ts";
import { buildFcWorkbook, readFcWorkbook } from "../src/lib/fcWorkbook.ts";
import { fcWeeklyAsOf, runFcForecast, fcWindows } from "../src/lib/fcForecastRun.ts";
const [, , envPath, out, yest = "2026-12-07"] = process.argv;
mkdirSync(out, { recursive: true });
const env = Object.fromEntries(readFileSync(envPath, "utf8").split(/\n/).filter((l) => l.includes("=")).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).trim()]));
const U = env.NEXT_PUBLIC_SUPABASE_URL, H = { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
const add = (s: string, n: number) => new Date(Date.parse(s + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
let calls = 0;
const get = async (p: string) => { calls++; const r = await fetch(U + p, { headers: H }); if (!r.ok) throw new Error(`${p}: ${r.status} ${await r.text()}`); return r.json(); };
async function lines(from: string, to: string): Promise<FcLine[]> {
  const chunks: [string, string][] = []; for (let d = from; d <= to; d = add(d, 2)) chunks.push([d, add(d, 1) > to ? to : add(d, 1)]);
  const res: FcLine[][] = new Array(chunks.length); let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (next < chunks.length) { const i = next++; const [a, b] = chunks[i];
    const rows = await get(`/rest/v1/rpc/fc_sales_lines?p_from=${a}&p_to=${b}`); if (rows.length >= 1000) throw new Error("row cap " + a);
    res[i] = rows.map((x: any) => ({ date: String(x.day).slice(0, 10), channel: x.channel as FcChannel, sku: x.sku, title: x.title, qty: Number(x.units ?? 0) })); } }));
  return res.flat().sort((x, y) => x.date.localeCompare(y.date) || x.channel.localeCompare(y.channel) || (x.sku ?? "").localeCompare(y.sku ?? "") || (x.title ?? "").localeCompare(y.title ?? "") || x.qty - y.qty);
}
async function mapRows() { const o: any[] = []; for (let f = 0; ; f += 1000) { const r = await get(`/rest/v1/fc_sku_product_map?select=sku,product&order=sku&offset=${f}&limit=1000`); o.push(...r); if (r.length < 1000) break; } return o; }
const saved: FcSnapshotRecord[] = [];
let loaded: any = null;
const t0 = performance.now();
const result = await runFcWeekly({
  loadData: async (asOf, from) => (loaded = { lines: await lines(from, asOf), map: await mapRows(), products: (await get(`/rest/v1/fc_products?select=product&active=eq.true&order=product`)).map((r: any) => r.product), sources: await get(`/rest/v1/rpc/fc_source_dates`) }),
  snapshotsFor: async () => [], previousSnapshot: async () => null,
  saveSnapshot: async (r) => { saved.push(r); },
  uploadWorkbook: async (p, b) => { writeFileSync(join(out, "uploaded.xlsx"), b); console.log("would upload", p, b.length, "bytes"); },
  buildWorkbook: (run, m) => new Uint8Array(XLSX.write(buildFcWorkbook({ result: run.excel, map: m, modeDiffs: run.diffs, asOf: run.asOf }), { type: "buffer", bookType: "xlsx", compression: true })),
  sendMail: async (m) => { writeFileSync(join(out, "mail.html"), m.html); console.log("would mail", m.to, m.subject); return { ok: true }; },
  paused: () => false,
}, { trigger: "cron", yesterday: yest, isMonday: true, to: "dry-run@example.invalid" });
const secs = ((performance.now() - t0) / 1000).toFixed(1);
console.log(JSON.stringify({ asOf: result.asOf, status: result.status, reason: result.reason, summary: result.summary, seconds: secs, requests: calls }, null, 1));
for (const c of result.checks ?? []) console.log(`${c.ok ? "PASS" : c.blocking ? "FAIL" : "WARN"}  ${c.name} — ${c.detail}`);
writeFileSync(join(out, "snapshot_row.json"), JSON.stringify(saved, null, 1));
// Same-engine check on real data: the workbook the job builds reads back to the page's forecast (built here even when the job waits).
const asOf = fcWeeklyAsOf(yest);
const page = runFcForecast({ asOf, lines: loaded.lines, map: loaded.map, products: loaded.products });
const bytes = XLSX.write(buildFcWorkbook({ result: page.excel, map: loaded.map, modeDiffs: page.diffs, asOf }), { type: "buffer", bookType: "xlsx", compression: true });
writeFileSync(join(out, `FC_weekly_check_${asOf}.xlsx`), bytes);
const back = readFcWorkbook(XLSX.read(bytes, { type: "buffer" }));
const again = runFcForecast({ asOf, lines: [...back.lines3m, ...back.lines30.filter((l) => l.date < fcWindows(asOf).months[2][1] ? false : true)], map: back.map, products: back.products });
const same = (a: any[], b: any[]) => a.length === b.length && a.every((x, i) => JSON.stringify(x) === JSON.stringify(b[i]));
console.log(`workbook ${bytes.length} bytes, sheets ${XLSX.read(bytes, { type: "buffer" }).SheetNames.length}; FORECAST SHEET cached = page: ${same(back.cached.forecast.map((f) => [f.product, f.peak, f.last30, f.max, f.minStock]), page.excel.forecast.map((f) => [f.product, f.peak, f.last30, f.max, f.minStock]))} (${page.excel.forecast.length} products)`);
void again;
