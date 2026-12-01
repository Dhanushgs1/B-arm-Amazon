import * as XLSX from "xlsx-js-style";
import type { PeriodWindow } from "@/lib/amazonSkuPeriodData";
import type { WeeklySkuPeriodData } from "@/lib/weeklySalesExport";

// Historical 7/30 Days Analysis Report for Meesho and Shopify — the Amazon report's shape (Price,
// Spend+Tax, Units, Orders, Returns, Final, CPC, ACOS, TACOS per SKU, 30-day block then 7-day block,
// both ending on the selected date), built from the same per-SKU loaders the Weekly Sales Report uses
// (meeshoSkuPeriodData.ts / shopifySkuPeriodData.ts). Amazon and Flipkart keep their own builders
// (historicalAnalysisReportExport.ts / flipkartHistoricalReportExport.ts).
//
// Formulas — the same as the Amazon Historical report (historicalAnalysisReportExport.ts):
//   Spend+Tax = ad spend × 1.18 (GST)
//   Final     = Units − All Returns
//   CPC       = Spend+Tax ÷ ad-attributed orders (Spend+Tax when there are none)
//   ACOS      = CPC ÷ Price
//   TACOS     = Spend+Tax ÷ (Price × Final); N/A when Final or Price is 0

export type HistoricalChannel = "meesho" | "shopify";

const GST = 1.18;
const NA = "N/A";

const CHANNEL_INFO: Record<HistoricalChannel, { name: string; hasAds: boolean; notes: string[] }> = {
  meesho: {
    name: "Meesho",
    hasAds: true,
    notes: [
      "Sources (Supabase): meesho_barm_ord (Units, Orders, Sales, Price), meesho_barm_return_intransit / _ofd / _delivered (Returns), barm_daily_ms_barm_ads (Spend, ad-attributed orders) — the same data as the Meesho Weekly Sales Report.",
      "Units = units ordered by Order Date, every status except CANCELLED, each Sub Order No once at its latest status. Returns = all returns (customer + courier RTO) by Return Created Date.",
      "Sales = Quantity × Supplier Listed Price (gross, before returns). Price = Sales ÷ Units.",
    ],
  },
  shopify: {
    name: "Shopify",
    hasAds: false,
    notes: [
      "Source: live Shopify orders (webhook feed), read the same way as the Shopify tab — India-time order day, test and cancelled orders left out.",
      "Units = quantity − refunded quantity per product · variant. Sales = order total (incl. tax and shipping) shared across the order's products by line value. Price = Sales ÷ Units.",
      "Returns are not in the Shopify feed (Final = Units). Google / Meta ad spend is not split per product, so Spend+Tax, CPC, ACOS and TACOS read N/A.",
    ],
  },
};

