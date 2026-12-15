import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// End-to-end build of the Flipkart Historical workbook with every Supabase-backed module swapped for
// an in-memory fake (more specific jiti aliases win over "@/"), so no database is touched.
const SRC_POSIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const FAKE = fs.mkdtempSync(path.join(os.tmpdir(), "fkhist-")).replace(/\\/g, "/");
const write = (name: string, body: string) => fs.writeFileSync(`${FAKE}/${name}.ts`, body);
write("amazonReportShared", `
export async function fetchAllRows(table, build) {
  const ops = [];
  const q = { gte(c, v) { ops.push(["gte", c, v]); return q; }, lte(c, v) { ops.push(["lte", c, v]); return q; },
    order(c, o) { ops.push(["order", c, o]); return q; }, limit(n) { ops.push(["limit", n]); return q; } };
  build(q);
  let rows = [...(globalThis.__fkFake.tables[table] || [])];
  for (const [op, c, v] of ops) {
    if (op === "gte") rows = rows.filter((r) => String(r[c]) >= v);
    if (op === "lte") rows = rows.filter((r) => String(r[c]).slice(0, 10) <= v);
    if (op === "order") rows.sort((a, b) => (String(a[c]) < String(b[c]) ? 1 : -1) * (v && v.ascending ? -1 : 1));
    if (op === "limit") rows = rows.slice(0, c);
  }
  return rows;
}`);
write("misAdapters", `
const apply = (rows, build, col) => { let lo = "", hi = "9999"; const q = { gte(c, v) { lo = v; return q; }, lte(c, v) { hi = v; return q; } }; build(q); return rows.filter((r) => r[col] >= lo && r[col] <= hi); };
export async function fetchMisFkOrders(build) { return apply(globalThis.__fkFake.tables.fk_orders, build, "order_date"); }
export async function fetchMisFkReturns(build) { return apply(globalThis.__fkFake.tables.fk_returns, build, "return_requested_date"); }`);
write("masterProductSkuid", `
export async function fetchMasterSkuidMap() { return new Map(); }
export function buildMasterSkuidResolver() { return { resolveTax: () => null, resolveName: (_s, f) => f, resolveCategory: (_s, f) => f }; }
export function gstMultiplierFromTax() { return 1.18; }`);
write("productMarketingUpload", `
export async function fetchProductMarketingMap() { return new Map(); }
export function buildProductMarketingResolver() { return { resolveName: (_s, f) => f, resolveCategory: (_s, f) => f }; }`);
write("flipkartReportUpload", `
export const FK_REPORT_LABEL = { fsn_report: "Flipkart FSN report", order_report: "Flipkart Order report", returns: "Flipkart Returns report", earn_more: "Flipkart Earn more report" };`);

const jiti = createJiti(import.meta.url, {
  alias: {
    "@/lib/amazonReportShared": `${FAKE}/amazonReportShared.ts`,
    "@/lib/misAdapters": `${FAKE}/misAdapters.ts`,
    "@/lib/masterProductSkuid": `${FAKE}/masterProductSkuid.ts`,
    "@/lib/productMarketingUpload": `${FAKE}/productMarketingUpload.ts`,
    "@/lib/flipkartReportUpload": `${FAKE}/flipkartReportUpload.ts`,
    "@/": `${SRC_POSIX}/`,
  },
});
const fk = await jiti.import(`${SRC_POSIX}/lib/flipkartHistoricalReportExport.ts`) as typeof import("./flipkartHistoricalReportExport.ts");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const XLSX = await jiti.import("xlsx-js-style") as any;

const FORBIDDEN = /Est\.|Estimat|N\/A/;
const fsn = (date: string, sku: string | null, spend: number, units: number, revenue: number) => ({
  report_date: date, campaign_id: "C1", campaign_name: "Camp", sku_id: sku, product_name: sku ?? "", ad_spend: spend,
  direct_units_sold: units, indirect_units_sold: 0, total_revenue: revenue,
});
const order = (id: string, date: string, sku: string, qty: number, status = "DELIVERED") => ({
  order_item_id: id, order_id: `OD${id}`, order_date: date, order_item_status: status, sku, fsn: `FSN-${sku}`, product_title: sku, quantity: qty,
});

