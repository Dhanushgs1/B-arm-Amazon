// The "ACOS & TACOS" sheet of the Flipkart / Meesho / Shopify Historical 7/30 Days reports, and the
// figures behind its platform total rows (which are also what the Historical mail shows).
//
// One block per window (Last 30 days, then Last 7 days). Each block: one row per SKU and a platform
// total row whose ₹ / unit figures are the plain sums of the SKU rows above it and whose ratios come
// from those sums (Σ ÷ Σ, never an average of row percentages). Spend that carries no SKU goes on its
// own "(unmapped spend — no SKU)" row so the SKU rows still add up to the platform total.
//
// Every ratio is computed by acosTacosRules.ts (user spec 9 Dec 2026):
//   Spend           = ad spend WITHOUT GST; Spend with GST = × the SKU's GST multiplier (1.18 default).
//   Ad Sales        = actual ad revenue, else ad orders × selling price (Meesho: always the latter).
//   Total Sales     = actual gross order revenue, else ordered units × selling price (gross, returns
//                     NOT deducted). Net Sales = Total Sales − Returns × selling price.
//   ACOS / TACOS    = Spend ÷ Ad Sales / Spend ÷ Total Sales, with the price fallbacks of
//                     acosTacosRules.ts; no spend → 0.00%; no valid price where one is needed → blank.
//   CPC             = Spend with GST ÷ ad orders (Spend with GST when there are no ad orders).
// No cell here ever reads "Est.", "Estimated" or "N/A".

import * as XLSX from "xlsx-js-style";
import { acos, tacos, adSalesValue, cpc, ratioCell, PCT_FMT, auditAoa, AUDIT_SHEET_NAME, type Ratio, type AuditRow } from "./acosTacosRules.ts";
import { historicalTotals, type HistoricalTotals } from "./historicalReportRatios.ts";

export const ACOS_TACOS_SHEET_NAME = "ACOS & TACOS";
export { AUDIT_SHEET_NAME };
export const UNMAPPED_SKU_LABEL = "(unmapped spend — no SKU)";
const GST = 1.18;

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const r2 = (v: number) => Math.round(v * 100) / 100;

/** One SKU's figures for one window. */
export interface AcosTacosWindowInput {
  /** Ad spend WITHOUT GST. */
  spend: number;
  /** Ad spend WITH GST; defaults to spend × 1.18. */
  spendTax?: number;
  /** Ad-attributed orders (units). */
  adOrders: number;
  /** Actual ad revenue from the ad platform (₹); 0 / undefined = none on file (Meesho). */
  adRevenue?: number;
  /** Ordered units (non-cancelled) in the window. */
  orders: number;
  /** Returned units in the window. */
  returns: number;
  /** Actual gross order revenue (₹); 0 / undefined = none on file → ordered units × price. */
  totalSales?: number;
  /** Selling price for this window; 0 = no valid price. */
  price: number;
}
export interface AcosTacosSkuInput {
  sku: string;
  /** FSN (Flipkart) / product id; "" when none exists. */
  productId?: string;
  name: string;
  w30: AcosTacosWindowInput;
  w7: AcosTacosWindowInput;
}

/** A computed row (SKU or total) of one window. */
export interface AcosTacosRow {
  sku: string;
  productId: string;
  name: string;
  price: number;
  spend: number;
  spendTax: number;
  adOrders: number;
  adSales: number;
  orders: number;
  returns: number;
  final: number;
  totalSales: number;
  netSales: number;
  cpc: number;
  acos: Ratio;
  tacos: Ratio;
}

/** Per-SKU row of one window, by the shared rules. */
export function acosTacosRow(sku: string, productId: string, name: string, w: AcosTacosWindowInput, noAds = false): AcosTacosRow {
  const price = n(w.price) > 0 ? n(w.price) : 0;
  const spend = noAds ? 0 : n(w.spend);
  const spendTax = noAds ? 0 : w.spendTax !== undefined ? n(w.spendTax) : spend * GST;
  const adOrders = noAds ? 0 : n(w.adOrders);
  const adRevenue = noAds ? 0 : n(w.adRevenue);
  const orders = n(w.orders);
  const returns = n(w.returns);
  const actualSales = n(w.totalSales);
  const totalSales = actualSales > 0 ? actualSales : price > 0 ? Math.max(0, orders) * price : 0;
  return {
    sku, productId, name, price, spend, spendTax, adOrders,
    adSales: adSalesValue(adRevenue, adOrders, price),
    orders, returns, final: orders - returns,
    totalSales,
    netSales: totalSales - (price > 0 ? returns * price : 0),
    cpc: cpc(spendTax, adOrders),
    acos: acos({ spend, adRevenue, adOrders, sellingPrice: price }),
    // Actual revenue only as totalRevenue, so the audit sheet can tell actual from qty × price.
    tacos: tacos({ spend, totalRevenue: actualSales, orders, sellingPrice: price }),
  };
}

