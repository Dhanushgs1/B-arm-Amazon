// FC Forecast reconciliation (2026-12-08): the website's engine (src/lib/fcEngine.ts) against the client's manual
// workbook, at every stage of the HOW TO DO, plus the "cleaned" comparison and the SKUID,NAME audit.
//
//   node --experimental-strip-types scripts/fc-reconcile.ts "<FC_forecast_sheet_on 18.11.2026.xlsx>" [out dir]
//
// Writes <out>/FC_reconciliation_report.xlsx and <out>/FC_reconciliation_report.md. Exits 1 on any difference
// in the Excel-mode run. Reads only the workbook: no database, no network.

import * as XLSX from "xlsx";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NA, cleanText, compareModes, runFcEngine, type FcEngineResult } from "../src/lib/fcEngine.ts";
import { RAW_30, RAW_3M, readFcWorkbook, type FcWorkbookData } from "../src/lib/fcWorkbook.ts";

const [, , file, outDir = "docs/fc-forecast-reconciliation"] = process.argv;
if (!file) { console.error("usage: fc-reconcile.ts <workbook.xlsx> [out dir]"); process.exit(2); }
const wb = XLSX.read(readFileSync(file), { type: "buffer" });
const d: FcWorkbookData = readFcWorkbook(wb);

const run = (mode: "excel" | "cleaned", addMissingProducts: boolean) => runFcEngine({
  lines: d.lines3m, lines30: d.lines30, map: d.map, products: d.products, months: d.months, last30: d.last30, mode, addMissingProducts,
});
const ex = run("excel", false);
const cl = run("cleaned", true);

type Row = (string | number | null)[];
const stages: { stage: string; check: string; manual: string | number; website: string | number; status: string; note?: string }[] = [];
const stage = (st: string, check: string, manual: string | number, website: string | number, note = "") =>
  stages.push({ stage: st, check, manual, website, status: manual === website ? "PASS" : "FAIL", note });
const sum = (xs: { qty: number }[]) => xs.reduce((a, r) => a + r.qty, 0);

// ---- Stage 1: marketplace-wise raw sales (lines and units), each window ----
for (const [label, tabs, rows] of [["3 months", RAW_3M, ex.allInOne3m], ["30 days", RAW_30, ex.allInOne30]] as const) {
  for (const t of tabs) {
    const raw = (label === "3 months" ? d.lines3m : d.lines30).filter((l) => l.channel === t.channel);
    const got = rows.filter((r) => r.channel === t.channel);
    stage(`1. Raw sales (${label})`, `${t.sheet.trim()} order lines`, raw.length, got.length);
    stage(`1. Raw sales (${label})`, `${t.sheet.trim()} units`, sum(raw), sum(got));
  }
}

// ---- Stage 2: ALL IN ONE, row by row (Date, channel, sku, quantity, NAME) ----
function rowCheck(label: string, cached: FcWorkbookData["cached"]["allInOne3m"], got: FcEngineResult["allInOne3m"]) {
  stage(`2. ${label}`, "rows", cached.length, got.length);
  stage(`2. ${label}`, "units", sum(cached), sum(got));
  let diff = 0; const ex1: string[] = [];
  const nRows = Math.max(cached.length, got.length);
  for (let i = 0; i < nRows; i++) {
    const c = cached[i], g = got[i];
    const same = c && g && c.date === g.date && String(c.label) === g.label && (c.sku ?? "") === (g.sku ?? "") && c.qty === g.qty && c.name === g.name;
    if (!same) { diff++; if (ex1.length < 5) ex1.push(`row ${i + 2}: manual ${JSON.stringify(c)} website ${JSON.stringify(g)}`); }
  }
  stage(`2. ${label}`, "rows identical in order (Date, channel, sku, quantity, NAME)", nRows, nRows - diff, ex1.join(" | "));
  stage(`2. ${label}`, "#N/A rows", cached.filter((r) => r.name === NA).length, got.filter((r) => r.name === NA).length);
  stage(`2. ${label}`, "#N/A units", sum(cached.filter((r) => r.name === NA)), sum(got.filter((r) => r.name === NA)));
}
rowCheck("ALL IN ONE", d.cached.allInOne3m, ex.allInOne3m);
rowCheck("ALL IN ONE(30days)", d.cached.allInOne30, ex.allInOne30);

