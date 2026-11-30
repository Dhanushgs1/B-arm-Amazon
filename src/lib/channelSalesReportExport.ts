import * as XLSX from "xlsx-js-style";
import {
  CHANNEL_LABEL, change, dot, grossOf, reportFilename, reportTitle, summarizePeriod,
  type PeriodSummary, type ReportWindows, type SalesChannel, type SkuRowLike,
} from "@/lib/channelSalesReportRules";

// The Weekly / Monthly Sales Report — ONE format for Amazon, Flipkart, Meesho and Website.
//   Summary     the KPIs of this period vs the previous one (Units, Orders, Returns, Net Units, Gross
//               Sales, Net Sales, AOV) and every data-coverage warning the loader raised.
//   SKU-wise    one row per product: both periods side by side, a TOTAL row.
//   Department  sales and units per department, both periods.
//   Notes       how each figure is worked out for THIS marketplace, and where its data comes from.
// The same workbook is the Download and the mail attachment (/api/channel-sales-report), so the two
// can never differ.

export interface ChannelReportData {
  dataPulledAt: string;
  dataThrough: string | null;
  returnCoverageWarnings: string[];
  visibleRows: (SkuRowLike & { periods: Record<string, { orders: number; allReturns: number; returns: number; totalOrders: number; price: number; totalSales: number; grossSales?: number } | undefined> })[];
  catBySku: Map<string, string>;
  orderIdsBySkuPeriod: Map<string, Set<string>>;
}

/** How each marketplace's figures are worked out — printed on the Notes sheet. */
export const METHOD_NOTES: Record<SalesChannel, string[]> = {
  amazon: [
    "Source: the MIS (ERP) amazon_orders feed; any IST day it has no orders for is filled from the verified daily 'AM ord' upload (named on the Summary sheet when it happens). Returns: AM + FBA + SellerFlex returns.",
    "Units = units ordered, cancelled and non-standard (S02-…) orders excluded, by IST purchase day. Gross Sales = Amazon's item price (line total) before returns.",
    "Net Units = Units − All Returns; Net Sales = Price × Net Units. A product with returns but no orders in a period takes its price from the other period, the return's own value, or its listing.",
  ],
  flipkart: [
    "Source: the MIS fk_orders / fk_returns feeds — each order line once at its latest status, each return once.",
    "Units = units ordered, cancelled lines excluded. Returns by Return Requested Date; Customer Returns exclude courier returns.",
    "Net Units = Units − All Returns, floored at 0 per product (the Flipkart Weekly and Historical reports' Final rule).",
    "REVENUE = Invoiced sales: the actual Buyer Invoice Amount of each order line's sale event in the ERP MIS input (flipkart_monthly_mis_input), matched by Flipkart Order ID + SKU — the figure the ERP MIS reports. Lines with no invoice data yet (the MIS is loaded once a month) are NOT estimated: they are counted as 'Units without invoice data' with their listing-price value shown separately.",
    "Order value at listing price = current listing price (barm_flipkart_listings) × Units, kept as a separate figure; Net Sales = listing price × Net Units. Listing prices were about 25% above invoiced prices in October 2026, so the listing figures read high.",
  ],
  meesho: [
    "Source: meesho_barm_ord and the daily 'MS BARM ord' upload, one row per sub-order (latest load; a sub-order cancelled in any copy stays cancelled). Returns: the three meesho_barm_return_* tables, each sub-order once.",
    "Units = quantity, cancelled excluded. Gross Sales = Quantity × Supplier Listed Price (incl. GST + commission). Net Units = Units − All Returns (floored at 0 per product); Net Sales = Price × Net Units.",
  ],
  website: [
    "Source: WooCommerce orders (barm_online_orders — history, up to 21 Sep 2026) plus Shopify orders LIVE from Shopify's webhooks (barm_shopify_order_lines_live, from 17 Sep 2026). The two stores never share an order, so both are counted in full. Uploaded Shopify files are not used.",
    "Shopify: Units = quantity minus refunded units; cancelled, voided and test orders excluded; Sales = line total (tax-inclusive, after discounts, without shipping). WooCommerce: only 'Received' orders; Sales = Order Total Amount once per order (includes shipping).",
    "Returns are not tracked for the website, so Net = Gross.",
  ],
};

const inr = (n: number) => Math.round(n * 100) / 100;

export interface BuiltChannelReport {
  wb: XLSX.WorkBook;
  filename: string;
  current: PeriodSummary;
  previous: PeriodSummary;
  skuCount: number;
}