export interface AcosTacosWindowTotals {
  spend: number;
  spendTax: number;
  adOrders: number;
  adSales: number;
  orders: number;
  returns: number;
  final: number;
  totalSales: number;
  netSales: number;
  cpc: number;
  acos: Ratio;
  tacos: Ratio;
  /** Mail-payload form (HistoricalTotals: spend, spendTax, adRevenue = Σ ad sales, totalRevenue, acos/tacos RatioJson). */
  json: HistoricalTotals;
}

/** Platform total of a window: plain sums of the rows; ratios Σ spend ÷ Σ ad sales / Σ total sales. */
export function acosTacosTotals(rows: AcosTacosRow[], noAds = false): AcosTacosWindowTotals {
  const s = { spend: 0, spendTax: 0, adOrders: 0, adSales: 0, orders: 0, returns: 0, totalSales: 0, netSales: 0 };
  for (const r of rows) {
    s.spend += r.spend; s.spendTax += r.spendTax; s.adOrders += r.adOrders; s.adSales += r.adSales;
    s.orders += r.orders; s.returns += r.returns; s.totalSales += r.totalSales; s.netSales += r.netSales;
  }
  const t = historicalTotals({ spend: s.spend, spendTax: s.spendTax, adRevenue: s.adSales, totalRevenue: s.totalSales, noAds });
  return { ...s, final: s.orders - s.returns, cpc: cpc(s.spendTax, s.adOrders), acos: t.acos, tacos: t.tacos, json: t.json };
}

export interface AcosTacosSheetOpts {
  /** "Flipkart" / "Meesho" / "Shopify". */
  platform: string;
  /** Header of the product-id column: "FSN" for Flipkart, "Product ID" elsewhere. */
  idHeader: string;
  label30: string;
  label7: string;
  skus: AcosTacosSkuInput[];
  /** Spend (without GST) with no SKU, per window — becomes the unmapped row. */
  unmapped?: { w30?: { spend: number; spendTax?: number; adOrders?: number; adRevenue?: number }; w7?: { spend: number; spendTax?: number; adOrders?: number; adRevenue?: number } };
  /** No ad spend data for the platform at all (Shopify): spend 0, ACOS / TACOS 0.00%. */
  noAds?: boolean;
}

export const acosTacosHeader = (idHeader: string) => [
  "SKU", idHeader, "Product Name", "Selling Price", "Ad Spend without GST", "Ad Spend with GST", "Ad Orders", "Ad Sales",
  "Total Orders", "Returns", "Final Orders", "Total Sales (gross)", "Net Sales", "CPC", "ACOS", "TACOS",
];
const MONEY_COLS = [3, 4, 5, 7, 11, 12, 13];
const UNIT_COLS = [6, 8, 9, 10];
const RATIO_COLS = [14, 15];

const rowCells = (r: AcosTacosRow): (string | number)[] => [
  r.sku, r.productId, r.name, r.price > 0 ? r2(r.price) : "",
  r2(r.spend), r2(r.spendTax), r.adOrders, r2(r.adSales), r.orders, r.returns, r.final,
  r2(r.totalSales), r2(r.netSales), r2(r.cpc), ratioCell(r.acos), ratioCell(r.tacos),
];

export interface AcosTacosSheetResult {
  aoa: (string | number)[][];
  /** Row indexes (0-based) of the two header rows and the two total rows. */
  headerRows: number[];
  totalRows: number[];
  rows30: AcosTacosRow[];
  rows7: AcosTacosRow[];
  totals30: AcosTacosWindowTotals;
  totals7: AcosTacosWindowTotals;
  /** Rows for the internal Calculation audit sheet (SKU rows and both totals). */
  audit: AuditRow[];
  /** SKU / window pairs whose ratio is blank for lack of a valid selling price. */
  missingPrice: { sku: string; window: string }[];
}

