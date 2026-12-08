/* eslint-disable @typescript-eslint/no-explicit-any -- read-only diagnostic script over loosely typed API rows */
// Scratch drill-down (not shipped): Seller Flex incl. cancelled, website by source, vs the workbook.
import * as XLSX from "xlsx";
import { readFileSync } from "node:fs";
import { readFcWorkbook } from "../src/lib/fcWorkbook.ts";
const [, , file, envPath, outDir] = process.argv;
const env = Object.fromEntries(readFileSync(envPath, "utf8").split(/\n/).filter((l) => l.includes("=")).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).trim()]));
const U = env.NEXT_PUBLIC_SUPABASE_URL, K = env.NEXT_PUBLIC_SUPABASE_ANON_KEY, H = { apikey: K };
const d = readFcWorkbook(XLSX.read(readFileSync(file), { type: "buffer" }));
const multiset = (xs: string[]) => { const m = new Map<string, number>(); for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1); return m; };
const minus = (a: Map<string, number>, b: Map<string, number>) => [...a].flatMap(([k, n]) => Array(Math.max(0, n - (b.get(k) ?? 0))).fill(k));
// Seller Flex
const sf: any[] = [];
for (let o = 0; ; o += 1000) { const r = await (await fetch(`${U}/rest/v1/barm_sellerflex_shipments?select=shipment_id,sku,units,status,shipment_creation_date&shipment_creation_date=gte.2026-08-01&shipment_creation_date=lte.2026-10-31&order=id&offset=${o}&limit=1000`, { headers: H })).json(); sf.push(...r); if (r.length < 1000) break; }
const wbSf = multiset(d.lines3m.filter((l) => l.channel === "sellerflex").map((l) => `${l.date}|${(l.sku ?? "").trim().toLowerCase()}|${l.qty}`));
const k = (x: any) => `${x.shipment_creation_date}|${String(x.sku).trim().toLowerCase()}|${x.units}`;
const dbAll = multiset(sf.map(k)), dbKept = multiset(sf.filter((x) => !/^cancel/i.test(x.status ?? "")).map(k));
console.log("SF rows", sf.length, "statuses", JSON.stringify([...multiset(sf.map((x) => x.status))]));
console.log("SF workbook not in DB (incl cancelled):", JSON.stringify(minus(wbSf, dbAll)));
console.log("SF DB (incl cancelled) not in workbook:", JSON.stringify(minus(dbAll, wbSf)));
console.log("SF workbook not in DB (excl cancelled) count:", minus(wbSf, dbKept).length);
const canc = sf.filter((x) => /^cancel/i.test(x.status ?? "")).map(k);
console.log("cancelled rows in workbook:", canc.filter((c) => wbSf.has(c)).length, "of", canc.length);
// Website by source
const shop = await (await fetch(`${U}/rest/v1/rpc/barm_shopify_orders_summary`, { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: "{}" })).json();
console.log("shopify summary keys", Object.keys(shop[0] ?? {}).join(","));
const shopLines = shop.filter((o: any) => !o.is_cancelled && o.order_date >= "2026-08-01" && o.order_date <= "2026-10-31").flatMap((o: any) => (o.items ?? []).map((it: any) => ({ date: o.order_date, sku: it.sku, qty: Number(it.quantity) - Number(it.refunded_quantity ?? 0), name: o.name ?? o.order_number })));
const wbW = d.lines3m.filter((l) => l.channel === "website");
const byMonth = (xs: { date: string; qty: number }[]) => { const m: Record<string, [number, number]> = {}; for (const x of xs) { const mm = x.date.slice(0, 7); m[mm] ??= [0, 0]; m[mm][0]++; m[mm][1] += x.qty; } return m; };
console.log("website workbook by month", JSON.stringify(byMonth(wbW)));
console.log("shopify by month", JSON.stringify(byMonth(shopLines)));
const db = JSON.parse(readFileSync(outDir + "/db_lines.json", "utf8")).filter((l: any) => l.channel === "website");
console.log("db website by month (shopify+woo)", JSON.stringify(byMonth(db)));
// SKU-level, ignoring dates (invoice date vs order date)
const sk = (xs: any[]) => { const m = new Map<string, number>(); for (const x of xs) { const s = String(x.sku ?? "").trim().toLowerCase(); m.set(s, (m.get(s) ?? 0) + x.qty); } return m; };
for (const [label, from, to] of [["Aug", "2026-08-01", "2026-08-31"], ["Sep", "2026-09-01", "2026-09-30"], ["Oct", "2026-10-01", "2026-10-31"]] as const) {
  const a = sk(wbW.filter((x) => x.date >= from && x.date <= to)), b = sk(db.filter((x: any) => x.date >= from && x.date <= to));
  const diffs = [...new Set([...a.keys(), ...b.keys()])].filter((s) => (a.get(s) ?? 0) !== (b.get(s) ?? 0)).map((s) => `${s}: wb ${a.get(s) ?? 0} db ${b.get(s) ?? 0}`);
  console.log(`website ${label} SKU diffs (${diffs.length}):`, diffs.join("; "));
}
const wbAll = sk(wbW), dbAllW = sk(db);
console.log("website 3-month SKU totals: same", [...new Set([...wbAll.keys(), ...dbAllW.keys()])].filter((s) => (wbAll.get(s) ?? 0) === (dbAllW.get(s) ?? 0)).length, "different", [...new Set([...wbAll.keys(), ...dbAllW.keys()])].filter((s) => (wbAll.get(s) ?? 0) !== (dbAllW.get(s) ?? 0)).length);
