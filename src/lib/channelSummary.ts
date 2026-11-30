import { fetchAllRows } from "@/lib/amazonReportShared";
import type { PeriodWindow } from "@/lib/amazonSkuPeriodData";
import type { WeeklySkuPeriodData } from "@/lib/weeklySalesExport";
import { loadMeeshoSkuPeriodData } from "@/lib/meeshoSkuPeriodData";
import { loadBarmSkuPeriodData } from "@/lib/barmSkuPeriodData";
import { DEFAULT_GST_MULTIPLIER } from "@/lib/masterProductSkuid";
import { amazonSpendWithDailyFillIn } from "@/lib/amazonAdSourceRules";

// Short "this period vs the previous period" summary for the Meesho, BARM and Flipkart Overview
// pages, for the date range selected at the top of the dashboard. Meesho and BARM reuse the same
// per-SKU loaders as their Weekly Sales Reports, so the Overview and the report can't disagree.

export interface PeriodSummary {
  sales: number | null; // null = this channel has no sales figure here
  units: number;
  orders: number; // distinct orders
  allReturns: number;
  customerReturns: number;
  netOrders: number; // units − all returns
  adSpendTax: number | null;
  /** Orders cancelled before shipping (every line cancelled); undefined = not tracked for this channel. */
  cancelledOrders?: number;
  /** Flipkart only: units with no ERP invoice yet (not in sales) and their value at listing price. */
  uninvoicedUnits?: number;
  uninvoicedValue?: number;
}

export interface ChannelSummary {
  current: PeriodSummary;
  previous: PeriodSummary;
  currentRange: { start: string; end: string };
  previousRange: { start: string; end: string };
  dataThrough: string | null;
  note?: string;
  /** Label for the Sales card (default "Sales"). */
  salesLabel?: string;
  /** False when the channel's data has no returns at all — the Returns card then says "Not tracked" instead of 0. */
  returnsTracked?: boolean;
}

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The window of the same length immediately before [start, end]. */
export function previousRange(start: string, end: string): { start: string; end: string } {
  const s = new Date(`${start}T00:00:00`);
  const e = new Date(`${end}T00:00:00`);
  const days = Math.round((e.getTime() - s.getTime()) / 86_400_000) + 1;
  const pe = new Date(s); pe.setDate(s.getDate() - 1);
  const ps = new Date(s); ps.setDate(s.getDate() - days);
  return { start: iso(ps), end: iso(pe) };
}

function periodsFor(start: string, end: string): PeriodWindow[] {
  const prev = previousRange(start, end);
  return [
    { label: "previous", start: prev.start, end: prev.end },
    { label: "current", start, end },
  ];
}

function summarize(data: WeeklySkuPeriodData & { cancelledOrdersByPeriod?: Map<string, Set<string>> }, label: string, basis: "total" | "gross" = "total"): PeriodSummary {
  const t = data.periodTotals.find((p) => p.label === label)!;
  // Distinct orders across all SKUs — an order holding two SKUs is one order, not two (same as the
  // weekly report's own order count).
  const orderIds = new Set<string>();
  let gross = 0;
  data.visibleRows.forEach((p) => {
    data.orderIdsBySkuPeriod.get(`${p.sku}|${label}`)?.forEach((id) => orderIds.add(id));
    gross += p.periods[label]?.grossSales || 0;
  });
  return {
    sales: basis === "gross" ? gross : t.totalSales,
    units: t.orders,
    orders: orderIds.size,
    allReturns: t.allReturns,
    customerReturns: t.customerReturns,
    netOrders: t.totalOrders,
    adSpendTax: null,
    // an order with any live line counts as an order, not a cancellation
    cancelledOrders: data.cancelledOrdersByPeriod
      ? [...(data.cancelledOrdersByPeriod.get(label) ?? [])].filter((id) => !orderIds.has(id)).length
      : undefined,
  };
}