// ---- Stage 3: SKU-wise sales (channel + sku), and product-wise sales ----
function group<T>(xs: T[], k: (x: T) => string, v: (x: T) => number) {
  const m = new Map<string, number>();
  for (const x of xs) m.set(k(x), (m.get(k(x)) ?? 0) + v(x));
  return m;
}
function mapsEqual(a: Map<string, number>, b: Map<string, number>) {
  let diffs = 0;
  for (const k of new Set([...a.keys(), ...b.keys()])) if ((a.get(k) ?? 0) !== (b.get(k) ?? 0)) diffs++;
  return diffs;
}
for (const [label, cached, got] of [["3 months", d.cached.allInOne3m, ex.allInOne3m], ["30 days", d.cached.allInOne30, ex.allInOne30]] as const) {
  const a = group(cached as { label: unknown; sku: string | null; qty: number }[], (r) => `${r.label}|${r.sku}`, (r) => r.qty);
  const b = group(got as { label: unknown; sku: string | null; qty: number }[], (r) => `${r.label}|${r.sku}`, (r) => r.qty);
  stage(`3. SKU-wise sales (${label})`, "distinct channel+SKU", a.size, b.size);
  stage(`3. SKU-wise sales (${label})`, "channel+SKU with a different quantity", 0, mapsEqual(a, b));
  const pa = group(cached as { name: string; qty: number }[], (r) => r.name, (r) => r.qty);
  const pb = group(got as { name: string; qty: number }[], (r) => r.name, (r) => r.qty);
  stage(`3. Product-wise sales (${label})`, "distinct NAME values", pa.size, pb.size);
  stage(`3. Product-wise sales (${label})`, "NAME values with a different quantity", 0, mapsEqual(pa, pb));
}

// ---- Stage 4/5: pivots ----
const cp3 = d.cached.pivot3;
stage("4. PIVOT 3 MONTHS", "month columns", cp3.values().next().value?.monthLabels.join(", ") ?? "", ex.monthLabels.join(", "));
stage("4. PIVOT 3 MONTHS", "row items (incl. #N/A, excl. (blank))", [...cp3.keys()].filter((k) => k !== "(blank)").length, ex.pivot3.length);
let p3diff = 0; const p3ex: string[] = [];
for (const r of ex.pivot3) {
  const c = cp3.get(r.label);
  const same = c && c.months.every((v, i) => (v ?? null) === (r.months[i] ?? null)) && c.total === r.total && c.max === r.max;
  if (!same) { p3diff++; if (p3ex.length < 5) p3ex.push(`${r.label}: manual ${JSON.stringify(c)} website ${JSON.stringify(r)}`); }
}
stage("4. PIVOT 3 MONTHS", "items with every month, Grand Total and MAX equal", ex.pivot3.length, ex.pivot3.length - p3diff, p3ex.join(" | "));
for (let i = 0; i < 3; i++) {
  const m = [...cp3.entries()].filter(([k]) => k !== "(blank)").reduce((a, [, v]) => a + (v.months[i] ?? 0), 0);
  stage("4. PIVOT 3 MONTHS", `${ex.monthLabels[i]} total`, m, ex.pivot3.reduce((a, r) => a + (r.months[i] ?? 0), 0));
}
const cp30 = d.cached.pivot30;
stage("5. PIVOT 30 days", "row items (incl. #N/A, excl. (blank))", [...cp30.keys()].filter((k) => k !== "(blank)").length, ex.pivot30.length);
stage("5. PIVOT 30 days", "items with an equal quantity", ex.pivot30.length, ex.pivot30.filter((r) => cp30.get(r.label) === r.qty).length);
stage("5. PIVOT 30 days", "total units", [...cp30.values()].reduce((a: number, v) => a + (v ?? 0), 0), ex.pivot30.reduce((a, r) => a + r.qty, 0));

