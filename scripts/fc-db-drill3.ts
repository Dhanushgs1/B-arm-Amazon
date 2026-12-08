/* eslint-disable @typescript-eslint/no-explicit-any -- read-only diagnostic script over loosely typed API rows */
// Scratch (not shipped): website product totals — invoice tab vs Shopify + Woo variants.
import * as XLSX from "xlsx";
import { readFileSync } from "node:fs";
import { readFcWorkbook } from "../src/lib/fcWorkbook.ts";
import { buildLookup } from "../src/lib/fcEngine.ts";
const [, , file, envPath] = process.argv;
const env = Object.fromEntries(readFileSync(envPath, "utf8").split(/\n/).filter((l) => l.includes("=")).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).trim()]));
const U = env.NEXT_PUBLIC_SUPABASE_URL, H = { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
const d = readFcWorkbook(XLSX.read(readFileSync(file), { type: "buffer" }));
const look = buildLookup(d.map, "excel"), lookC = buildLookup(d.map, "cleaned");
const woo: any[] = await (await fetch(`${U}/rest/v1/barm_online_orders?select=*&limit=5000`, { headers: H })).json();
const day = (s: string) => { const m = /^(\d{2})-(\d{2})-(\d{4})/.exec(s ?? ""); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
const latest = new Map<string, any>();
for (const w of woo) { const k = `${(w["Order Number"] ?? "").trim()}|${(w["SKU"] ?? "").trim()}`; if (!(w["Order Number"] ?? "").trim()) continue; const p = latest.get(k); if (!p || (w["created at"] ?? "") > (p["created at"] ?? "")) latest.set(k, w); }
const wooLines = (blankOk: boolean) => [...latest.values()].map((w) => ({ w, date: day(w["Order Date"]), st: (w["Order Status"] ?? "").trim().toLowerCase() }))
  .filter((x) => x.date && x.date >= "2026-08-01" && x.date <= "2026-10-31" && (x.st === "received" || (blankOk && x.st === "")) && (x.w["Order Total Tax Amount"] ?? "").trim().toLowerCase() !== "cancelled" && (x.w["COD Fee"] ?? "").trim().toLowerCase() !== "returned")
  .map((x) => ({ date: x.date!, sku: (x.w["SKU"] ?? "").trim(), qty: Number(String(x.w["Quantity"] ?? "").replace(/[^0-9.]/g, "")) || 1, order: x.w["Order Number"] }));
const shop: any[] = await (await fetch(`${U}/rest/v1/rpc/barm_shopify_orders_summary`, { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: "{}" })).json();
const shopLines = shop.filter((o) => !o.is_cancelled && o.order_date >= "2026-08-01" && o.order_date <= "2026-10-31").flatMap((o) => (o.items ?? []).map((it: any) => ({ date: o.order_date, sku: it.sku, qty: Math.max(0, Number(it.quantity) - Number(it.refunded_quantity ?? 0)), order: o.order_name })));
const prod = (xs: any[], f = look) => { const m = new Map<string, number>(); for (const x of xs) { const k = `${x.date.slice(0, 7)}|${f(x.sku)}`; m.set(k, (m.get(k) ?? 0) + x.qty); } return m; };
const wb = d.lines3m.filter((l) => l.channel === "website");
const cmp = (label: string, xs: any[]) => {
  const a = prod(wb), b = prod(xs);
  const keys = [...new Set([...a.keys(), ...b.keys()])];
  const diff = keys.filter((k) => (a.get(k) ?? 0) !== (b.get(k) ?? 0));
  const tot = (m: Map<string, number>, mm: string) => [...m].filter(([k]) => k.startsWith(mm)).reduce((s, [, v]) => s + v, 0);
  console.log(`${label}: product-months same ${keys.length - diff.length}, different ${diff.length}; units Aug/Sep/Oct wb ${["2026-08", "2026-09", "2026-10"].map((m) => tot(a, m)).join("/")} vs ${["2026-08", "2026-09", "2026-10"].map((m) => tot(b, m)).join("/")}; #N/A units ${[...b].filter(([k]) => k.endsWith("#N/A")).reduce((s, [, v]) => s + v, 0)} (wb ${[...a].filter(([k]) => k.endsWith("#N/A")).reduce((s, [, v]) => s + v, 0)})`);
  return diff.map((k) => `${k}: wb ${a.get(k) ?? 0} db ${b.get(k) ?? 0}`);
};
cmp("A. as fc_sales_lines (Shopify + Woo 'received')", [...shopLines, ...wooLines(false)]);
const diffs = cmp("B. Shopify + Woo 'received' or blank status", [...shopLines, ...wooLines(true)]);
const ws = new Set(wooLines(true).filter((x) => x.date >= "2026-09-17").map((x) => x.order)), ss = new Set(shopLines.map((x) => String(x.order).replace("#", "")));
console.log("Woo order numbers after 17 Sep also in Shopify:", [...ws].filter((o) => ss.has(String(o).replace("#", ""))).length, "of", ws.size, "; sample woo", [...ws].slice(0, 4).join(","), "shop", [...ss].slice(0, 4).join(","));
console.log("B remaining product-month differences:\n" + diffs.join("\n"));