/** Builds the sheet's AOA and totals (pure: no Supabase). */
export function buildAcosTacosAoa(o: AcosTacosSheetOpts): AcosTacosSheetResult {
  const header = acosTacosHeader(o.idHeader);
  const width = header.length;
  const aoa: (string | number)[][] = [];
  const headerRows: number[] = [];
  const totalRows: number[] = [];
  const audit: AuditRow[] = [];
  const missingPrice: { sku: string; window: string }[] = [];

  const block = (label: string, key: "w30" | "w7") => {
    const rows = o.skus.map((s) => acosTacosRow(s.sku, s.productId || "", s.name, s[key], o.noAds));
    const um = o.unmapped?.[key];
    if (!o.noAds && um && (n(um.spend) > 0 || n(um.spendTax) > 0)) {
      rows.push(acosTacosRow(UNMAPPED_SKU_LABEL, "", "Ad spend whose ad row has no SKU", {
        spend: um.spend, spendTax: um.spendTax, adOrders: n(um.adOrders), adRevenue: n(um.adRevenue), orders: 0, returns: 0, price: 0,
      }));
    }
    const totals = acosTacosTotals(rows, o.noAds);
    const title = [`${o.platform} — ${label}`, ...Array(width - 1).fill("")];
    aoa.push(title);
    headerRows.push(aoa.length);
    aoa.push(header);
    for (const r of rows) {
      aoa.push(rowCells(r));
      audit.push({ platform: o.platform, window: label, sku: r.sku, name: r.name, sellingPrice: r.price, spend: r.spend, adSales: r.adSales, totalSales: r.totalSales, acos: r.acos, tacos: r.tacos });
      // The unmapped row has no SKU, hence no price: its ratios are blank but it is not a price issue.
      if (r.sku !== UNMAPPED_SKU_LABEL && (r.acos.basis === "MissingPrice" || r.tacos.basis === "MissingPrice")) missingPrice.push({ sku: r.sku, window: label });
    }
    totalRows.push(aoa.length);
    aoa.push([
      `${o.platform.toUpperCase()} TOTAL (Σ)`, "", "", "",
      r2(totals.spend), r2(totals.spendTax), totals.adOrders, r2(totals.adSales), totals.orders, totals.returns, totals.final,
      r2(totals.totalSales), r2(totals.netSales), r2(totals.cpc), ratioCell(totals.acos), ratioCell(totals.tacos),
    ]);
    audit.push({ platform: o.platform, window: label, sku: `${o.platform.toUpperCase()} TOTAL`, name: "Σ of the SKU rows", sellingPrice: 0, spend: totals.spend, adSales: totals.adSales, totalSales: totals.totalSales, acos: totals.acos, tacos: totals.tacos });
    return { rows, totals };
  };

  const b30 = block(o.label30, "w30");
  aoa.push(Array(width).fill(""));
  const b7 = block(o.label7, "w7");
  return { aoa, headerRows, totalRows, rows30: b30.rows, rows7: b7.rows, totals30: b30.totals, totals7: b7.totals, audit, missingPrice };
}

const acosColor = (v: number) => (v < 0.25 ? "92D050" : v > 0.4 ? "FF0000" : "FFCC00");

/** Styled worksheet for the AOA above. */
export function acosTacosWorksheet(res: AcosTacosSheetResult): XLSX.WorkSheet {
  const ws = XLSX.utils.aoa_to_sheet(res.aoa);
  const width = res.aoa[res.headerRows[0]]?.length ?? 16;
  const titleRows = res.headerRows.map((h) => h - 1);
  ws["!merges"] = titleRows.map((r) => ({ s: { r, c: 0 }, e: { r, c: width - 1 } }));
  for (let r = 0; r < res.aoa.length; r++) {
    const isTitle = titleRows.includes(r);
    const isHead = res.headerRows.includes(r);
    const isTotal = res.totalRows.includes(r);
    for (let c = 0; c < width; c++) {
      const ref = XLSX.utils.encode_cell({ r, c });
      if (isTitle || isHead) {
        if (!ws[ref]) ws[ref] = { t: "s", v: "" };
        ws[ref].s = {
          font: { bold: true, color: { rgb: "FFFFFF" }, sz: isTitle ? 11 : 10 },
          fill: { fgColor: { rgb: isTitle ? "312E81" : "4F46E5" } },
          alignment: { horizontal: isTitle ? "left" : "center", vertical: "center", wrapText: true },
        };
        continue;
      }
      const cell = ws[ref];
      if (!cell) continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const style: any = { alignment: { vertical: "center", horizontal: c <= 2 ? "left" : "center" } };
      if (isTotal) {
        style.font = { bold: true };
        style.fill = { fgColor: { rgb: "F3F4F6" } };
        style.border = { top: { style: "medium", color: { rgb: "312E81" } } };
      }
      if (typeof cell.v === "number") {
        if (MONEY_COLS.includes(c)) style.numFmt = "#,##0.00";
        else if (UNIT_COLS.includes(c)) style.numFmt = "#,##0";
        else if (RATIO_COLS.includes(c)) {
          style.numFmt = PCT_FMT;
          cell.z = PCT_FMT;
          if (cell.v > 0 && !isTotal) {
            style.fill = { fgColor: { rgb: acosColor(cell.v) } };
            style.font = { color: { rgb: cell.v > 0.4 ? "FFFFFF" : "000000" }, bold: true };
          }
        }
      }
      cell.s = style;
    }
  }
  ws["!cols"] = [{ wch: 26 }, { wch: 18 }, { wch: 48 }, ...Array(width - 3).fill({ wch: 12 })];
  ws["!views"] = [{ state: "frozen", xSplit: 1, ySplit: 0 }];
  return ws;
}