// ---- Stage 6: FORECAST SHEET, product by product ----
const recon: Row[] = [];
const fields = [["months0", "Month 1"], ["months1", "Month 2"], ["months2", "Month 3"], ["peak", "Peak (B)"], ["last30", "Last 30 days (C)"], ["max", "Max (D)"], ["minStock", "Minimum stock (E)"]] as const;
let productPass = 0;
const cachedFc = d.cached.forecast;
stage("6. FORECAST SHEET", "products", cachedFc.length, ex.forecast.length);
stage("6. FORECAST SHEET", "product names identical, same order", cachedFc.length, cachedFc.filter((c, i) => ex.forecast[i]?.product === c.product).length);
cachedFc.forEach((c, i) => {
  const w = ex.forecast[i];
  const p3 = cp3.get(c.product);
  const manual: Record<string, unknown> = {
    months0: p3?.months[0] ?? 0, months1: p3?.months[1] ?? 0, months2: p3?.months[2] ?? 0,
    peak: c.peak, last30: c.last30, max: c.max, minStock: c.minStock,
  };
  const site: Record<string, unknown> = { months0: w.months[0], months1: w.months[1], months2: w.months[2], peak: w.peak, last30: w.last30, max: w.max, minStock: w.minStock };
  let allOk = w.product === c.product;
  const cells: Row = [i + 2, c.product];
  for (const [k] of fields) {
    const ok = manual[k] === site[k];
    allOk &&= ok;
    const diff = typeof manual[k] === "number" && typeof site[k] === "number" ? (site[k] as number) - (manual[k] as number) : ok ? 0 : "n/a";
    cells.push(manual[k] as number, site[k] as number, diff);
  }
  if (allOk) productPass++;
  cells.push(allOk ? "Exact match at every stage (Excel lookup replicated)" : "Difference — see row", allOk ? "PASS" : "FAIL");
  recon.push(cells);
});
stage("6. FORECAST SHEET", "products matching on all 7 values", cachedFc.length, productPass);
for (const [k, label] of fields) {
  const n = cachedFc.filter((c, i) => {
    const p3 = cp3.get(c.product); const w = ex.forecast[i];
    const m = k.startsWith("months") ? (p3?.months[Number(k.slice(-1))] ?? 0) : (c as unknown as Record<string, unknown>)[k];
    const s = k.startsWith("months") ? w.months[Number(k.slice(-1))] : (w as unknown as Record<string, unknown>)[k];
    return m === s;
  }).length;
  stage("6. FORECAST SHEET", `${label.replace("Month 1", ex.monthLabels[0]).replace("Month 2", ex.monthLabels[1]).replace("Month 3", ex.monthLabels[2])} equal`, cachedFc.length, n);
}
stage("7. Product list", "products in the workbook missing on the website", 0, cachedFc.filter((c) => !ex.forecast.some((w) => w.product === c.product)).length);
stage("7. Product list", "duplicate products on the website", 0, ex.forecast.length - new Set(ex.forecast.map((r) => r.product.toLowerCase())).size);

