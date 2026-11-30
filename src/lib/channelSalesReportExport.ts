import * as XLSX from "xlsx-js-style";
import { skuMoves, buildInsights, bar, RETURN_RATE, type Insight, type SkuMove, type SkuRowIn } from "@/lib/salesInsightRules";
import {
  CHANNEL_LABEL, change, dot, grossOf, reportFilename, reportTitle, summarizePeriod, returnsCutoff,
  type PeriodSummary, type ReportWindows, type SalesChannel, type SkuRowLike,
} from "@/lib/channelSalesReportRules";

// The Weekly / Monthly Sales Report — ONE format for Amazon, Flipkart, Meesho and Website, weekly and
// monthly (the existing six sheets, made concise — user, 30 Nov 2026):
//   Executive Dashboard   key numbers (colour-coded change), net sales bars, top 5 products, top issues
//   CEO Decision Center   what to fix / grow / watch, ranked by ₹ impact, with a recommended action
//   Growth Summary        top gainers and biggest drops
//   Category Breakdown    one row per category with status, share and a share bar
//   <Marketplace> Sales   every SKU (the detail)
//   Notes                 short definitions, how this marketplace is calculated, every data-coverage note
// Every insight is derived from the same per-SKU figures as the Sales sheet (salesInsightRules.ts).
// The same workbook is the Download and the mail attachment, so the two can never differ.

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
    "Source: fk_orders (Flipkart Orders export, loaded weekly) and fk_returns ONLY — each order line once at its latest status, each return once. The daily Flipkart upload is not used: days fk_orders hasn't reached are listed as DATA NOT AVAILABLE, never as zero sales.",
    "Units = units ordered on every genuine order line (incl. the separate lines Flipkart splits a multi-unit order into), cancelled lines excluded. Returns by Return Requested Date; Customer Returns exclude courier returns.",
    "Net Units = Units − All Returns, floored at 0 per product (the Flipkart Weekly and Historical reports' Final rule).",
    "Gross Sales = current listing price (barm_flipkart_listings) × Units; Net Sales = listing price × Net Units. Computed — the order report carries no prices. No ERP invoice data is used.",
  ],
  meesho: [
    "Source: meesho_barm_ord and the daily 'MS BARM ord' upload, one row per sub-order (latest load; a sub-order cancelled in any copy stays cancelled). Returns: the three meesho_barm_return_* tables, each sub-order once.",
    "Units = quantity, cancelled excluded. Gross Sales = Quantity × Supplier Listed Price (incl. GST + commission). Net Units = Units − All Returns (floored at 0 per product); Net Sales = Price × Net Units.",
  ],
  website: [
    "Source: Shopify only — live orders from Shopify's webhooks, read through the same function and rules as the Shopify tab (barm_shopify_orders_summary): order day in India time, test and cancelled orders left out. WooCommerce (the old site) is not included.",
    "Units = quantity − refunded quantity per product (products keyed by name · variant, as on the Shopify tab). Sales = order total incl. tax and shipping, shared across an order's products by line value, so it equals the Shopify tab's Sales.",
    "Returns are not in the Shopify feed, so Net = Gross.",
  ],
};


export interface BuiltChannelReport {
  wb: XLSX.WorkBook;
  filename: string;
  current: PeriodSummary;
  previous: PeriodSummary;
  skuCount: number;
  insights: { issues: Insight[]; opportunities: Insight[]; risks: Insight[]; dropsSuppressed: boolean };
  /** Returns data cutoff when it is before the period end: net sales and return metrics are PROVISIONAL. */
  provisionalReturnsThrough: string | null;
}