export async function fetchMeeshoSummary(start: string, end: string): Promise<ChannelSummary> {
  const periods = periodsFor(start, end);
  const [data, adRows] = await Promise.all([
    loadMeeshoSkuPeriodData({ periods }),
    fetchAllRows("barm_daily_ms_barm_ads", (q) => q.gte("report_date", periods[0].start).lte("report_date", end)).catch(() => []),
  ]);
  const spendIn = (p: PeriodWindow) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (adRows as any[]).filter((r) => r.report_date >= p.start && r.report_date <= p.end).reduce((t, r) => t + (Number(r.spend) || 0), 0) * DEFAULT_GST_MULTIPLIER;
  return {
    // Gross, same as the weekly report's "Total Sales (Quantity × Supplier Listed Price)" column.
    current: { ...summarize(data, "current", "gross"), adSpendTax: spendIn(periods[1]) },
    previous: { ...summarize(data, "previous", "gross"), adSpendTax: spendIn(periods[0]) },
    currentRange: { start, end },
    previousRange: periods[0],
    dataThrough: data.dataThrough,
    // Gross: returns are not deducted — the same figure as the Meesho Weekly Sales Report's Total Sales column.
    salesLabel: "Gross Sales",
    note: "Gross Sales = Quantity × Supplier Listed Price, before returns (the Meesho Weekly Sales Report's 'Total Sales' column; its Net Sales column is after returns). Returns include courier RTO; Customer Returns excludes it. Ad Spend includes 18% GST.",
  };
}

export async function fetchBarmSummary(start: string, end: string): Promise<ChannelSummary> {
  const periods = periodsFor(start, end);
  const data = await loadBarmSkuPeriodData({ periods });
  return {
    current: summarize(data, "current"),
    previous: summarize(data, "previous"),
    currentRange: { start, end },
    previousRange: periods[0],
    dataThrough: data.dataThrough,
    returnsTracked: false,
    note: "Sales = Order Total Amount once per order (includes shipping). Returns are not tracked — barm_online_orders has no returns data, so Net Orders = Orders.",
  };
}

// Flipkart: the same loader as the Weekly / Monthly Sales Report (flipkartSkuPeriodData.ts) — one copy
// per order line at its latest status, cancelled excluded, returns from the Returns report, missing
// ERP lines filled from the daily upload — and Sales = actual INVOICED sales (ERP MIS input). Lines not
// yet invoiced are not estimated; the note says how many there are.
export async function fetchFlipkartOrderSummary(start: string, end: string): Promise<ChannelSummary> {
  const periods = periodsFor(start, end);
  const { loadFlipkartSkuPeriodData } = await import("@/lib/flipkartSkuPeriodData");
  const data = await loadFlipkartSkuPeriodData({ periods });
  const withInvoice = (label: string): PeriodSummary & { missingUnits: number } => {
    const s = summarize(data, label);
    let invoiced = 0, missingUnits = 0, missingValue = 0;
    data.visibleRows.forEach((p) => { const st = p.periods[label]; invoiced += st?.invoicedSales || 0; missingUnits += st?.uninvoicedUnits || 0; missingValue += st?.uninvoicedValue || 0; });
    return { ...s, sales: invoiced, missingUnits, uninvoicedUnits: missingUnits, uninvoicedValue: missingValue };
  };
  const cur = withInvoice("current"), prev = withInvoice("previous");
  return {
    current: cur,
    previous: prev,
    currentRange: { start, end },
    previousRange: periods[0],
    dataThrough: data.dataThrough,
    salesLabel: "Invoiced Sales",
    note: `Invoiced Sales = actual Buyer Invoice Amount from the ERP MIS input for the period's order lines.${cur.missingUnits ? ` ${cur.missingUnits} unit(s) in this period have no invoice data yet and are not included.` : ""} Orders / units: one copy per order line at its latest status, cancelled excluded. Returns include courier returns; Customer Returns excludes them.`,
  };
}

// ── "All" tab (/dashboard/compare) ──────────────────────────────────────────
// One row per marketplace on the SAME basis so they can be added up: Gross Sales = sales before
// returns (Amazon: order item prices; Flipkart: listing price × units; Meesho: Quantity × Supplier
// Listed Price; BARM: Order Total Amount once per order). Ad spend includes 18% GST.

