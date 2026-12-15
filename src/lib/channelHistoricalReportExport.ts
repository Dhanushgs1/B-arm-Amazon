import * as XLSX from "xlsx-js-style";
import type { PeriodWindow } from "@/lib/amazonSkuPeriodData";
import type { WeeklySkuPeriodData } from "@/lib/weeklySalesExport";
import { ratioCell, PCT_FMT, type Ratio } from "@/lib/acosTacosRules";
import { worstAcos, type HistoricalTotals, type WorstAcosEntry } from "@/lib/historicalReportRatios";
import {
  ACOS_TACOS_SHEET_NAME, AUDIT_SHEET_NAME, acosTacosRow, acosTacosTotals, buildAcosTacosAoa, acosTacosWorksheet, auditWorksheet, acosTacosNotes,
  type AcosTacosRow, type AcosTacosSkuInput, type AcosTacosWindowInput, type AcosTacosWindowTotals,
} from "@/lib/historicalAcosTacosSheet";

// Historical 7/30 Days Analysis Report for Meesho and Shopify — per SKU, 30-day block then 7-day
// block, both ending on the selected date (never moved), built from the same per-SKU loaders the
// Weekly Sales Report uses (meeshoSkuPeriodData.ts / shopifySkuPeriodData.ts). Amazon and Flipkart
// keep their own builders (historicalAnalysisReportExport.ts / flipkartHistoricalReportExport.ts).
//
// ACOS / TACOS / CPC follow the ONE rule set (acosTacosRules.ts, user spec 9 Dec 2026) through
// historicalAcosTacosSheet.ts. Spend is ALWAYS ad spend WITHOUT GST; Spend with GST = × 1.18.
//   Meesho  Ad Sales = "Orders by ad" × selling price (the ad export has no ₹ revenue).
//           ACOS = Spend ÷ Ad Sales; spend but no ad orders → Spend ÷ price; no spend → 0%.
//           Total Sales = Σ Quantity × Supplier Listed Price of the window's non-cancelled ERP order
//           lines (meesho_barm_ord only — Weekly / Historical use ERP tables only); TACOS = Spend ÷
//           Total Sales (always computed for the selected range; a data-availability warning is shown
//           when the range runs past the ERP data). Totals are Σ ÷ Σ.
//   Shopify No ad spend data (Google / Meta spend is not split per product): Spend 0, ACOS / TACOS 0.00%.
// No cell, header, note or payload text here says "Est.", "Estimated" or "N/A".

export type HistoricalChannel = "meesho" | "shopify";

const GST = 1.18;

const CHANNEL_INFO: Record<HistoricalChannel, { name: string; hasAds: boolean; erpTable: string; notes: string[] }> = {
  meesho: {
    name: "Meesho",
    hasAds: true,
    erpTable: "meesho_barm_ord",
    notes: [
      "Sources (Supabase), ERP tables only (Weekly / Historical rule, 9 Dec 2026): meesho_barm_ord (Units, Orders, Total Sales, Price — the daily upload table barm_daily_ms_barm_orders is NOT merged in), meesho_barm_return_intransit / _ofd / _delivered (Returns), barm_daily_ms_barm_ads (Ad Spend, Orders by ad).",
      "Units = units ordered by Order Date, every status except CANCELLED, each Sub Order No once at its latest status. Returns = all returns (customer + courier RTO) by Return Created Date.",
      "Total Sales = Σ Quantity × Supplier Listed Price (Incl. GST + Commission) over the window's non-cancelled order lines — real order values, gross (before returns). Net Sales = Total Sales − Returns × Price.",
      "Ad Spend = the Meesho ad export's Spend (without GST). Spend with GST = Spend × 1.18. CPC = Spend with GST ÷ Ad Orders (Spend with GST when there are no ad orders).",
      "ACOS — the Meesho ad export reports an order count ('Orders by ad') but no ₹ ad revenue, so Ad Sales = Ad Orders × Price and ACOS = Spend ÷ Ad Sales; with spend but no ad orders, ACOS = Spend ÷ Price (one sale). No spend → 0.00%. No valid price → the cell is left blank and the SKU is listed below.",
      "TACOS = Spend ÷ Total Sales; with spend but no orders, Spend ÷ Price. No spend → 0.00%.",
      "PRICE (same rule as the Daily Ad Spend and Weekly reports — meeshoPriceRules.ts): each window has its own Price = the quantity-weighted Supplier Listed Price of that window's non-cancelled orders; a SKU with no sale in the window uses its latest earlier order's listed price. The scraped meesho_price_marketing price is not used. The Price column at the left is the 30-day price.",
      "GRAND TOTAL: ACOS = Σ Spend ÷ Σ Ad Sales; TACOS = Σ Spend ÷ Σ Total Sales — sums, never an average of the row percentages. A SKU with ad spend but no order in the 30 days still gets a row, so Σ Spend is the whole ad export's spend.",
    ],
  },
  shopify: {
    name: "Shopify",
    hasAds: false,
    erpTable: "Shopify orders",
    notes: [
      "Source: live Shopify orders (webhook feed), read the same way as the Shopify tab — India-time order day, test and cancelled orders left out.",
      "Units = quantity − refunded quantity per product · variant. Total Sales = order total (incl. tax and shipping) shared across the order's products by line value. Price = Total Sales ÷ Units.",
      "Returns are not in the Shopify feed (Final = Units, Net Sales = Total Sales).",
      "No ad spend data for Shopify: Google / Meta ad spend is not split per product, so Spend, Ad Orders, Ad Sales and CPC are 0 and ACOS / TACOS read 0.00% on every row and on the GRAND TOTAL (nothing is allocated).",
    ],
  },
};