// ── Look ──────────────────────────────────────────────────────────────────────────────────────────
const BORDER = { style: "thin", color: { rgb: "D1D5DB" } };
const BOX = { top: BORDER, bottom: BORDER, left: BORDER, right: BORDER };
const ST = {
  title: { font: { bold: true, sz: 16, color: { rgb: "111827" } } },
  sub: { font: { sz: 10, color: { rgb: "6B7280" } } },
  section: { font: { bold: true, color: { rgb: "FFFFFF" } }, fill: { fgColor: { rgb: "1F4FA3" } } },
  head: { font: { bold: true, color: { rgb: "1F2937" } }, fill: { fgColor: { rgb: "E5E7EB" } }, border: BOX, alignment: { vertical: "center", wrapText: true } },
  cell: { border: BOX, alignment: { vertical: "top", wrapText: true } },
  bold: { font: { bold: true }, border: BOX },
  big: { font: { bold: true, sz: 13 }, border: BOX },
  good: { font: { bold: true, color: { rgb: "006100" } }, fill: { fgColor: { rgb: "C6EFCE" } }, border: BOX },
  bad: { font: { bold: true, color: { rgb: "9C0006" } }, fill: { fgColor: { rgb: "FFC7CE" } }, border: BOX },
  warn: { font: { bold: true, color: { rgb: "9C5700" } }, fill: { fgColor: { rgb: "FFEB9C" } }, border: BOX },
  muted: { font: { color: { rgb: "6B7280" } }, fill: { fgColor: { rgb: "F3F4F6" } }, border: BOX },
  bar: { font: { color: { rgb: "1F4FA3" } }, border: BOX },
  barGrey: { font: { color: { rgb: "9CA3AF" } }, border: BOX },
  alert: { font: { color: { rgb: "9C5700" } }, fill: { fgColor: { rgb: "FFF7E0" } }, alignment: { wrapText: true, vertical: "top" } },
} as const;
type Style = (typeof ST)[keyof typeof ST];
type Cell = string | number | null | { v: string | number | null; s?: Style; z?: string };
const MONEY = "₹#,##0", PCT = "0.0%", INT = "#,##0";
const m = (v: number): Cell => ({ v: Math.round(v), s: ST.cell, z: MONEY });
const n = (v: number): Cell => ({ v, s: ST.cell, z: INT });
/** A coloured % change: green up, red down (inverse for returns), grey when there is nothing to compare. */
function chg(v: number | null, inverse = false, threshold = 0.005): Cell {
  if (v === null) return { v: "new", s: ST.muted };
  const good = inverse ? v < -threshold : v > threshold, bad = inverse ? v > threshold : v < -threshold;
  return { v, z: '▲ 0.0%;▼ 0.0%;0.0%', s: good ? ST.good : bad ? ST.bad : ST.muted };
}
const PRIORITY_STYLE: Record<Insight["priority"], Style> = { High: ST.bad, Medium: ST.warn, Low: ST.muted };

function sheetFrom(rows: Cell[][], widths: number[]): XLSX.WorkSheet {
  const ws = XLSX.utils.aoa_to_sheet(rows.map((r) => r.map((c) => (c !== null && typeof c === "object" ? c.v : c))));
  rows.forEach((r, ri) => r.forEach((c, ci) => {
    if (c === null || typeof c !== "object") return;
    const cell = ws[XLSX.utils.encode_cell({ r: ri, c: ci })];
    if (!cell) return;
    if (c.s) cell.s = c.s;
    if (c.z) cell.z = c.z;
  }));
  ws["!cols"] = widths.map((wch) => ({ wch }));
  return ws;
}
/** A full-width section banner row (merged over `span` columns). */
function section(rows: Cell[][], merges: XLSX.Range[], text: string, span: number) {
  rows.push([{ v: text, s: ST.section }, ...Array(span - 1).fill({ v: "", s: ST.section })]);
  merges.push({ s: { r: rows.length - 1, c: 0 }, e: { r: rows.length - 1, c: span - 1 } });
}
function line(rows: Cell[][], merges: XLSX.Range[], text: string, style: Style, span: number) {
  rows.push([{ v: text, s: style }, ...Array(span - 1).fill(null)]);
  merges.push({ s: { r: rows.length - 1, c: 0 }, e: { r: rows.length - 1, c: span - 1 } });
}