// ---- Trace of the two products the earlier comparison flagged ----
function trace(product: string) {
  const key = cleanText(product).toLowerCase();
  const out: string[] = [];
  const mapRows = d.map.map((m, i) => ({ ...m, row: i + 2 })).filter((m) => m.product && cleanText(m.product).toLowerCase() === key);
  out.push(`SKUID,NAME rows naming it: ${mapRows.map((m) => `row ${m.row} ${JSON.stringify(m.sku)} → ${JSON.stringify(m.product)}`).join("; ")}`);
  const skus = new Set(mapRows.map((m) => cleanText(m.sku ?? "").toLowerCase()));
  for (const [label, rows, cleanedRows] of [["ALL IN ONE", ex.allInOne3m, cl.allInOne3m], ["ALL IN ONE(30days)", ex.allInOne30, cl.allInOne30]] as const) {
    const g = new Map<string, { lines: number; qty: number; excel: string; cleaned: string; months: Record<string, number> }>();
    rows.forEach((r, i) => {
      if (!skus.has(cleanText(r.sku ?? "").toLowerCase())) return;
      const k = `${r.label}|${JSON.stringify(r.sku)}`;
      const x = g.get(k) ?? { lines: 0, qty: 0, excel: r.name, cleaned: cleanedRows[i].name, months: {} };
      x.lines++; x.qty += r.qty;
      const m = ex.monthLabels[ex.months.findIndex((mr) => r.date >= mr[0] && r.date <= mr[1])] ?? "30d";
      x.months[m] = (x.months[m] ?? 0) + r.qty;
      g.set(k, x);
    });
    for (const [k, x] of g) out.push(`${label}: ${k} — ${x.lines} lines, ${x.qty} units ${JSON.stringify(x.months)}; Excel VLOOKUP → ${JSON.stringify(x.excel)}; cleaned → ${JSON.stringify(x.cleaned)}`);
  }
  const e = ex.forecast.find((r) => cleanText(r.product).toLowerCase() === key);
  const c = cl.forecast.find((r) => cleanText(r.product).toLowerCase() === key);
  const m = d.cached.forecast.find((r) => cleanText(r.product).toLowerCase() === key);
  out.push(`FORECAST SHEET manual: ${JSON.stringify(m)}`);
  out.push(`Website, Excel lookup: ${JSON.stringify({ product: e?.product, months: e?.months, peak: e?.peak, last30: e?.last30, max: e?.max, minStock: e?.minStock })}`);
  out.push(`Website, cleaned lookup: ${JSON.stringify({ product: c?.product, months: c?.months, peak: c?.peak, last30: c?.last30, max: c?.max, minStock: c?.minStock })}`);
  return out;
}
const traces = { "Soft and Plastic VD combo": trace("Soft and Plastic VD combo"), "Menopause test Cassette pack of 3": trace("Menopause test Cassette pack of 3 ") };

// ---- Cleaned comparison with reasons ----
const diffs = compareModes(ex, cl);
const cleanedRows: Row[] = [];
const reasonFor = (product: string): string => {
  const key = cleanText(product).toLowerCase();
  const reasons = new Set<string>();
  ex.allInOne3m.forEach((r, i) => {
    const c = cl.allInOne3m[i];
    if (cleanText(c.name).toLowerCase() === key && cleanText(r.name).toLowerCase() !== key)
      reasons.add(`SKU ${JSON.stringify(r.sku)} (${r.label}) is #N/A in Excel (hidden character / edge space), matched after cleaning`);
  });
  const inList = d.products.some((p) => cleanText(p).toLowerCase() === key);
  if (!inList) reasons.add("Sold in the 3 months but not in FORECAST SHEET column A (HOW TO DO step 7 not done)");
  if (d.products.some((p) => p !== cleanText(p) && cleanText(p).toLowerCase() === key)) reasons.add("Product name has a trailing space in the workbook (no number changes)");
  return [...reasons].join("; ") || "—";
};
const byProduct = new Map<string, typeof diffs>();
for (const x of diffs) byProduct.set(x.product, [...(byProduct.get(x.product) ?? []), x]);
for (const c of cl.forecast) {
  const e = ex.forecast.find((r) => cleanText(r.product).toLowerCase() === cleanText(c.product).toLowerCase());
  const changed = byProduct.has(c.product) || !e;
  const nameOnly = !!e && e.product !== c.product && !changed;
  if (!changed && !nameOnly) continue;
  cleanedRows.push([c.product, e?.peak ?? "not listed", c.peak, e?.last30 ?? "not listed", c.last30, e?.max ?? "not listed", c.max, e?.minStock ?? "not listed", c.minStock,
    typeof e?.minStock === "number" && typeof c.minStock === "number" ? c.minStock - e.minStock : "n/a", reasonFor(c.product)]);
}