/** The internal "Calculation audit" worksheet (append it last). */
export function auditWorksheet(rows: AuditRow[]): XLSX.WorkSheet {
  const aoa = auditAoa(rows);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  for (let r = 1; r < aoa.length; r++) {
    for (const c of [8, 11]) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (cell && typeof cell.v === "number") cell.z = PCT_FMT;
    }
  }
  for (let c = 0; c < aoa[0].length; c++) {
    const cell = ws[XLSX.utils.encode_cell({ r: 0, c })];
    if (cell) cell.s = { font: { bold: true, color: { rgb: "FFFFFF" } }, fill: { fgColor: { rgb: "374151" } } };
  }
  ws["!cols"] = [{ wch: 10 }, { wch: 34 }, { wch: 26 }, { wch: 40 }, ...Array(aoa[0].length - 4).fill({ wch: 14 })];
  return ws;
}

/** Notes lines describing the sheet (shared wording across the three reports). */
export function acosTacosNotes(platform: string, opts: { adSalesLine: string; totalSalesLine: string; noAds?: boolean }): string[] {
  if (opts.noAds) {
    return [
      `"${ACOS_TACOS_SHEET_NAME}" sheet: one block per window (Last 30 days, then Last 7 days), one row per SKU and a ${platform} total row (Σ of the SKU rows).`,
      `There is no ad spend data for ${platform} (Google / Meta spend is not split per product), so Ad Spend, Ad Orders, Ad Sales and CPC are 0 and ACOS / TACOS read 0.00% on every row and total.`,
      opts.totalSalesLine,
      "Net Sales = Total Sales − Returns × Selling Price. Final Orders = Total Orders − Returns.",
    ];
  }
  return [
    `"${ACOS_TACOS_SHEET_NAME}" sheet: one block per window (Last 30 days, then Last 7 days), one row per SKU and a ${platform} total row. Every ₹ / unit figure on the total row is the plain sum of the SKU rows above it; any ad spend whose row carries no SKU is listed on its own "${UNMAPPED_SKU_LABEL}" row so the sums still match.`,
    "Ad Spend without GST is the ad export's spend (excludes GST); Ad Spend with GST = × the SKU's GST rate (18% when none is on file). Every ratio uses spend WITHOUT GST.",
    opts.adSalesLine,
    opts.totalSalesLine,
    "Net Sales = Total Sales − Returns × Selling Price (shown separately; not used in any ratio). Final Orders = Total Orders − Returns.",
    "ACOS = Ad Spend without GST ÷ Ad Sales. With spend but no ad orders, ACOS = spend ÷ selling price (one sale). No spend → 0.00%.",
    "TACOS = Ad Spend without GST ÷ Total Sales. With spend but no orders, TACOS = spend ÷ selling price. No spend → 0.00%. The selling-price fallback is used for that one ratio only — it is never added to Ad Sales, Total Sales or any total.",
    "Total rows: ACOS = Σ spend ÷ Σ Ad Sales, TACOS = Σ spend ÷ Σ Total Sales — from the sums, never an average of row percentages.",
    "CPC = Ad Spend with GST ÷ Ad Orders (Ad Spend with GST when there are no ad orders).",
    "A ratio that needs a selling price when the SKU has no valid price is left blank (no price is invented); such SKUs are listed below and on the Calculation audit sheet.",
    "Calculation audit sheet (internal): per row, whether each ratio used actual revenue, ad orders / units × price, or the selling-price fallback.",
  ];
}