(globalThis as Record<string, unknown>).__fkFake = {
  tables: {
    barm_flipkart_fsn_report: [
      fsn("2026-11-20", "X1", 60, 2, 600),
      fsn("2026-11-22", "X1", 40, 1, 400),
      fsn("2026-11-23", "B-SITZ-SALT-400G", 40, 0, 0), // no price anywhere → blank ratios
      fsn("2026-11-24", null, 10, 0, 0),               // spend with no SKU → unmapped row
      // Ad upload after the last ERP order day (26 Nov): excluded by the 15 Dec 2026 date-alignment rule.
      fsn("2026-12-02", "X1", 999, 5, 9999),
    ],
    barm_flipkart_earn_more: [],
    barm_flipkart_listings: [{ seller_sku_id: "X1", selling_price: 500, mrp: 600, stock_count: 9, listing_status: "ACTIVE" }],
    fk_orders: [
      order("1", "2026-11-15", "X1", 2),
      order("2", "2026-11-20", "X1", 2),
      order("3", "2026-11-26", "X1", 1),
      order("4", "2026-11-26", "X1", 1, "CANCELLED"),
    ],
    fk_returns: [{ order_id: "OD1", order_item_id: "1", return_id: "R1", sku: "X1", fsn: "FSN-X1", quantity: 1, return_requested_date: "2026-11-22" }],
  },
};

test("Flipkart workbook: ACOS & TACOS sheet, gross Total Sales, unmapped spend, blank on missing price, no Est./N/A", async () => {
  const built = await fk.buildFlipkartHistoricalReportWorkbook({ endDate: "2026-12-08" });
  const names: string[] = built.wb.SheetNames;
  assert.ok(names.includes("ACOS & TACOS"));
  assert.ok(!names.includes("TACOS"));
  assert.equal(names[names.length - 1], "Calculation audit");

  // Analysis report: no "real time CPC", Total Sales + Net Sales columns, no "(Est.)".
  const an = XLSX.utils.sheet_to_json(built.wb.Sheets["Analysis report"], { header: 1, defval: "" }) as unknown[][];
  const head = (an[0] as string[]).map((h) => h.trim());
  assert.ok(!head.some((h) => /real time/i.test(h)));
  assert.ok(head.includes("Total Sales") && head.includes("Net Sales"));

  // ACOS & TACOS sheet, 30-day block.
  const at = XLSX.utils.sheet_to_json(built.wb.Sheets["ACOS & TACOS"], { header: 1, defval: "" }) as unknown[][];
  const h = at[1] as string[];
  assert.equal(h[1], "FSN");
  const c = (n: string) => h.indexOf(n);
  const x1 = at.find((r) => r[0] === "X1") as unknown[];
  assert.equal(x1[c("FSN")], "FSN-X1");
  assert.equal(x1[c("Total Orders")], 5);           // cancelled line excluded
  assert.equal(x1[c("Returns")], 1);
  assert.equal(x1[c("Total Sales (gross)")], 2500); // 5 × 500, returns NOT deducted
  assert.equal(x1[c("Net Sales")], 2000);           // (5 − 1) × 500
  assert.equal(x1[c("Ad Sales")], 1000);
  assert.equal(x1[c("ACOS")], 0.118);
  assert.equal(x1[c("TACOS")], 0.0472);
  assert.equal(x1[c("CPC")], Math.round((100 * 1.18 / 3) * 100) / 100);
  const salt = at.find((r) => r[0] === "B-SITZ-SALT-400G") as unknown[];
  assert.equal(salt[c("ACOS")], "");
  assert.equal(salt[c("TACOS")], "");
  assert.ok(at.some((r) => String(r[0]).startsWith("(unmapped spend")));
  const total30 = at.find((r) => r[0] === "FLIPKART TOTAL (Σ)") as unknown[];
  assert.equal(total30[c("Ad Spend without GST")], 150);

  // Mail payload.
  assert.equal(built.totals30.spend, 150);
  assert.equal(built.totals30.totalRevenue, 2500);
  assert.equal(built.totals30.netSales, 2000);
  assert.deepEqual(built.totals30.acos, { value: 0.177, basis: "Actual" });
  assert.deepEqual(built.totals30.tacos, { value: 0.0708, basis: "Actual" });
  assert.deepEqual(built.missingPriceSkus, ["B-SITZ-SALT-400G"]);
  assert.ok(built.dataAvailabilityWarnings.some((w: string) => /Flipkart advertising is counted only through 26\.11\.2026/.test(w)), "ads after the last ERP day are flagged as excluded");
  assert.ok(built.dataAvailabilityWarnings.some((w: string) => /^⚠ Data availability: Flipkart ERP orders \(fk_orders\) only reach 26-11-2026/.test(w)));

  // Nothing user-facing reads Est. / Estimated / N/A.
  const bad: string[] = [];
  for (const name of names) {
    for (const row of XLSX.utils.sheet_to_json(built.wb.Sheets[name], { header: 1, defval: "" }) as unknown[][]) {
      for (const v of row) if (typeof v === "string" && FORBIDDEN.test(v)) bad.push(`${name}: ${v.slice(0, 80)}`);
    }
  }
  assert.deepEqual(bad, []);
  const payload = { ...built, wb: undefined };
  assert.doesNotMatch(JSON.stringify(payload), FORBIDDEN);
});