// ---- SKUID,NAME audit ----
type MapAudit = { key: string; rows: { row: number; sku: string; product: string | null }[]; products: string[]; picked: string | null; units3m: number; units30: number };
const groups = new Map<string, MapAudit>();
d.map.forEach((m, i) => {
  if (m.sku === null || m.sku === "") return;
  const k = m.sku.toLowerCase(); // Excel's VLOOKUP equivalence
  const g = groups.get(k) ?? { key: m.sku, rows: [], products: [], picked: null, units3m: 0, units30: 0 };
  g.rows.push({ row: i + 2, sku: m.sku, product: m.product });
  if (g.picked === null) g.picked = m.product;
  if (!g.products.includes(m.product ?? "")) g.products.push(m.product ?? "");
  groups.set(k, g);
});
for (const r of ex.allInOne3m) { const g = groups.get((r.sku ?? "").toLowerCase()); if (g) g.units3m += r.qty; }
for (const r of ex.allInOne30) { const g = groups.get((r.sku ?? "").toLowerCase()); if (g) g.units30 += r.qty; }
const dupGroups = [...groups.values()].filter((g) => g.rows.length > 1);
const conflictGroups = dupGroups.filter((g) => g.products.length > 1);
const trimKeyGroups = new Map<string, Set<string>>();
for (const g of groups.values()) { const k = cleanText(g.key).toLowerCase(); trimKeyGroups.set(k, new Set([...(trimKeyGroups.get(k) ?? []), g.key])); }
const mapAudit: Row[] = [];
for (const g of dupGroups) {
  const conflict = g.products.length > 1;
  mapAudit.push([conflict ? "Conflicting duplicate" : "Identical duplicate", g.key, g.rows.length, g.rows.map((r) => r.row).join(", "), g.products.join(" | "), g.picked, g.units3m, g.units30,
    conflict ? `VLOOKUP uses row ${g.rows[0].row} ("${g.picked}"); ${g.units3m + g.units30 > 0 ? "these sales go to that product — confirm it is right, then delete the other rows" : "not sold in the window — confirm the right product, then delete the other rows"}` : "Delete the repeated rows (no effect on numbers)"]);
}
d.map.forEach((m, i) => {
  if (m.sku && m.sku !== cleanText(m.sku)) mapAudit.push(["SKU with hidden character / edge space", JSON.stringify(m.sku), 1, String(i + 2), m.product, m.product, 0, 0, `Change to "${cleanText(m.sku)}"`]);
  if (m.product && m.product !== cleanText(m.product)) mapAudit.push(["Product name with edge space", m.sku, 1, String(i + 2), JSON.stringify(m.product), m.product, 0, 0, `Change to "${cleanText(m.product)}" in SKUID,NAME and FORECAST SHEET together`]);
  if (!m.sku && m.product) mapAudit.push(["Product with no SKU", null, 1, String(i + 2), m.product, null, 0, 0, "Add the SKU or delete the row"]);
  if (m.sku && !m.product) mapAudit.push(["SKU with no product", m.sku, 1, String(i + 2), null, null, 0, 0, "Add the product name (VLOOKUP returns 0 for it)"]);
  if (m.sku && /^(nil|nosku|na|n\/a|-)$/i.test(m.sku.trim())) mapAudit.push(["Placeholder SKU", m.sku, 1, String(i + 2), m.product, groups.get(m.sku.toLowerCase())?.picked ?? null, 0, 0, "Replace with the real SKU (one placeholder cannot point to several products)"]);
});
const unmatchedSales = [...new Map([...ex.allInOne3m, ...ex.allInOne30].filter((r) => r.name === NA).map((r) => [`${r.channel}|${r.sku}`, r])).values()];
for (const r of unmatchedSales) {
  const units = ex.allInOne3m.filter((x) => x.sku === r.sku && x.channel === r.channel).reduce((a, x) => a + x.qty, 0);
  const u30 = ex.allInOne30.filter((x) => x.sku === r.sku && x.channel === r.channel).reduce((a, x) => a + x.qty, 0);
  const cleanedName = cl.allInOne3m.find((x) => x.sku === r.sku)?.name ?? cl.allInOne30.find((x) => x.sku === r.sku)?.name ?? NA;
  mapAudit.push(["Sold SKU not in SKUID,NAME (#N/A)", JSON.stringify(r.sku), 0, "", r.title, NA, units, u30,
    cleanedName !== NA ? `Matches "${cleanedName}" once the hidden character is removed — fix the SKU in the channel listing or add this exact SKU to SKUID,NAME` : "Add this SKU and its product to SKUID,NAME"]);
}

