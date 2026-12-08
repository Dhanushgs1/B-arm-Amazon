/* eslint-disable @typescript-eslint/no-explicit-any -- read-only diagnostic script over loosely typed API rows */
// Scratch (not shipped): live fc_sku_product_map vs the seed, and the workbook's 31 conflicting SKUs.
import * as XLSX from "xlsx";
import { readFileSync, writeFileSync } from "node:fs";
import { readFcWorkbook } from "../src/lib/fcWorkbook.ts";
const [, , file, envPath, outFile] = process.argv;
const env = Object.fromEntries(readFileSync(envPath, "utf8").split(/\n/).filter((l) => l.includes("=")).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).trim()]));
const U = env.NEXT_PUBLIC_SUPABASE_URL, H = { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
const live: any[] = [];
for (let o = 0; ; o += 1000) { const r = await (await fetch(`${U}/rest/v1/fc_sku_product_map?select=sku,product,source,updated_at&order=sku&offset=${o}&limit=1000`, { headers: H })).json(); live.push(...r); if (r.length < 1000) break; }
const seedRaw = JSON.parse(readFileSync("supabase/seed/fc_sku_product_map_2026-11-18.json", "utf8"));
const seed: any[] = Array.isArray(seedRaw) ? seedRaw : seedRaw.rows ?? seedRaw.map ?? [];
const sm = new Map(seed.map((r: any) => [r.sku, r.product])), lm = new Map(live.map((r) => [r.sku, r]));
const changed = live.filter((r) => sm.get(r.sku) !== r.product), added = live.filter((r) => !sm.has(r.sku)), removed = seed.filter((r: any) => !lm.has(r.sku));
console.log(`live ${live.length}, seed ${seed.length}; differ ${changed.length}, added ${added.length}, removed ${removed.length}; sources ${JSON.stringify(Object.entries(live.reduce((a: any, r) => ((a[r.source] = (a[r.source] ?? 0) + 1), a), {})))}`);
for (const r of changed.slice(0, 20)) console.log("  changed/added:", JSON.stringify(r.sku), "→", r.product, `(seed: ${sm.get(r.sku) ?? "—"}, ${r.source}, ${r.updated_at})`);
const d = readFcWorkbook(XLSX.read(readFileSync(file), { type: "buffer" }));
const by = new Map<string, string[]>();
for (const m of d.map) { const k = String(m.sku ?? "").trim().toLowerCase(); if (!k) continue; by.set(k, [...(by.get(k) ?? []), String(m.product ?? "")]); }
const units = new Map<string, number>(); for (const l of d.lines3m) { const k = String(l.sku ?? "").trim().toLowerCase(); units.set(k, (units.get(k) ?? 0) + l.qty); }
const rows = [["SKU", "Products in SKUID,NAME (row order)", "Workbook VLOOKUP (first row)", "Production map now", "Production = workbook?", "Units in the 3 months"]];
for (const [k, ps] of by) { const u = [...new Set(ps.map((p) => p.trim().toLowerCase()))]; if (u.length < 2) continue; const lv = lm.get(k)?.product ?? "(not in map)"; rows.push([k, ps.join(" | "), ps[0], lv, lv === ps[0] ? "yes" : "NO", String(units.get(k) ?? 0)]); }
console.log(`conflicting SKUs: ${rows.length - 1}; production differs from workbook first match on ${rows.filter((r) => r[4] === "NO").length}`);
const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "CONFLICTS"); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["SKU", "Product", "Source", "Updated", "Seed product"], ...changed.map((r) => [r.sku, r.product, r.source, r.updated_at, sm.get(r.sku) ?? ""])]), "LIVE VS SEED");
XLSX.writeFile(wb, outFile);