export function buildChannelSalesWorkbook(opts: { channel: SalesChannel; windows: ReportWindows; data: ChannelReportData; accountName: string }): BuiltChannelReport {
  const { channel, windows: w, data, accountName } = opts;
  const C = w.current.label, P = w.previous.label;
  const rows = data.visibleRows.filter((r) => r.periods[C] || r.periods[P]);
  const cur = summarizePeriod(rows, data.orderIdsBySkuPeriod, C);
  const prev = summarizePeriod(rows, data.orderIdsBySkuPeriod, P);
  const word = w.period === "weekly" ? "week" : "month";
  const This = `This ${word}`, Last = `Last ${word}`;
  const returnsTracked = channel !== "website";
  const catOf = (sku: string) => data.catBySku.get(sku) || "Other";
  const moves = skuMoves(rows as SkuRowIn[], P, C, catOf);
  // Incomplete current period (data stops before its last day, or it runs past yesterday): no drop alerts.
  const currentComplete = !w.partialCurrent && !!data.dataThrough && data.dataThrough >= w.current.end;
  const insights = buildInsights(moves, { returnsTracked, period: word, currentComplete });
  const incompleteNote = currentComplete ? null : `${This} is incomplete — data only reaches ${data.dataThrough ? dot(data.dataThrough) : "—"}, so it is NOT compared fairly with ${Last.toLowerCase()} and no sales-drop alerts are raised. Re-run once the data is complete.`;
  const alerts = data.returnCoverageWarnings.filter((x) => x.startsWith("⚠"));
  // Returns that stop before the period ends: net sales and return metrics are PROVISIONAL (Amazon may be
  // sent with up to one day of delay — user, 30 Nov 2026; any longer delay holds the report).
  const cut = returnsCutoff(data.returnCoverageWarnings);
  const provisionalReturnsThrough = cut && cut.through < w.current.end ? cut.through : null;
  const prov = provisionalReturnsThrough ? " — PROVISIONAL" : "";
  const provNote = provisionalReturnsThrough
    ? `PROVISIONAL — returns data cutoff ${dot(provisionalReturnsThrough)} (${cut!.source}). Returns after it are not in yet, so Net sales, Returns and Return rate may still change; orders, units and gross sales are complete.`
    : null;
  const title = `${accountName} ${reportTitle(channel, w.period)}`;
  const periodLine = `${This}: ${dot(w.current.start)} – ${dot(w.current.end)}   vs   ${Last}: ${dot(w.previous.start)} – ${dot(w.previous.end)}${w.partialCurrent ? "   (this period is not complete yet)" : ""}`;
  const throughLine = `Data through ${data.dataThrough ? dot(data.dataThrough) : "—"}`;
  const wb = XLSX.utils.book_new();

  // ── 1. Executive Dashboard — the numbers and the issues at a glance ──
  {
    const r: Cell[][] = [], mg: XLSX.Range[] = [], W = 6;
    line(r, mg, title, ST.title, W);
    line(r, mg, periodLine, ST.sub, W);
    line(r, mg, throughLine, ST.sub, W);
    r.push([]);
    if (incompleteNote || provNote || alerts.length) {
      section(r, mg, "⚠ DATA ALERTS — read before using the numbers", W);
      if (incompleteNote) line(r, mg, incompleteNote, ST.warn, W);
      if (provNote) line(r, mg, provNote, ST.warn, W);
      alerts.slice(0, 3).forEach((a) => line(r, mg, a.replace(/^⚠\s*/, ""), ST.alert, W));
      if (alerts.length > 3) line(r, mg, `${alerts.length - 3} more on the Notes sheet.`, ST.sub, W);
      r.push([]);
    }
    section(r, mg, "KEY NUMBERS", W);
    r.push([{ v: "Metric", s: ST.head }, { v: Last, s: ST.head }, { v: This, s: ST.head }, { v: "Change", s: ST.head }, { v: "", s: ST.head }, { v: "", s: ST.head }]);
    const kpi = (label: string, a: number, b: number, money: boolean, inverse = false) =>
      r.push([{ v: label, s: ST.bold }, money ? m(a) : n(a), { v: Math.round(b), s: ST.big, z: money ? MONEY : INT }, chg(change(a, b), inverse), null, null]);
    kpi(`Net sales (after returns)${prov}`, prev.netSales, cur.netSales, true);
    kpi("Gross sales (before returns)", prev.grossSales, cur.grossSales, true);
    kpi("Units ordered", prev.units, cur.units, false);
    kpi("Orders", prev.orders, cur.orders, false);
    if (returnsTracked) {
      kpi(`Returns (units)${prov}`, prev.allReturns, cur.allReturns, false, true);
      const rr = (t: PeriodSummary) => (t.units > 0 ? t.allReturns / t.units : 0);
      r.push([{ v: `Return rate${prov}`, s: ST.bold }, { v: rr(prev), s: ST.cell, z: PCT }, { v: rr(cur), s: ST.big, z: PCT }, chg(rr(prev) ? (rr(cur) - rr(prev)) / rr(prev) : null, true), null, null]);
    } else {
      r.push([{ v: "Returns", s: ST.bold }, { v: "Not tracked", s: ST.muted }, { v: "Not tracked", s: ST.muted }, { v: "", s: ST.muted }, null, null]);
    }
    if (prev.aov !== null && cur.aov !== null) kpi("Avg order value", prev.aov, cur.aov, true);
    r.push([]);
    section(r, mg, `NET SALES — ${Last.toUpperCase()} vs ${This.toUpperCase()}${prov}`, W);
    const maxNet = Math.max(prev.netSales, cur.netSales);
    r.push([{ v: Last, s: ST.bold }, m(prev.netSales), { v: bar(prev.netSales, maxNet, 30), s: ST.barGrey }, null, null, null]);
    mg.push({ s: { r: r.length - 1, c: 2 }, e: { r: r.length - 1, c: 5 } });
    r.push([{ v: This, s: ST.bold }, m(cur.netSales), { v: bar(cur.netSales, maxNet, 30), s: ST.bar }, null, null, null]);
    mg.push({ s: { r: r.length - 1, c: 2 }, e: { r: r.length - 1, c: 5 } });
    r.push([]);
    section(r, mg, `TOP 5 PRODUCTS — ${This.toUpperCase()}`, W);
    r.push(["Product", "Net sales", "vs last", "Share", "", ""].map((v) => ({ v, s: ST.head })));
    const top = [...moves].filter((x) => x.netC > 0).sort((a, b) => b.netC - a.netC).slice(0, 5);
    top.forEach((x) => {
      r.push([{ v: x.name, s: ST.cell }, m(x.netC), chg(x.pct), { v: cur.netSales ? x.netC / cur.netSales : 0, s: ST.cell, z: PCT }, { v: bar(x.netC, top[0].netC, 18), s: ST.bar }, null]);
      mg.push({ s: { r: r.length - 1, c: 4 }, e: { r: r.length - 1, c: 5 } });
    });
    if (!top.length) line(r, mg, `No sales ${This.toLowerCase()}.`, ST.sub, W);
    r.push([]);
    section(r, mg, "TOP ISSUES — actions are on the CEO Decision Center sheet", W);
    const iss = insights.issues.slice(0, 5);
    if (iss.length) {
      r.push(["Priority", "Product", "What happened", "", "", "₹ impact"].map((v) => ({ v, s: ST.head })));
      mg.push({ s: { r: r.length - 1, c: 2 }, e: { r: r.length - 1, c: 4 } });
      iss.forEach((i) => {
        r.push([{ v: i.priority, s: PRIORITY_STYLE[i.priority] }, { v: i.product, s: ST.cell }, { v: i.issue, s: ST.cell }, null, null, m(i.impact)]);
        mg.push({ s: { r: r.length - 1, c: 2 }, e: { r: r.length - 1, c: 4 } });
      });
    } else if (insights.dropsSuppressed) line(r, mg, "Not assessed — the period is incomplete (see Data alerts).", ST.warn, W);
    else line(r, mg, `✔ No product lost a material amount of sales ${This.toLowerCase()}.`, ST.good, W);
    const ws = sheetFrom(r, [34, 16, 16, 12, 22, 14]);
    ws["!merges"] = mg;
    XLSX.utils.book_append_sheet(wb, ws, "Executive Dashboard");
  }

  // ── 2. CEO Decision Center — what to do, ranked by ₹ impact ──
  {
    const r: Cell[][] = [], mg: XLSX.Range[] = [], W = 6;
    const g = change(prev.netSales, cur.netSales);
    const high = insights.issues.filter((i) => i.priority === "High").length;
    line(r, mg, `${title} — decisions`, ST.title, W);
    line(r, mg, periodLine, ST.sub, W);
    r.push([]);
    line(r, mg, `Net sales ₹${new Intl.NumberFormat("en-IN").format(Math.round(cur.netSales))} (${g === null ? "no comparison" : `${g >= 0 ? "▲" : "▼"} ${Math.abs(g * 100).toFixed(1)}% vs ${Last.toLowerCase()}`}). ${insights.issues.length} issue(s) to fix${high ? ` — ${high} high priority` : ""}; ${insights.opportunities.length} product(s) to grow.`, g !== null && g < 0 ? ST.bad : ST.good, W);
    r.push([]);
    const table = (label: string, list: Insight[], empty: string, max: number) => {
      section(r, mg, label, W);
      if (!list.length) { line(r, mg, empty, ST.sub, W); r.push([]); return; }
      r.push(["Priority", "Product", "Category", "What happened", "₹ impact", "Recommended action"].map((v) => ({ v, s: ST.head })));
      list.slice(0, max).forEach((i) => r.push([{ v: i.priority, s: PRIORITY_STYLE[i.priority] }, { v: i.product, s: ST.cell }, { v: i.category || "", s: ST.cell }, { v: i.issue, s: ST.cell }, m(i.impact), { v: i.action, s: ST.bold }]));
      if (list.length > max) line(r, mg, `${list.length - max} smaller item(s) not shown — see Growth Summary.`, ST.sub, W);
      r.push([]);
    };
    if (incompleteNote) { line(r, mg, `⚠ ${incompleteNote}`, ST.warn, W); r.push([]); }
    if (provNote) { line(r, mg, `⚠ ${provNote}`, ST.warn, W); r.push([]); }
    table("FIX — sales lost or at risk", insights.issues, insights.dropsSuppressed ? "Sales drops not assessed — the period is incomplete." : `✔ Nothing to fix: no product lost a material amount of sales ${This.toLowerCase()}.`, 8);
    table("GROW — products gaining fast", insights.opportunities, "No product grew by a material amount.", 5);
    if (insights.risks.length) table("WATCH — risks", insights.risks, "", 3);
    line(r, mg, `"Material" = at least ₹1,000 or 1% of ${Last.toLowerCase()}'s net sales. High priority = 5% of ${Last.toLowerCase()}'s net sales or more.`, ST.sub, W);
    const ws = sheetFrom(r, [10, 34, 16, 46, 13, 52]);
    ws["!merges"] = mg;
    XLSX.utils.book_append_sheet(wb, ws, "CEO Decision Center");
  }

  // ── 3. Growth Summary — what moved, by category and product ──
  {
    const r: Cell[][] = [], mg: XLSX.Range[] = [], W = 6;
    line(r, mg, `${title} — growth summary`, ST.title, W);
    line(r, mg, periodLine, ST.sub, W);
    r.push([]);
    const movers = (label: string, list: SkuMove[]) => {
      section(r, mg, label, W);
      if (!list.length) { line(r, mg, "None.", ST.sub, W); r.push([]); return; }
      r.push(["Product", "Category", `Net sales ${Last.toLowerCase()}`, `Net sales ${This.toLowerCase()}`, "Change ₹", "Change %"].map((v) => ({ v, s: ST.head })));
      list.forEach((x) => r.push([{ v: x.name, s: ST.cell }, { v: x.category, s: ST.cell }, m(x.netP), m(x.netC), { v: Math.round(x.delta), s: x.delta >= 0 ? ST.good : ST.bad, z: MONEY }, chg(x.pct)]));
      r.push([]);
    };
    movers("TOP GAINERS", [...moves].filter((x) => x.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 10));
    movers("BIGGEST DROPS", [...moves].filter((x) => x.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, 10));
    const ws = sheetFrom(r, [38, 18, 16, 16, 14, 12]);
    ws["!merges"] = mg;
    XLSX.utils.book_append_sheet(wb, ws, "Growth Summary");
  }

  // ── 4. Category Breakdown — one row per category, colour status and share bar ──
  {
    const cats = new Map<string, { up: number; uc: number; np: number; nc: number; ret: number }>();
    moves.forEach((x) => {
      const a = cats.get(x.category) || { up: 0, uc: 0, np: 0, nc: 0, ret: 0 };
      a.up += x.unitsP; a.uc += x.unitsC; a.np += x.netP; a.nc += x.netC; a.ret += x.returnsC;
      cats.set(x.category, a);
    });
    const list = [...cats.entries()].sort((a, b) => b[1].nc - a[1].nc);
    const maxNc = Math.max(0, ...list.map(([, a]) => a.nc));
    const r: Cell[][] = [], mg: XLSX.Range[] = [], W = returnsTracked ? 9 : 8;
    line(r, mg, `${title} — category breakdown`, ST.title, W);
    line(r, mg, periodLine, ST.sub, W);
    r.push([]);
    r.push(["Category", `Units ${Last.toLowerCase()}`, `Units ${This.toLowerCase()}`, `Net sales ${Last.toLowerCase()}`, `Net sales ${This.toLowerCase()}`, "Change %", "Share", ...(returnsTracked ? ["Return rate"] : []), "Status"].map((v) => ({ v, s: ST.head })));
    list.forEach(([cat, a]) => {
      const g = change(a.np, a.nc);
      const status: Cell = g === null ? { v: "New", s: ST.good } : g >= 0.05 ? { v: "Growing", s: ST.good } : g <= -0.05 ? { v: "Declining", s: ST.bad } : { v: "Stable", s: ST.muted };
      r.push([{ v: cat, s: ST.bold }, n(a.up), n(a.uc), m(a.np), m(a.nc), chg(g), { v: cur.netSales ? a.nc / cur.netSales : 0, s: ST.cell, z: PCT },
        ...(returnsTracked ? [{ v: a.uc ? a.ret / a.uc : 0, s: a.uc && a.ret / a.uc >= RETURN_RATE ? ST.bad : ST.cell, z: PCT } as Cell] : []), status]);
    });
    r.push([]);
    section(r, mg, `SHARE OF NET SALES — ${This.toUpperCase()}`, W);
    list.filter(([, a]) => a.nc > 0).forEach(([cat, a]) => {
      r.push([{ v: cat, s: ST.bold }, m(a.nc), { v: bar(a.nc, maxNc, 40), s: ST.bar }, ...Array(W - 3).fill(null)]);
      mg.push({ s: { r: r.length - 1, c: 2 }, e: { r: r.length - 1, c: W - 1 } });
    });
    const ws = sheetFrom(r, [28, 12, 12, 16, 16, 11, 9, ...(returnsTracked ? [11] : []), 11]);
    ws["!merges"] = mg;
    XLSX.utils.book_append_sheet(wb, ws, "Category Breakdown");
  }

  // ── 5. <Marketplace> Sales — the full SKU-level detail ──
  {
    const ordersOf = (sku: string, label: string) => data.orderIdsBySkuPeriod.get(`${sku}|${label}`)?.size || 0;
    const cols = ["SKU", "Product", "Category", `Units ${Last.toLowerCase()}`, `Units ${This.toLowerCase()}`, ...(returnsTracked ? ["Returns", "Customer returns", "Net units"] : []), "Price", "Orders", "Gross sales", "Net sales", `Net sales ${Last.toLowerCase()}`, "Change %"];
    const body: Cell[][] = rows
      .map((row) => ({ row, c: row.periods[C], p: row.periods[P] }))
      .sort((a, b) => (b.c?.totalSales || 0) - (a.c?.totalSales || 0))
      .map(({ row, c, p }) => [row.sku, row.name, catOf(row.sku), n(p?.orders || 0), n(c?.orders || 0),
        ...(returnsTracked ? [n(c?.allReturns || 0), n(c?.returns || 0), n(c?.totalOrders || 0)] : []),
        { v: Math.round((c?.price || p?.price || 0) * 100) / 100, s: ST.cell, z: "₹#,##0.00" }, n(ordersOf(row.sku, C)), m(grossOf(c)), m(c?.totalSales || 0), m(p?.totalSales || 0), chg(change(p?.totalSales || 0, c?.totalSales || 0))]);
    const total: Cell[] = [{ v: "TOTAL", s: ST.bold }, { v: "", s: ST.bold }, { v: "", s: ST.bold }, { v: prev.units, s: ST.bold, z: INT }, { v: cur.units, s: ST.bold, z: INT },
      ...(returnsTracked ? [{ v: cur.allReturns, s: ST.bold, z: INT }, { v: cur.customerReturns, s: ST.bold, z: INT }, { v: cur.netUnits, s: ST.bold, z: INT }] as Cell[] : []),
      { v: "", s: ST.bold }, { v: cur.orders, s: ST.bold, z: INT }, { v: Math.round(cur.grossSales), s: ST.bold, z: MONEY }, { v: Math.round(cur.netSales), s: ST.bold, z: MONEY }, { v: Math.round(prev.netSales), s: ST.bold, z: MONEY }, chg(change(prev.netSales, cur.netSales))];
    const ws = sheetFrom([cols.map((v) => ({ v, s: ST.head })), ...body, total], [18, 42, 18, 11, 11, ...(returnsTracked ? [9, 10, 10] : []), 11, 9, 13, 13, 14, 10]);
    ws["!freeze"] = { xSplit: 2, ySplit: 1 };
    ws["!views"] = [{ state: "frozen", xSplit: 2, ySplit: 1 }];
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: body.length, c: cols.length - 1 } }) };
    XLSX.utils.book_append_sheet(wb, ws, `${CHANNEL_LABEL[channel]} Sales`);
  }

  // ── 6. Notes — short definitions and every data-coverage note ──
  {
    const r: Cell[][] = [], mg: XLSX.Range[] = [];
    line(r, mg, `${reportTitle(channel, w.period)} — how to read it`, ST.title, 1);
    r.push([{ v: `Sheets: Executive Dashboard (numbers + top issues) → CEO Decision Center (actions) → Growth Summary (gainers/drops) → Category Breakdown → ${CHANNEL_LABEL[channel]} Sales (every SKU).`, s: ST.cell }]);
    r.push([{ v: `${This} = ${dot(w.current.start)} to ${dot(w.current.end)}; ${Last.toLowerCase()} = ${dot(w.previous.start)} to ${dot(w.previous.end)} (IST calendar days). Colours: green = better, red = worse, amber = needs attention.`, s: ST.cell }]);
    r.push([{ v: "Orders = distinct order numbers. AOV = Gross sales ÷ Orders. Net sales = after returns; Gross sales = before returns.", s: ST.cell }]);
    r.push([]);
    section(r, mg, "HOW THIS MARKETPLACE IS CALCULATED", 1);
    METHOD_NOTES[channel].forEach((x) => r.push([{ v: x, s: ST.cell }]));
    r.push([]);
    section(r, mg, "DATA COVERAGE", 1);
    (data.returnCoverageWarnings.length ? data.returnCoverageWarnings : ["No data gaps found."]).forEach((x) => r.push([{ v: x, s: x.startsWith("⚠") ? ST.alert : ST.cell }]));
    r.push([{ v: `Data through ${data.dataThrough ? dot(data.dataThrough) : "—"} · pulled ${data.dataPulledAt}`, s: ST.sub }]);
    const ws = sheetFrom(r, [150]);
    ws["!merges"] = mg;
    XLSX.utils.book_append_sheet(wb, ws, "Notes");
  }

  return { wb, filename: reportFilename(channel, w), current: cur, previous: prev, skuCount: rows.length, insights, provisionalReturnsThrough };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const money = (n: number) => "₹" + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(n));