// Production seed (supabase/seed) vs the workbook's VLOOKUP result
const seedMap: { sku: string; product: string }[] = JSON.parse(readFileSync("supabase/seed/fc_sku_product_map_2026-11-18.json", "utf8"));
const seedProducts: string[] = (JSON.parse(readFileSync("supabase/seed/fc_products_2026-11-18.json", "utf8")) as (string | { product: string })[]).map((x) => (typeof x === "string" ? x : x.product));
let seedDiff = 0;
const seedRows: Row[] = [];
const firstByClean = new Map<string, string | null>();
for (const m of d.map) if (m.sku && !firstByClean.has(cleanText(m.sku).toLowerCase())) firstByClean.set(cleanText(m.sku).toLowerCase(), m.product);
for (const sm of seedMap) {
  const w = firstByClean.get(sm.sku);
  if (w === undefined || cleanText(w ?? "") !== sm.product) { seedDiff++; seedRows.push(["Seed differs from workbook first match", sm.sku, 1, "", `seed "${sm.product}" vs workbook "${w}"`, w ?? null, 0, 0, "Review"]); }
}
const trimmedNames = d.products.filter((p) => p !== cleanText(p));
const seedProductsMissing = d.products.filter((p) => !seedProducts.includes(cleanText(p)));

// ---- Write the report ----
mkdirSync(outDir, { recursive: true });
const out = XLSX.utils.book_new();
const add = (name: string, rows: Row[], cols: number[]) => { const ws = XLSX.utils.aoa_to_sheet(rows); ws["!cols"] = cols.map((wch) => ({ wch })); XLSX.utils.book_append_sheet(out, ws, name); };
const allStagesPass = stages.every((s) => s.status === "PASS");
const summary: Row[] = [
  ["FC Forecast reconciliation — website engine vs manual workbook"],
  ["Workbook", file.split(/[\\/]/).pop() ?? file],
  ["3 months (workbook data)", `${d.months[0][0]} to ${d.months[2][1]}`],
  ["Last 30 days (workbook data)", `${d.last30[0]} to ${d.last30[1]}`],
  ["Products matching on all 7 values (Excel lookup)", `${productPass} / ${cachedFc.length}`],
  ["Stage checks passed", `${stages.filter((s) => s.status === "PASS").length} / ${stages.length}`],
  ["Result", allStagesPass && productPass === cachedFc.length ? "PASS — zero differences" : "FAIL"],
  [],
  ["Cleaned lookup: products whose numbers change", cleanedRows.filter((r) => r[9] !== 0).length],
  ["SKUID,NAME rows", d.map.length],
  ["SKU keys repeated (Excel equivalence: case-insensitive, untrimmed)", dupGroups.length],
  ["…of which point to different products", conflictGroups.length],
  ["SKU keys repeated after trimming/cleaning", [...trimKeyGroups.values()].filter((s) => s.size > 1).length + " key(s) spelled differently only by spaces/hidden characters"],
  ["Sold SKUs with #N/A", unmatchedSales.length],
  ["Production seed rows differing from the workbook's first match", seedDiff],
];
add("SUMMARY", summary, [62, 50]);
add("STAGE CHECKS", [["Stage", "Check", "Manual Excel", "Website", "Status", "Note"], ...stages.map((s) => [s.stage, s.check, s.manual, s.website, s.status, s.note ?? ""])], [34, 58, 16, 16, 8, 80]);
const head: Row = ["Row", "Product"];
for (const [, label] of fields) {
  const l = label.replace("Month 1", ex.monthLabels[0]).replace("Month 2", ex.monthLabels[1]).replace("Month 3", ex.monthLabels[2]);
  head.push(`${l} — Manual`, `${l} — Website`, `${l} — Diff`);
}
head.push("Reason", "Status");
add("PRODUCT RECONCILIATION", [head, ...recon], [5, 48, ...fields.flatMap(() => [10, 10, 6]), 50, 8]);
add("CLEANED COMPARISON", [["Product", "Peak — Excel", "Peak — Cleaned", "Last 30 — Excel", "Last 30 — Cleaned", "Max — Excel", "Max — Cleaned", "Min stock — Excel", "Min stock — Cleaned", "Min stock change", "Reason"], ...cleanedRows], [48, 10, 10, 10, 10, 10, 10, 12, 12, 10, 100]);
add("TRACE", Object.entries(traces).flatMap(([p, lines]) => [[p], ...lines.map((l) => ["", l]), []]), [36, 200]);
add("SKU MAP AUDIT", [["Finding", "SKU", "Rows", "Sheet rows", "Product(s)", "VLOOKUP returns", "Units 3 months", "Units 30 days", "Recommended correction (needs approval)"], ...mapAudit, ...seedRows], [34, 30, 6, 16, 70, 40, 10, 10, 90]);
XLSX.writeFile(out, join(outDir, "FC_reconciliation_report.xlsx"));