async function spendTaxIn(table: string, col: string, start: string, end: string): Promise<number> {
  const rows = await fetchAllRows(table, (q) => q.gte("report_date", start).lte("report_date", end)).catch(() => []);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (rows as any[]).reduce((t, r) => t + (Number(r[col]) || 0), 0) * DEFAULT_GST_MULTIPLIER;
}

/** Amazon ad spend (with GST) the same way the Ad Spend Report counts it: every Sponsored Products
 *  row (which already carries the seller's per-SKU split of Brand/Display spend) plus each Sponsored
 *  Brands / Display campaign-day that has no such split, so nothing is counted twice — and, for days the
 *  SP card has no rows (it stopped 29 Oct 2026), the daily upload (barm_daily_am_ads), as the page's
 *  Advertising section counts it (amazonSpendRowsWithDailyFill). */
async function amazonSpendTaxIn(start: string, end: string): Promise<number> {
  const [sp, sb, sd, daily] = await Promise.all(
    ["barm_amazon_sp_advertised_product", "barm_amazon_sb_campaign", "barm_amazon_sd_campaign", "barm_daily_am_ads"].map((t) =>
      fetchAllRows(t, (q) => q.gte("report_date", start).lte("report_date", end)).catch(() => [])
    )
  );
  return amazonSpendWithDailyFillIn(sp, sb, sd, daily, start, end).spend * DEFAULT_GST_MULTIPLIER;
}

/** Amazon, from the same MIS tables and rules as the Amazon Weekly Sales Report — plus the daily
 *  upload for days the MIS orders table doesn't reach yet. */
export async function fetchAmazonSummary(start: string, end: string): Promise<ChannelSummary> {
  const periods = periodsFor(start, end);
  const { loadAmazonSkuPeriodData } = await import("@/lib/amazonSkuPeriodData");
  const [data, spendCur, spendPrev] = await Promise.all([
    loadAmazonSkuPeriodData({ periods, includeAds: false, includeStock: false, fillFromDailyUpload: true }),
    amazonSpendTaxIn(start, end),
    amazonSpendTaxIn(periods[0].start, periods[0].end),
  ]);
  const gross = (label: string) => data.visibleRows.reduce((t, p) => { const s = p.periods[label]; return t + (s ? s.price * s.orders : 0); }, 0);
  return {
    current: { ...summarize(data, "current"), sales: gross("current"), adSpendTax: spendCur },
    previous: { ...summarize(data, "previous"), sales: gross("previous"), adSpendTax: spendPrev },
    currentRange: { start, end },
    previousRange: periods[0],
    dataThrough: data.dataThrough,
    salesLabel: "Gross Sales",
    note: "Amazon: order item prices before returns; returns = AM + FBA + SellerFlex; ad spend = Sponsored Products + Brand/Display. Days the MIS orders table doesn't reach yet come from the daily \"Last 7 days\" upload.",
  };
}

export interface MarketplaceSummaryRow {
  id: "amazon" | "flipkart" | "meesho" | "barm";
  label: string;
  summary: ChannelSummary;
}

/** Flipkart for the All tab: the Overview's order summary plus FSN-report ad spend. */
export async function fetchFlipkartAllSummary(start: string, end: string): Promise<ChannelSummary> {
  const prev = previousRange(start, end);
  const [s, cur, before] = await Promise.all([
    fetchFlipkartOrderSummary(start, end),
    spendTaxIn("barm_flipkart_fsn_report", "ad_spend", start, end),
    spendTaxIn("barm_flipkart_fsn_report", "ad_spend", prev.start, prev.end),
  ]);
  return {
    ...s,
    current: { ...s.current, adSpendTax: cur },
    previous: { ...s.previous, adSpendTax: before },
    salesLabel: "Invoiced Sales",
    note: "Flipkart: actual invoiced sales (ERP MIS input; lines not yet invoiced are excluded); returns from the returns report; FSN ad spend.",
  };
}