function isoAdd(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const dot = (iso: string) => iso.split("-").reverse().join(".");

async function loadFor(channel: HistoricalChannel, period: PeriodWindow): Promise<WeeklySkuPeriodData> {
  if (channel === "meesho") {
    const { loadMeeshoSkuPeriodData } = await import("@/lib/meeshoSkuPeriodData");
    return loadMeeshoSkuPeriodData({ periods: [period] });
  }
  const { loadShopifySkuPeriodData } = await import("@/lib/shopifySkuPeriodData");
  return loadShopifySkuPeriodData({ periods: [period] });
}

interface WinRow {
  spendTax: number;
  adOrders: number;
  units: number;
  orders: number;
  returns: number;
  final: number;
  sales: number;
  price: number;
}

function windowRow(data: WeeklySkuPeriodData, sku: string, label: string): WinRow {
  const p = data.visibleRows.find((r) => r.sku === sku)?.periods[label];
  const ads = data.adsOf(sku, label) as { spend?: number; adUnits?: number } | undefined;
  const units = p?.orders || 0;
  const returns = p?.allReturns || 0;
  const sales = p?.grossSales ?? p?.totalSales ?? 0;
  return {
    spendTax: (ads?.spend || 0) * GST,
    adOrders: ads?.adUnits || 0,
    units,
    orders: data.orderCountOf(sku, label),
    returns,
    final: units - returns,
    sales,
    price: units > 0 ? sales / units : 0,
  };
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function metrics(w: WinRow, price: number, hasAds: boolean) {
  if (!hasAds) return { spendTax: NA, cpc: NA, acos: NA, tacos: NA };
  const cpc = w.adOrders > 0 ? w.spendTax / w.adOrders : w.spendTax;
  const acos = price > 0 ? cpc / price : NA;
  const tacos = w.final > 0 && price > 0 ? w.spendTax / (price * w.final) : NA;
  return {
    spendTax: r2(w.spendTax),
    cpc: r2(cpc),
    acos: typeof acos === "number" ? Math.round(acos * 10000) / 10000 : acos,
    tacos: typeof tacos === "number" ? Math.round(tacos * 10000) / 10000 : tacos,
  };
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

  // Rows: every SKU active in the 30-day window (the 7-day window is inside it), sorted by 30-day sales.
  const skus = d30.rowsByCategory.map((r) => r.sku);
  const nameOf = new Map(d30.visibleRows.map((r) => [r.sku, r.name]));
  const WIN_COLS = info.hasAds
    ? ["Spend+Tax", "Ad Orders", "Units", "Orders", "Returns", "Final", "Sales", "CPC", "ACOS", "TACOS"]
    : ["Units", "Orders", "Returns", "Final", "Sales"];
  const LEAD = ["Category", "Product", "SKU ID", "Price"];
  const label30 = `Last 30 days (${dot(win30.start)} – ${dot(win30.end)})`;
  const label7 = `Last 7 days (${dot(win7.start)} – ${dot(win7.end)})`;
  const header0 = [...Array(LEAD.length).fill(""), label30, ...Array(WIN_COLS.length - 1).fill(""), label7, ...Array(WIN_COLS.length - 1).fill("")];
  const header1 = [...LEAD, ...WIN_COLS, ...WIN_COLS];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const aoa: any[][] = [header0, header1];

  const tot = { 30: { spendTax: 0, adOrders: 0, units: 0, orders: 0, returns: 0, final: 0, sales: 0 }, 7: { spendTax: 0, adOrders: 0, units: 0, orders: 0, returns: 0, final: 0, sales: 0 } };
  const worstAcos: { sku: string; name: string; spendTax: number; acos: number }[] = [];

  for (const sku of skus) {
    const w30 = windowRow(d30, sku, win30.label);
    const w7 = windowRow(d7, sku, win7.label);
    const price = r2(w30.price || w7.price);
    const cells = (w: WinRow) => {
      const m = metrics(w, price, info.hasAds);
      return info.hasAds
        ? [m.spendTax, w.adOrders, w.units, w.orders, w.returns, w.final, r2(w.sales), m.cpc, m.acos, m.tacos]
        : [w.units, w.orders, w.returns, w.final, r2(w.sales)];
    };
    aoa.push([d30.catBySku.get(sku) || "Uncategorised", nameOf.get(sku) || sku, sku, price, ...cells(w30), ...cells(w7)]);
    for (const [k, w] of [[30, w30], [7, w7]] as const) {
      const t = tot[k];
      t.spendTax += w.spendTax; t.adOrders += w.adOrders; t.units += w.units; t.orders += w.orders;
      t.returns += w.returns; t.final += w.final; t.sales += w.sales;
    }
    const m30 = metrics(w30, price, info.hasAds);
    if (info.hasAds && w30.spendTax > 500 && typeof m30.acos === "number") {
      worstAcos.push({ sku, name: nameOf.get(sku) || sku, spendTax: r2(w30.spendTax), acos: m30.acos });
    }
  }
  // An order with several products counts once in the GRAND TOTAL (the per-SKU Orders add up to more).
  const distinctOrders = (data: WeeklySkuPeriodData, label: string) => {
    const ids = new Set<string>();
    for (const sku of skus) data.orderIdsBySkuPeriod.get(`${sku}|${label}`)?.forEach((id) => ids.add(id));
    return ids.size;
  };
  tot[30].orders = distinctOrders(d30, win30.label);
  tot[7].orders = distinctOrders(d7, win7.label);
  const totCells = (t: (typeof tot)[30]) =>
    info.hasAds
      ? [r2(t.spendTax), t.adOrders, t.units, t.orders, t.returns, t.final, r2(t.sales), "", "", ""]
      : [t.units, t.orders, t.returns, t.final, r2(t.sales)];
  aoa.push(["GRAND TOTAL", "", "", "", ...totCells(tot[30]), ...totCells(tot[7])]);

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
  // ACOS / TACOS as percentages.
  if (info.hasAds) {
    for (let r = 2; r < lastRow; r++) {
      for (const c of [n30 + 8, n30 + 9, n7 + 8, n7 + 9]) {
        const ref = XLSX.utils.encode_cell({ r, c });
        if (ws[ref] && typeof ws[ref].v === "number") ws[ref].z = "0.00%";
      }
    }
  }

  const notes = [
    [`${info.name} Historical 7/30 Days Analysis Report`],
    [`Both windows end on ${dot(endDate)}: Last 30 days = ${dot(win30.start)} – ${dot(win30.end)}, Last 7 days = ${dot(win7.start)} – ${dot(win7.end)}.`],
    [`Data pulled at: ${d30.dataPulledAt}.${d30.dataThrough ? ` Latest order on file: ${dot(d30.dataThrough)}.` : ""}`],
    ...(d30.staleDays > 0 && d30.dataThrough ? [[`⚠ Orders only reach ${dot(d30.dataThrough)}, so the last ${d30.staleDays} day(s) of each window have no data (missing, not zero).`]] : []),
    ...info.notes.map((n) => [n]),
    ["Orders = distinct orders containing the product. The GRAND TOTAL counts each order once, so it is less than the sum of the rows when an order has several products."],
    ...(info.hasAds
      ? [
          ["Spend+Tax = ad spend × 1.18 (GST). Final = Units − Returns."],
          ["CPC = Spend+Tax ÷ Ad Orders (Spend+Tax when Ad Orders = 0). ACOS = CPC ÷ Price. TACOS = Spend+Tax ÷ (Price × Final), N/A when Final or Price is 0 — the same formulas as the Amazon Historical report."],
        ]
      : []),
    ...d30.returnCoverageWarnings.map((w) => [w]),
  ];
  const wsNotes = XLSX.utils.aoa_to_sheet(notes);
  wsNotes["!cols"] = [{ wch: 160 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Analysis Report");
  XLSX.utils.book_append_sheet(wb, wsNotes, "Notes");
  const filename = `${info.name}_Historical_7-30_Days_Report_${endDate}.xlsx`;
  return {
    wb,
    filename,
    skuCount: skus.length,
    win30,
    win7,
    totals30: tot[30],
    totals7: tot[7],
    dataThrough: d30.dataThrough,
    staleDays: d30.staleDays,
    topWorstAcos: worstAcos.sort((a, b) => b.acos - a.acos).slice(0, 5),
  };
}

// Browser entry point (Meesho / Shopify Download pages).
export async function exportChannelHistoricalReport(opts: { channel: HistoricalChannel; endDate: string }) {
  const { wb, filename, ...rest } = await buildChannelHistoricalReportWorkbook(opts);
  XLSX.writeFile(wb, filename, { bookSST: true, compression: true });
  return { filename, ...rest };
}