export function buildChannelSalesWorkbook(opts: { channel: SalesChannel; windows: ReportWindows; data: ChannelReportData; accountName: string }): BuiltChannelReport {
  const { channel, windows: w, data, accountName } = opts;
  const C = w.current.label, P = w.previous.label;
  const rows = data.visibleRows.filter((r) => r.periods[C] || r.periods[P]);
  const cur = summarizePeriod(rows, data.orderIdsBySkuPeriod, C);
  const prev = summarizePeriod(rows, data.orderIdsBySkuPeriod, P);
  const periodWord = w.period === "weekly" ? "week" : "month";
  const head = { font: { bold: true, color: { rgb: "FFFFFF" } }, fill: { fgColor: { rgb: "1F4FA3" } }, alignment: { vertical: "center", wrapText: true } };
  const bold = { font: { bold: true } };
  const wb = XLSX.utils.book_new();

  // ── Summary ──
  const metric = (name: string, a: number, b: number, money = false) => [name, money ? inr(a) : a, money ? inr(b) : b, money ? inr(b - a) : b - a, change(a, b) ?? ""];
  const sAoa: (string | number)[][] = [
    [`${accountName} ${reportTitle(channel, w.period)}`],
    [`This ${periodWord}: ${C} (${dot(w.current.start)} to ${dot(w.current.end)})${w.partialCurrent ? " — NOT COMPLETE: runs past yesterday" : ""}`],
    [`Previous ${periodWord}: ${P} (${dot(w.previous.start)} to ${dot(w.previous.end)})`],
    [`Data through: ${data.dataThrough ? dot(data.dataThrough) : "no orders"} · pulled ${data.dataPulledAt}`],
    [],
    ["Metric", `Previous (${P})`, `This (${C})`, "Change", "Change %"],
    metric("Units ordered", prev.units, cur.units),
    metric("Orders (distinct)", prev.orders, cur.orders),
    metric("All returns (units)", prev.allReturns, cur.allReturns),
    metric("Customer returns (units)", prev.customerReturns, cur.customerReturns),
    metric("Net units", prev.netUnits, cur.netUnits),
    ...(cur.invoice || prev.invoice
      ? [
          metric("Invoiced sales (₹) — revenue", prev.invoice?.sales || 0, cur.invoice?.sales || 0, true),
          metric("Units invoiced", prev.invoice?.units || 0, cur.invoice?.units || 0),
          metric("Units without invoice data", prev.invoice?.missingUnits || 0, cur.invoice?.missingUnits || 0),
          metric("…their value at listing price (₹)", prev.invoice?.missingValue || 0, cur.invoice?.missingValue || 0, true),
          metric("Order value at listing price (₹)", prev.grossSales, cur.grossSales, true),
        ]
      : [metric("Gross sales (₹)", prev.grossSales, cur.grossSales, true)]),
    metric("Net sales (₹)", prev.netSales, cur.netSales, true),
    prev.aov === null || cur.aov === null
      ? ["Avg order value (₹)", prev.aov === null ? "n/a" : inr(prev.aov), cur.aov === null ? "n/a" : inr(cur.aov), "", ""]
      : metric("Avg order value (₹)", prev.aov, cur.aov, true),
    [],
    ...(data.returnCoverageWarnings.length ? [["Data coverage"], ...data.returnCoverageWarnings.map((x) => [x])] : [["Data coverage: no gaps reported by the source tables."]]),
  ];
  const wsS = XLSX.utils.aoa_to_sheet(sAoa);
  wsS["A1"].s = { font: { bold: true, sz: 14 } };
  for (let c = 0; c < 5; c++) { const cell = wsS[XLSX.utils.encode_cell({ r: 5, c })]; if (cell) cell.s = head; }
  const lastMetricRow = 5 + sAoa.slice(6).findIndex((row) => !row.length) ;
  for (let r = 6; r <= lastMetricRow; r++) {
    for (let c = 1; c <= 3; c++) { const cell = wsS[XLSX.utils.encode_cell({ r, c })]; if (cell && cell.t === "n") cell.z = "#,##0.##"; }
    const pc = wsS[XLSX.utils.encode_cell({ r, c: 4 })]; if (pc && pc.t === "n") pc.z = "0.0%";
  }
  wsS["!cols"] = [{ wch: 28 }, { wch: 20 }, { wch: 20 }, { wch: 14 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, wsS, "Summary");

  // ── SKU-wise ──
  const hasInvoice = !!(cur.invoice || prev.invoice);
  const cols = ["SKU", "Product", "Department", `Units ${P}`, `Units ${C}`, "All Returns", "Customer Returns", "Net Units", "Price", "Orders (distinct)", hasInvoice ? "Order value (listing)" : "Gross Sales", "Net Sales", `Net Sales ${P}`, "Growth %", ...(hasInvoice ? ["Invoiced Sales", "Units without invoice"] : [])];
  const ordersOf = (sku: string, label: string) => data.orderIdsBySkuPeriod.get(`${sku}|${label}`)?.size || 0;
  const skuRows = rows
    .map((r) => {
      const c = r.periods[C], p = r.periods[P];
      const g = change(p?.totalSales || 0, c?.totalSales || 0);
      return [r.sku, r.name, data.catBySku.get(r.sku) || "Other", p?.orders || 0, c?.orders || 0, c?.allReturns || 0, c?.returns || 0, c?.totalOrders || 0, inr(c?.price || p?.price || 0), ordersOf(r.sku, C), inr(grossOf(c)), inr(c?.totalSales || 0), inr(p?.totalSales || 0), g ?? "",
        ...(hasInvoice ? [inr(c?.invoicedSales || 0), c?.uninvoicedUnits || 0] : [])];
    })
    .sort((a, b) => (b[11] as number) - (a[11] as number));
  const total = ["TOTAL", "", "", prev.units, cur.units, cur.allReturns, cur.customerReturns, cur.netUnits, "", cur.orders, inr(cur.grossSales), inr(cur.netSales), inr(prev.netSales), change(prev.netSales, cur.netSales) ?? "",
    ...(hasInvoice ? [inr(cur.invoice?.sales || 0), cur.invoice?.missingUnits || 0] : [])];
  const wsK = XLSX.utils.aoa_to_sheet([cols, ...skuRows, total]);
  cols.forEach((_, c) => { const cell = wsK[XLSX.utils.encode_cell({ r: 0, c })]; if (cell) cell.s = head; });
  for (let r = 1; r <= skuRows.length + 1; r++) {
    [8, 10, 11, 12, ...(hasInvoice ? [14] : [])].forEach((c) => { const cell = wsK[XLSX.utils.encode_cell({ r, c })]; if (cell && cell.t === "n") cell.z = "#,##0.00"; });
    const g = wsK[XLSX.utils.encode_cell({ r, c: 13 })]; if (g && g.t === "n") g.z = "0.0%";
  }
  cols.forEach((_, c) => { const cell = wsK[XLSX.utils.encode_cell({ r: skuRows.length + 1, c })]; if (cell) cell.s = { ...(cell.s || {}), ...bold }; });
  wsK["!cols"] = [{ wch: 22 }, { wch: 44 }, { wch: 18 }, ...Array(cols.length - 3).fill({ wch: 13 })];
  wsK["!autofilter"] = { ref: XLSX.utils.encode_range({ r: 0, c: 0 }, { r: Math.max(0, skuRows.length), c: cols.length - 1 }) };
  XLSX.utils.book_append_sheet(wb, wsK, "SKU-wise");

  // ── Department ──
  const dept = new Map<string, { pu: number; cu: number; ps: number; cs: number }>();
  rows.forEach((r) => {
    const d = data.catBySku.get(r.sku) || "Other";
    const a = dept.get(d) || { pu: 0, cu: 0, ps: 0, cs: 0 };
    a.pu += r.periods[P]?.orders || 0; a.cu += r.periods[C]?.orders || 0;
    a.ps += r.periods[P]?.totalSales || 0; a.cs += r.periods[C]?.totalSales || 0;
    dept.set(d, a);
  });
  const dRows = [...dept.entries()].sort((a, b) => b[1].cs - a[1].cs).map(([d, a]) => [d, a.pu, a.cu, inr(a.ps), inr(a.cs), change(a.ps, a.cs) ?? ""]);
  const wsD = XLSX.utils.aoa_to_sheet([["Department", `Units ${P}`, `Units ${C}`, `Net Sales ${P}`, `Net Sales ${C}`, "Growth %"], ...dRows]);
  for (let c = 0; c < 6; c++) { const cell = wsD[XLSX.utils.encode_cell({ r: 0, c })]; if (cell) cell.s = head; }
  wsD["!cols"] = [{ wch: 26 }, { wch: 14 }, { wch: 14 }, { wch: 16 }, { wch: 16 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, wsD, "Department");

  // ── Notes ──
  const notes = [
    [`${reportTitle(channel, w.period)} — how the figures are worked out`],
    ...METHOD_NOTES[channel].map((n) => [n]),
    ["Orders = distinct order numbers (one order holding several units or products is one order). AOV = Gross Sales ÷ Orders, both over the same rows; it reads n/a when part of the period's sales has no order numbers (Website days from Shopify)."],
    ["Discontinued products are left out; every other product with orders or returns in either period is listed."],
    [`Weekly = the 7 days ending the chosen date vs the 7 days before. Monthly = a calendar month vs the month before. Dates are IST calendar days.`],
  ];
  const wsN = XLSX.utils.aoa_to_sheet(notes);
  wsN["!cols"] = [{ wch: 150 }];
  if (wsN["A1"]) wsN["A1"].s = { font: { bold: true, sz: 12 } };
  XLSX.utils.book_append_sheet(wb, wsN, "Notes");

  return { wb, filename: reportFilename(channel, w), current: cur, previous: prev, skuCount: rows.length };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const money = (n: number) => "₹" + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(n));
const pct = (v: number | null) => (v === null ? "—" : `${v >= 0 ? "▲" : "▼"} ${Math.abs(v * 100).toFixed(1)}%`);

/** The mail body: the same KPIs as the Summary sheet, plus any coverage warnings. */
export function channelReportMailHtml(opts: { channel: SalesChannel; windows: ReportWindows; built: BuiltChannelReport; warnings: string[]; accountName: string; test: boolean }): string {
  const { channel, windows: w, built: b, warnings, accountName, test } = opts;
  const row = (name: string, p: number, c: number, isMoney = false) =>
    `<tr><td style="padding:6px 10px;border:1px solid #e5e7eb;font-weight:600">${name}</td>`
    + `<td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right">${isMoney ? money(p) : p.toLocaleString("en-IN")}</td>`
    + `<td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right;font-weight:700">${isMoney ? money(c) : c.toLocaleString("en-IN")}</td>`
    + `<td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right">${pct(change(p, c))}</td></tr>`;
  const P = b.previous, C = b.current;
  return `<div style="font-family:Arial,sans-serif;font-size:13px;color:#111827">`
    + (test ? `<p style="background:#fef3c7;border:1px solid #f59e0b;padding:8px 10px;border-radius:6px;font-weight:700">TEST MAIL — for checking the report only. Not the scheduled report.</p>` : "")
    + `<p>Hi team,</p><p>${esc(accountName)} <b>${esc(CHANNEL_LABEL[channel])}</b> ${w.period} sales: <b>${esc(w.current.label)}</b> (${dot(w.current.start)} to ${dot(w.current.end)}) vs ${esc(w.previous.label)}.${w.partialCurrent ? " <b>This period is not complete yet.</b>" : ""} The attached workbook has the SKU-wise and department detail.</p>`
    + `<table style="border-collapse:collapse;margin:10px 0"><tr style="background:#eef2ff"><th style="padding:6px 10px;border:1px solid #e5e7eb;text-align:left">Metric</th><th style="padding:6px 10px;border:1px solid #e5e7eb">${esc(w.previous.label)}</th><th style="padding:6px 10px;border:1px solid #e5e7eb">${esc(w.current.label)}</th><th style="padding:6px 10px;border:1px solid #e5e7eb">Change</th></tr>`
    + row("Units ordered", P.units, C.units) + row("Orders", P.orders, C.orders) + row("All returns", P.allReturns, C.allReturns)
    + row("Net units", P.netUnits, C.netUnits)
    + (C.invoice || P.invoice
      ? row("Invoiced sales (revenue)", P.invoice?.sales || 0, C.invoice?.sales || 0, true) + row("Units without invoice data", P.invoice?.missingUnits || 0, C.invoice?.missingUnits || 0) + row("Order value at listing price", P.grossSales, C.grossSales, true)
      : row("Gross sales", P.grossSales, C.grossSales, true))
    + row("Net sales", P.netSales, C.netSales, true)
    + (P.aov === null || C.aov === null
      ? `<tr><td style="padding:6px 10px;border:1px solid #e5e7eb;font-weight:600">Avg order value</td><td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right">${P.aov === null ? "n/a" : money(P.aov)}</td><td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right;font-weight:700">${C.aov === null ? "n/a" : money(C.aov)}</td><td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right">—</td></tr>`
      : row("Avg order value", P.aov, C.aov, true)) + `</table>`
    + (warnings.length ? `<p style="font-weight:700;margin-top:14px">Data coverage</p><ul style="color:#92400e">${warnings.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "")
    + `<p style="color:#6b7280;font-size:12px">How each figure is worked out is on the workbook's Notes sheet.</p></div>`;
}