function isoAdd(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const dot = (iso: string) => iso.split("-").reverse().join(".");

type LoadedData = WeeklySkuPeriodData & { priceOf?: PriceOf; adSkus?: string[] };

async function loadFor(channel: HistoricalChannel, period: PeriodWindow): Promise<LoadedData> {
  if (channel === "meesho") {
    const { loadMeeshoSkuPeriodData } = await import("@/lib/meeshoSkuPeriodData");
    // ERP tables only (meesho_barm_ord), strictly the selected window.
    return loadMeeshoSkuPeriodData({ periods: [period], erpOnly: true, alignAdsToErp: true });
  }
  const { loadShopifySkuPeriodData } = await import("@/lib/shopifySkuPeriodData");
  return loadShopifySkuPeriodData({ periods: [period] });
}

interface WinRow {
  /** Ad spend WITHOUT GST. */
  spend: number;
  spendTax: number;
  adOrders: number;
  units: number;
  orders: number;
  returns: number;
  final: number;
  /** Total sales revenue of the window (gross order value). */
  sales: number;
  price: number;
}

type PriceOf = (sku: string, start: string, end: string) => { price: number; source: string };

function windowRow(data: LoadedData, sku: string, label: string, win: PeriodWindow, hasAds: boolean): WinRow {
  const p = data.visibleRows.find((r) => r.sku === sku)?.periods[label];
  const ads = hasAds ? (data.adsOf(sku, label) as { spend?: number; adUnits?: number } | undefined) : undefined;
  const units = p?.orders || 0;
  const returns = p?.allReturns || 0;
  const sales = p?.grossSales ?? p?.totalSales ?? 0;
  const spend = ads?.spend || 0;
  return {
    spend,
    spendTax: spend * GST,
    adOrders: ads?.adUnits || 0,
    units,
    orders: data.orderCountOf(sku, label),
    returns,
    // Seller's Meesho rule (29 Sep 2026, same as the Meesho Weekly report): Final floored at 0 per SKU.
    final: Math.max(0, units - returns),
    sales,
    // Meesho: the shared price rule for THIS window (meeshoPriceRules.ts) — the same price the Daily
    // Ad Spend and Weekly reports use for the same SKU and dates. Shopify: its own average order value.
    price: data.priceOf ? data.priceOf(sku, win.start, win.end).price : units > 0 ? sales / units : 0,
  };
}

const r2 = (n: number) => Math.round(n * 100) / 100;

const toWindowInput = (w: WinRow): AcosTacosWindowInput => ({
  spend: w.spend, spendTax: w.spendTax, adOrders: w.adOrders, adRevenue: 0,
  orders: w.units, returns: w.returns, totalSales: w.sales, price: r2(w.price),
});

/** Ratios of one window by the shared rules (Shopify: no ads → 0%). */
const rowOf = (sku: string, name: string, w: WinRow, hasAds: boolean): AcosTacosRow => acosTacosRow(sku, "", name, toWindowInput(w), !hasAds, true);

/** Data-availability warning when the selected range runs past the last order on file (pure). */
export function dataAvailabilityWarning(o: { platform: string; table: string; dataThrough: string | null; endDate: string; staleDays: number }): string | null {
  if (!(o.staleDays > 0) || !o.dataThrough) return null;
  return `⚠ Data availability: ${o.platform} orders (${o.table}) only reach ${dot(o.dataThrough)}, but the selected range runs to ${dot(o.endDate)} — the last ${o.staleDays} day(s) of each window have no order data yet (missing, not zero). The range is not changed: Total Sales cover only the days on file while ad spend covers the whole range, so TACOS reads high until those days are loaded.`;
}

export async function buildChannelHistoricalReportWorkbook(opts: { channel: HistoricalChannel; endDate: string }) {
  const { channel, endDate } = opts;
  const info = CHANNEL_INFO[channel];
  const win30: PeriodWindow = { label: "Last 30 days", start: isoAdd(endDate, -29), end: endDate };
  const win7: PeriodWindow = { label: "Last 7 days", start: isoAdd(endDate, -6), end: endDate };
  const [d30, d7] = await Promise.all([loadFor(channel, win30), loadFor(channel, win7)]);
  if (!d30.visibleRows.length) {
    throw new Error(`No ${info.name} orders between ${win30.start} and ${win30.end}. Pick an end date the data covers.`);
  }

  // Rows: every SKU active in the 30-day window (the 7-day window is inside it), sorted by 30-day
  // sales, then every SKU with ad spend but no visible sale row (so Σ Spend is the whole ad export).
  const skus = d30.rowsByCategory.map((r) => r.sku);
  const known = new Set(skus);
  const adOnlySkus = info.hasAds ? [...new Set([...(d30.adSkus ?? []), ...(d7.adSkus ?? [])])].filter((s) => !known.has(s)).sort() : [];
  const allSkus = [...skus, ...adOnlySkus];
  const nameOf = new Map(d30.visibleRows.map((r) => [r.sku, r.name]));
  const WIN_COLS = ["Price", "Spend", "Spend+Tax", "Ad Orders", "Ad Sales", "Units", "Orders", "Returns", "Final", "Total Sales", "Net Sales", "CPC", "ACOS", "TACOS"];
  const ratioCols = WIN_COLS.map((h, i) => (h === "ACOS" || h === "TACOS" ? i : -1)).filter((i) => i >= 0);
  const moneyCols = WIN_COLS.map((h, i) => (["Price", "Spend", "Spend+Tax", "Ad Sales", "Total Sales", "Net Sales", "CPC"].includes(h) ? i : -1)).filter((i) => i >= 0);
  const LEAD = ["Category", "Product", "SKU ID", "Price"];
  const label30 = `Last 30 days (${dot(win30.start)} – ${dot(win30.end)})`;
  const label7 = `Last 7 days (${dot(win7.start)} – ${dot(win7.end)})`;
  const header0 = [...Array(LEAD.length).fill(""), label30, ...Array(WIN_COLS.length - 1).fill(""), label7, ...Array(WIN_COLS.length - 1).fill("")];
  const header1 = [...LEAD, ...WIN_COLS, ...WIN_COLS];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const aoa: any[][] = [header0, header1];

  const rows30: AcosTacosRow[] = [];
  const rows7: AcosTacosRow[] = [];
  const skuInputs: AcosTacosSkuInput[] = [];
  const unitTot = { 30: { orders: 0 }, 7: { orders: 0 } };
  const worstCandidates: { sku: string; name: string; spend: number; spendTax: number; acos: Ratio }[] = [];

  const cells = (w: WinRow, r: AcosTacosRow) => [
    r.price > 0 ? r.price : "", r2(r.spend), r2(r.spendTax), r.adOrders, r2(r.adSales), w.units, w.orders, w.returns, w.final,
    r2(r.totalSales), r2(r.netSales), r2(r.cpc), ratioCell(r.acos), ratioCell(r.tacos),
  ];
  for (const sku of allSkus) {
    const name = nameOf.get(sku) || sku;
    const w30 = windowRow(d30, sku, win30.label, win30, info.hasAds);
    const w7 = windowRow(d7, sku, win7.label, win7, info.hasAds);
    const a30 = rowOf(sku, name, w30, info.hasAds);
    const a7 = rowOf(sku, name, w7, info.hasAds);
    rows30.push(a30);
    rows7.push(a7);
    skuInputs.push({ sku, productId: "", name, w30: toWindowInput(w30), w7: toWindowInput(w7) });
    const price = r2(w30.price || w7.price);
    aoa.push([d30.catBySku.get(sku) || (known.has(sku) ? "Uncategorised" : "Ad spend, no order"), name, sku, price > 0 ? price : "", ...cells(w30, a30), ...cells(w7, a7)]);
    if (info.hasAds) worstCandidates.push({ sku, name, spend: w30.spend, spendTax: w30.spendTax, acos: a30.acos });
  }
  // An order with several products counts once in the GRAND TOTAL (the per-SKU Orders add up to more).
  const distinctOrders = (data: WeeklySkuPeriodData, label: string) => {
    const ids = new Set<string>();
    for (const sku of allSkus) data.orderIdsBySkuPeriod.get(`${sku}|${label}`)?.forEach((id) => ids.add(id));
    return ids.size;
  };
  unitTot[30].orders = distinctOrders(d30, win30.label);
  unitTot[7].orders = distinctOrders(d7, win7.label);
  // Overall ratios from the sums (never an average of row percentages).
  const T30 = acosTacosTotals(rows30, !info.hasAds);
  const T7 = acosTacosTotals(rows7, !info.hasAds);
  const totCells = (T: AcosTacosWindowTotals, orders: number) => [
    "", r2(T.spend), r2(T.spendTax), T.adOrders, r2(T.adSales), T.orders, orders, T.returns, T.final,
    r2(T.totalSales), r2(T.netSales), r2(T.cpc), ratioCell(T.acos), ratioCell(T.tacos),
  ];
  aoa.push(["GRAND TOTAL", "", "", "", ...totCells(T30, unitTot[30].orders), ...totCells(T7, unitTot[7].orders)]);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const lastRow = aoa.length - 1;
  const n30 = LEAD.length, n7 = LEAD.length + WIN_COLS.length;
  ws["!merges"] = [
    { s: { r: 0, c: n30 }, e: { r: 0, c: n30 + WIN_COLS.length - 1 } },
    { s: { r: 0, c: n7 }, e: { r: 0, c: n7 + WIN_COLS.length - 1 } },
  ];
  ws["!cols"] = [{ wch: 18 }, { wch: 42 }, { wch: 22 }, { wch: 10 }, ...Array(WIN_COLS.length * 2).fill({ wch: 11 })];
  ws["!freeze"] = { xSplit: 3, ySplit: 2 };
  const headStyle = (fill: string) => ({ font: { bold: true, color: { rgb: "FFFFFF" } }, fill: { fgColor: { rgb: fill } }, alignment: { horizontal: "center", vertical: "center", wrapText: true } });
  for (let c = 0; c < header1.length; c++) {
    const fill = c < n30 ? "374151" : c < n7 ? "1D4ED8" : "047857";
    for (const r of [0, 1]) {
      const ref = XLSX.utils.encode_cell({ r, c });
      if (!ws[ref]) ws[ref] = { t: "s", v: "" };
      ws[ref].s = headStyle(fill);
    }
    const tRef = XLSX.utils.encode_cell({ r: lastRow, c });
    if (ws[tRef]) ws[tRef].s = { font: { bold: true }, fill: { fgColor: { rgb: "F3F4F6" } } };
  }
  // Number formats: ₹ columns to 2 dp, ACOS / TACOS as percentages (GRAND TOTAL included).
  for (let r = 2; r <= lastRow; r++) {
    for (const base of [n30, n7]) {
      for (const i of moneyCols) {
        const ref = XLSX.utils.encode_cell({ r, c: base + i });
        if (ws[ref] && typeof ws[ref].v === "number") ws[ref].z = "#,##0.00";
      }
      for (const i of ratioCols) {
        const ref = XLSX.utils.encode_cell({ r, c: base + i });
        if (ws[ref] && typeof ws[ref].v === "number") ws[ref].z = PCT_FMT;
      }
    }
  }

  // ACOS & TACOS sheet (per SKU, both windows, platform total rows) + internal audit sheet.
  const sheet = buildAcosTacosAoa({ platform: info.name, idHeader: "Product ID", label30, label7, skus: skuInputs, noAds: !info.hasAds, floorFinalAtZero: true });
  const wsAt = acosTacosWorksheet(sheet);

  // Data availability (selected range is never changed; the gap is reported instead).
  const availability = dataAvailabilityWarning({ platform: info.name, table: info.erpTable, dataThrough: d30.dataThrough, endDate, staleDays: d30.staleDays });
  const loaderWarnings = d30.returnCoverageWarnings.filter((w) => !(channel === "shopify" && /orders only reach/.test(w)));
  const dataAvailabilityWarnings = [...(availability ? [availability] : []), ...loaderWarnings];
  const missingPriceSkus = [...new Set(sheet.missingPrice.map((m) => m.sku))];

  const notes = [
    [`${info.name} Historical 7/30 Days Analysis Report`],
    [`Both windows end on the selected date ${dot(endDate)} (never moved): Last 30 days = ${dot(win30.start)} – ${dot(win30.end)}, Last 7 days = ${dot(win7.start)} – ${dot(win7.end)}.`],
    [`Data pulled at: ${d30.dataPulledAt}.${d30.dataThrough ? ` Latest order on file: ${dot(d30.dataThrough)}.` : ""}`],
    ...dataAvailabilityWarnings.map((w) => [w]),
    ...(missingPriceSkus.length
      ? [[`⚠ No valid selling price for ${missingPriceSkus.length} SKU(s) with ad spend: ${missingPriceSkus.slice(0, 20).join(", ")}${missingPriceSkus.length > 20 ? " …" : ""}. Their ACOS / TACOS cells are blank (no price is invented); see the Calculation audit sheet.`]]
      : []),
    ...info.notes.map((n) => [n]),
    ["Orders = distinct orders containing the product. The GRAND TOTAL counts each order once, so it is less than the sum of the rows when an order has several products."],
    ["Final = Units − Returns. ACOS / TACOS cells are values (no formulas); spend in every ratio is Spend with Tax (ad spend × 1.18, GST-inclusive business metric, 10 Dec 2026)."],
    ...acosTacosNotes(info.name, {
      noAds: !info.hasAds,
      adSalesLine: "Ad Sales = Ad Orders ('Orders by ad') × Selling Price — the Meesho ad export has no ₹ ad revenue.",
      totalSalesLine: `Total Orders on the "${ACOS_TACOS_SHEET_NAME}" sheet = units ordered (the Units column of the Analysis Report). Total Sales (gross) = the window's real order value, before returns.`,
    }).map((n) => [n]),
  ];
  const wsNotes = XLSX.utils.aoa_to_sheet(notes);
  wsNotes["!cols"] = [{ wch: 160 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Analysis Report");
  XLSX.utils.book_append_sheet(wb, wsAt, ACOS_TACOS_SHEET_NAME);
  XLSX.utils.book_append_sheet(wb, wsNotes, "Notes");
  XLSX.utils.book_append_sheet(wb, auditWorksheet(sheet.audit), AUDIT_SHEET_NAME);
  const filename = `${info.name}_Historical_7-30_Days_Report_${endDate}.xlsx`;
  // totals keep their old fields (units, orders, sales, spendTax, adSalesEst …) and carry the shared
  // HistoricalTotals ones (spend ex-GST, adRevenue = Σ ad sales, totalRevenue, acos / tacos RatioJson),
  // plus netSales / adSales / cpc. adSalesEst / estAdRevenue are kept for saved-payload compatibility.
  const totalsJson = (T: AcosTacosWindowTotals, orders: number) => ({
    adOrders: T.adOrders,
    adSales: r2(T.adSales), adSalesEst: r2(T.adSales),
    units: T.orders, orders, returns: T.returns, final: T.final,
    sales: r2(T.totalSales), netSales: r2(T.netSales), cpc: r2(T.cpc),
    ...T.json,
  }) satisfies HistoricalTotals & Record<string, unknown>;
  const topWorstAcos: WorstAcosEntry[] = worstAcos(worstCandidates);
  return {
    wb,
    filename,
    skuCount: allSkus.length,
    win30,
    win7,
    totals30: totalsJson(T30, unitTot[30].orders),
    totals7: totalsJson(T7, unitTot[7].orders),
    dataThrough: d30.dataThrough,
    staleDays: d30.staleDays,
    topWorstAcos,
    /** "⚠ Data availability" + return-coverage warnings, for the mail notes. */
    dataAvailabilityWarnings,
    /** SKUs whose ACOS / TACOS is blank for lack of a valid selling price. */
    missingPriceSkus,
    noAds: !info.hasAds,
  };
}

// Browser entry point (Meesho / Shopify Download pages).
export async function exportChannelHistoricalReport(opts: { channel: HistoricalChannel; endDate: string }) {
  const { wb, filename, ...rest } = await buildChannelHistoricalReportWorkbook(opts);
  XLSX.writeFile(wb, filename, { bookSST: true, compression: true });
  return { filename, ...rest };
}