const pct = (v: number | null) => (v === null ? "—" : `${v >= 0 ? "▲" : "▼"} ${Math.abs(v * 100).toFixed(1)}%`);

/** The mail body: the same KPIs as the Summary sheet, plus any coverage warnings. */
export function channelReportMailHtml(opts: { channel: SalesChannel; windows: ReportWindows; built: BuiltChannelReport; warnings: string[]; accountName: string; test: boolean }): string {
  const { channel, windows: w, built: b, warnings, accountName, test } = opts;
  const row = (name: string, p: number, c: number, isMoney = false, inverse = false) =>
    `<tr><td style="padding:6px 10px;border:1px solid #e5e7eb;font-weight:600">${name}</td>`
    + `<td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right">${isMoney ? money(p) : p.toLocaleString("en-IN")}</td>`
    + `<td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right;font-weight:700">${isMoney ? money(c) : c.toLocaleString("en-IN")}</td>`
    + `<td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right;font-weight:700;color:${(() => { const v = change(p, c); if (v === null || Math.abs(v) < 0.005) return "#6b7280"; return (v > 0) !== inverse ? "#006100" : "#9C0006"; })()}">${pct(change(p, c))}</td></tr>`;
  const P = b.previous, C = b.current;
  return `<div style="font-family:Arial,sans-serif;font-size:13px;color:#111827">`
    + (test ? `<p style="background:#fef3c7;border:1px solid #f59e0b;padding:8px 10px;border-radius:6px;font-weight:700">TEST MAIL — for checking the report only. Not the scheduled report.</p>` : "")
    + `<p>Hi team,</p><p>${esc(accountName)} <b>${esc(CHANNEL_LABEL[channel])}</b> ${w.period} sales: <b>${esc(w.current.label)}</b> (${dot(w.current.start)} to ${dot(w.current.end)}) vs ${esc(w.previous.label)}.${w.partialCurrent ? " <b>This period is not complete yet.</b>" : ""} </p>`
    + (b.provisionalReturnsThrough ? `<p style="background:#fef3c7;border:1px solid #f59e0b;padding:8px 10px;border-radius:6px;color:#92400e"><b>PROVISIONAL:</b> returns data cutoff <b>${dot(b.provisionalReturnsThrough)}</b>. Returns after it are not in yet, so Net sales and returns may still change; orders, units and gross sales are complete.</p>` : "")
    + `<table style="border-collapse:collapse;margin:10px 0"><tr style="background:#eef2ff"><th style="padding:6px 10px;border:1px solid #e5e7eb;text-align:left">Metric</th><th style="padding:6px 10px;border:1px solid #e5e7eb">${esc(w.previous.label)}</th><th style="padding:6px 10px;border:1px solid #e5e7eb">${esc(w.current.label)}</th><th style="padding:6px 10px;border:1px solid #e5e7eb">Change</th></tr>`
    + row("Units ordered", P.units, C.units) + row("Orders", P.orders, C.orders) + row(`All returns${b.provisionalReturnsThrough ? " (provisional)" : ""}`, P.allReturns, C.allReturns, false, true)
    + row("Net units", P.netUnits, C.netUnits)
    + row("Gross sales", P.grossSales, C.grossSales, true)
    + row(`Net sales${b.provisionalReturnsThrough ? " (provisional)" : ""}`, P.netSales, C.netSales, true)
    + (P.aov === null || C.aov === null
      ? `<tr><td style="padding:6px 10px;border:1px solid #e5e7eb;font-weight:600">Avg order value</td><td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right">${P.aov === null ? "n/a" : money(P.aov)}</td><td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right;font-weight:700">${C.aov === null ? "n/a" : money(C.aov)}</td><td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right">—</td></tr>`
      : row("Avg order value", P.aov, C.aov, true)) + `</table>`
    + (() => {
      const acts = [...b.insights.issues.slice(0, 3), ...b.insights.opportunities.slice(0, 2)];
      const inc = b.insights.dropsSuppressed ? `<p style="margin-top:14px;color:#9C5700;font-weight:700">⚠ This period is incomplete (data not fully loaded), so it is not compared fairly with the previous one and no sales-drop alerts are raised.</p>` : "";
      if (!acts.length) return inc || `<p style="margin-top:14px;color:#006100;font-weight:700">✔ No product needs action this ${w.period === "weekly" ? "week" : "month"}.</p>`;
      const tone = (i: Insight) => (i.kind === "growth" ? "#006100" : i.priority === "High" ? "#9C0006" : i.priority === "Medium" ? "#9C5700" : "#374151");
      return inc + `<p style="font-weight:700;margin:14px 0 6px">Top actions</p><table style="border-collapse:collapse">`
        + acts.map((i) => `<tr><td style="padding:5px 8px;border:1px solid #e5e7eb;color:${tone(i)};font-weight:700;white-space:nowrap">${i.kind === "growth" ? "Grow" : esc(i.priority)}</td>`
          + `<td style="padding:5px 8px;border:1px solid #e5e7eb"><b>${esc(i.product)}</b> — ${esc(i.issue)}<br><span style="color:#1F4FA3">→ ${esc(i.action)}</span></td>`
          + `<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:right;white-space:nowrap">${money(i.impact)}</td></tr>`).join("")
        + `</table>`;
    })()
    + (() => {
      const alerts = warnings.filter((x) => x.startsWith("⚠"));
      return alerts.length ? `<p style="font-weight:700;margin:14px 0 6px;color:#92400e">⚠ Data alerts</p><ul style="color:#92400e;margin-top:0">${alerts.map((x) => `<li>${esc(x.replace(/^⚠\s*/, ""))}</li>`).join("")}</ul>` : "";
    })()
    + `<p style="color:#6b7280;font-size:12px">Details: Executive Dashboard and CEO Decision Center sheets in the attached workbook.</p></div>`;
}