const md: string[] = [];
md.push("# FC Forecast reconciliation — website engine vs manual workbook", "");
md.push(`Workbook: \`${file.split(/[\\/]/).pop()}\` · 3 months: ${d.months[0][0]} – ${d.months[2][1]} (${ex.monthLabels.join(", ")}) · last 30 days: ${d.last30[0]} – ${d.last30[1]}`, "");
md.push(`**Products matching on all 7 values (Excel lookup): ${productPass} / ${cachedFc.length}** · stage checks passed: ${stages.filter((s) => s.status === "PASS").length} / ${stages.length} · result: **${allStagesPass && productPass === cachedFc.length ? "PASS" : "FAIL"}**`, "");
md.push("## Stage checks", "", "| Stage | Check | Manual Excel | Website | Status |", "|---|---|---:|---:|---|");
for (const s of stages) md.push(`| ${s.stage} | ${s.check} | ${s.manual} | ${s.website} | ${s.status} |`);
md.push("", "## The two products from the first comparison", "");
for (const [p, lines] of Object.entries(traces)) { md.push(`### ${p}`, ""); for (const l of lines) md.push(`- ${l.replace(/\|/g, "\\|")}`); md.push(""); }
md.push("## Cleaned lookup (hidden characters and edge spaces removed, step 7 applied) — not used for the historical match", "");
md.push("| Product | Min stock — Excel | Min stock — Cleaned | Change | Reason |", "|---|---:|---:|---:|---|");
for (const r of cleanedRows) md.push(`| ${String(r[0]).replace(/\|/g, "\\|")} | ${r[7]} | ${r[8]} | ${r[9]} | ${String(r[10]).replace(/\|/g, "\\|")} |`);
md.push("", "## SKUID,NAME audit (recommendations only — nothing changed)", "");
md.push(`- ${d.map.length} rows; ${groups.size} distinct SKU keys (Excel equivalence: case-insensitive, untrimmed).`);
md.push(`- ${dupGroups.length} keys appear more than once; ${conflictGroups.length} of them point to different products (VLOOKUP always takes the first row).`);
md.push(`- ${unmatchedSales.length} sold SKU(s) give #N/A; ${trimmedNames.length} product name(s) in FORECAST SHEET carry an edge space.`);
md.push(`- Production seed (\`supabase/seed/fc_sku_product_map_2026-11-18.json\`): ${seedDiff} row(s) differ from the workbook's first match; ${seedProductsMissing.length} FORECAST SHEET name(s) are not in the product seed exactly as trimmed.`);
md.push("", "Conflicting duplicates (those with sales in the window first):", "", "| SKU | Rows | VLOOKUP returns | Other product(s) | Units 3m | Units 30d |", "|---|---|---|---|---:|---:|");
for (const g of conflictGroups.sort((a, b) => b.units3m - a.units3m)) md.push(`| ${g.key} | ${g.rows.map((r) => r.row).join(", ")} | ${g.picked} | ${g.products.filter((p) => p !== g.picked).join(" / ")} | ${g.units3m} | ${g.units30} |`);
md.push("", "Full lists: `FC_reconciliation_report.xlsx`, sheets PRODUCT RECONCILIATION, CLEANED COMPARISON, TRACE, SKU MAP AUDIT.", "");
writeFileSync(join(outDir, "FC_reconciliation_report.md"), md.join("\n"));

console.log(`Excel lookup: ${productPass}/${cachedFc.length} products; stage checks ${stages.filter((s) => s.status === "PASS").length}/${stages.length}; cleaned changes ${cleanedRows.length}; dup keys ${dupGroups.length} (conflicts ${conflictGroups.length}); seed diffs ${seedDiff}`);
for (const s of stages.filter((x) => x.status !== "PASS")) console.log("FAIL", s);
process.exit(allStagesPass && productPass === cachedFc.length ? 0 : 1);
