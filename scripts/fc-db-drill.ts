/* eslint-disable @typescript-eslint/no-explicit-any -- read-only diagnostic script over loosely typed API rows */
// Scratch drill-down (not shipped): per-day lines/units per channel, workbook vs fc_sales_lines.
import * as XLSX from "xlsx";
import { readFileSync, writeFileSync } from "node:fs";
import { readFcWorkbook } from "../src/lib/fcWorkbook.ts";
const [, , file, envPath, out] = process.argv;
const env = Object.fromEntries(readFileSync(envPath, "utf8").split(/\n/).filter((l) => l.includes("=")).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).trim()]));
const U = env.NEXT_PUBLIC_SUPABASE_URL, K = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const d = readFcWorkbook(XLSX.read(readFileSync(file), { type: "buffer" }));
const add = (s: string, n: number) => new Date(Date.parse(s + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const db: any[] = [];
const days: string[] = []; for (let s = "2026-08-01"; s <= "2026-10-31"; s = add(s, 1)) days.push(s);
await Promise.all(Array.from({ length: 8 }, async (_, w) => { for (let i = w; i < days.length; i += 8) {
  const r = await fetch(`${U}/rest/v1/rpc/fc_sales_lines?p_from=${days[i]}&p_to=${days[i]}`, { headers: { apikey: K } });
  db.push(...(await r.json()).map((x: any) => ({ date: x.day, channel: x.channel, sku: x.sku, qty: Number(x.units) })));
}}));
writeFileSync(out + "/db_lines.json", JSON.stringify(db));
const wb = [...d.lines3m];
const agg = (xs: any[]) => { const m = new Map<string, [number, number]>(); for (const l of xs) { const k = l.channel + "|" + l.date; const v = m.get(k) ?? [0, 0]; v[0]++; v[1] += l.qty; m.set(k, v); } return m; };
const a = agg(wb), b = agg(db);
const rows: string[] = [];
for (const k of [...new Set([...a.keys(), ...b.keys()])].sort()) { const x = a.get(k) ?? [0, 0], y = b.get(k) ?? [0, 0]; if (x[0] !== y[0] || x[1] !== y[1]) rows.push(`${k} wb ${x[0]}/${x[1]} db ${y[0]}/${y[1]}`); }
console.log(rows.join("\n"));
