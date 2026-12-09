// "Send" for the Weekly Sales Report (SKU-wise) and the Historical 7/30 Days Analysis Report on the
// Flipkart, Meesho and Shopify Download pages. Rebuilds the same workbook the page's Download
// button produces and mails it as an attachment with a short summary. Amazon keeps its own routes
// (weekly-report.ts / send-historical-email.ts).
//
// Recipients: Dhanush only while these are being tested (user, 1 Dec 2026) — never taken from the
// request.
//
// POST body: { channel: "flipkart" | "meesho" | "shopify", report: "weekly" | "historical", endDate }

import type { NextApiRequest, NextApiResponse } from "next";
import * as XLSX from "xlsx-js-style";
import { checkSessionOrInternal, guard } from "@/lib/apiAuth";
import { internalFetch, internalOrigin } from "@/lib/internalFetch";
import { WEEKLY_HISTORICAL_REPORT_RECIPIENTS } from "@/lib/channelSalesReportRules";
import { meeshoWeeklyWindows } from "@/lib/meeshoWeeklySalesExport";
import { weeklyCompareRows, type WeeklyKpiPair } from "@/lib/weeklyEmailKpis";

export const config = { maxDuration: 300 };

type Channel = "flipkart" | "meesho" | "shopify";
type Report = "weekly" | "historical";
const NAME: Record<Channel, string> = { flipkart: "Flipkart", meesho: "Meesho", shopify: "Shopify" };

// Vercel's 4.5 MB request-body cap, less headroom for the JSON envelope.
const MAX_ATTACHMENT_BASE64_BYTES = 4 * 1024 * 1024;
// Flipkart's historical workbook also carries verbatim dumps of every uploaded file; the mailed copy
// keeps only the analysis sheets when the whole file is too big to send.
const FLIPKART_HISTORICAL_EMAIL_SHEETS = ["Analysis report", "Non-advertised sales", "ACOS & TACOS", "Orders, returns, adspend", "Key Insights", "Notes", "Calculation audit"];

const dot = (iso: string) => iso.split("-").reverse().join(".");
const inr = (n: number) => "₹" + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(n || 0));
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function isoAddDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function yesterdayIst(): string {
  const d = new Date(Date.now() + 5.5 * 3600_000 - 86_400_000);
  return d.toISOString().slice(0, 10);
}


function slimToFit(wb: XLSX.WorkBook, keep: string[] | null): { buf: Buffer; dropped: string[] } {
  const write = (w: XLSX.WorkBook) => XLSX.write(w, { type: "buffer", bookType: "xlsx", bookSST: true, compression: true }) as Buffer;
  let buf = write(wb);
  if (Math.ceil(buf.length / 3) * 4 <= MAX_ATTACHMENT_BASE64_BYTES || !keep) return { buf, dropped: [] };
  const slim = XLSX.utils.book_new();
  const dropped: string[] = [];
  for (const name of wb.SheetNames) {
    if (keep.includes(name)) XLSX.utils.book_append_sheet(slim, wb.Sheets[name], name);
    else dropped.push(name);
  }
  buf = write(slim);
  return { buf, dropped };
}


// ── Weekly email data in the Amazon Weekly Performance Report's shape (send-email.ts "weeklyReport"):
// platform line, department breakup, metric comparison, best sellers, gainers, decliners. The metric
// table is weeklyCompareRows over the workbook's own Sales & Ads Summary KPIs (built.kpis), and the
// product lines come from the workbook's own per-product rows — the email and the file always agree.
interface EmailProduct {
  sku: string;
  name: string;
  category: string;
  periods: Record<string, { orders: number; allReturns: number; totalSales: number }>;
}
const pctChange = (last: number, now: number) => (!last ? (now > 0 ? 100 : 0) : ((now - last) / last) * 100);
const fmtLabel = (a: string, b: string) => {
  const f = (x: string) => new Date(x + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  return `${f(a)} – ${f(b)}`;
};
function weeklyEmailData(o: {
  channel: string;
  products: EmailProduct[];
  last: { label: string; start: string; end: string };
  now: { label: string; start: string; end: string };
  /** The workbook's Sales & Ads Summary figures. */
  kpis: WeeklyKpiPair;
  /** What the per-product lines (movers, departments) measure, e.g. "Net Sales". */
  salesBasisLabel: string;
  notes: string[];
}) {
  const compare = weeklyCompareRows(o.kpis, { money: inr });
  const movers = o.products
    .map((p) => {
      const now = p.periods[o.now.label]?.totalSales || 0, last = p.periods[o.last.label]?.totalSales || 0;
      return { name: p.name, this: now, last, diff: now - last, deltaPct: pctChange(last, now) };
    })
    .filter((m) => m.this >= 500 || m.last >= 500); // same noise floor as the Amazon email
  const dept = new Map<string, { sales: number; units: number; lastSales: number }>();
  for (const p of o.products) {
    const d = dept.get(p.category) || { sales: 0, units: 0, lastSales: 0 };
    d.sales += p.periods[o.now.label]?.totalSales || 0;
    d.units += p.periods[o.now.label]?.orders || 0;
    d.lastSales += p.periods[o.last.label]?.totalSales || 0;
    dept.set(p.category, d);
  }
  const departments = [...dept.entries()]
    .filter(([, d]) => d.sales > 0 || d.lastSales > 0)
    .map(([name, d]) => ({ name, sales: d.sales, units: d.units, lastSales: d.lastSales, deltaPct: pctChange(d.lastSales, d.sales) }))
    .sort((a, b) => b.sales - a.sales);
  return {
    data: {
      channel: o.channel,
      currency: "INR",
      accountName: "B-ARM",
      thisLabel: fmtLabel(o.now.start, o.now.end),
      lastLabel: fmtLabel(o.last.start, o.last.end),
      compare,
      gainers: movers.filter((m) => m.diff > 0).sort((a, b) => b.diff - a.diff).slice(0, 5),
      losers: movers.filter((m) => m.diff < 0).sort((a, b) => a.diff - b.diff).slice(0, 5),
      bestSellers: [...movers].sort((a, b) => b.this - a.this).slice(0, 5),
      platforms: [{ name: o.channel, sales: o.kpis.now.grossSales }],
      platformLabel: "Platform Gross Sales (this week)",
      salesBasisLabel: o.salesBasisLabel,
      departments,
      notes: o.notes,
    },
    totals: { last: o.kpis.last, now: o.kpis.now },
  };
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!guard(req, res, checkSessionOrInternal)) return;

  const { channel, report, endDate: bodyEnd, dryRun } = (req.body || {}) as { channel?: Channel; report?: Report; endDate?: string; dryRun?: boolean };
  if (!channel || !(channel in NAME)) return res.status(400).json({ error: "channel must be flipkart, meesho or shopify" });
  if (report !== "weekly" && report !== "historical") return res.status(400).json({ error: "report must be weekly or historical" });
  const endDate = bodyEnd && /^\d{4}-\d{2}-\d{2}$/.test(bodyEnd) ? bodyEnd : yesterdayIst();
  const name = NAME[channel];
  const to = WEEKLY_HISTORICAL_REPORT_RECIPIENTS.join(",");

  try {
    let wb: XLSX.WorkBook, filename: string, subject: string, body: string;
    let keep: string[] | null = null;
    let mailType = "custom";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let mailData: any = null;
    let weeklyTotals: unknown = null;

    if (report === "weekly") {
      const { thisWeek, lastWeek } = meeshoWeeklyWindows(endDate);
      const lastP = { label: `${dot(lastWeek.start)}-${dot(lastWeek.end)}`, ...lastWeek };
      const nowP = { label: `${dot(thisWeek.start)}-${dot(thisWeek.end)}`, ...thisWeek };
      let products: EmailProduct[];
      let kpis: WeeklyKpiPair;
      let salesBasisLabel = "Net Sales";
      const notes: string[] = [];
      let staleDays = 0, dataThrough: string | null = null;
      if (channel === "flipkart") {
        const { buildFlipkartWeeklySalesWorkbook } = await import("@/lib/flipkartWeeklySalesExport");
        const built = await buildFlipkartWeeklySalesWorkbook({ thisWeek, lastWeek });
        wb = built.wb; filename = built.filename; staleDays = built.staleDays; dataThrough = built.dataThrough;
        products = built.productPeriods;
        kpis = built.kpis;
        // Flipkart's product lines (and its Growth %) are on Gross Sales (Price × Orders).
        salesBasisLabel = "Gross Sales";
        notes.push("Flipkart's order report has no prices, so Gross Sales = listing price × units ordered (before returns); Net Sales = price × (units − returns).");
        if (!built.hasListings) notes.push("⚠ No Flipkart Listings snapshot is uploaded, so Price and Sales read 0.");
        else {
          const noPrice = built.productPeriods.filter((p) =>
            Object.values(p.periods).some((s) => s.orders > 0) && Object.values(p.periods).every((s) => !s.totalSales)
          );
          if (noPrice.length) {
            notes.push(`⚠ ${noPrice.length} product(s) had orders but no listing price on file, so their sales read ₹0: ${noPrice.map((p) => `${p.name} (${p.sku})`).join(", ")}. Their units are counted.`);
          }
        }
      } else if (channel === "meesho") {
        const { buildMeeshoWeeklySalesWorkbook } = await import("@/lib/meeshoWeeklySalesExport");
        const built = await buildMeeshoWeeklySalesWorkbook({ thisWeek, lastWeek });
        wb = built.wb; filename = built.filename; staleDays = built.staleDays; dataThrough = built.dataThrough;
        products = built.productPeriods;
        kpis = built.kpis;
        notes.push("Meesho's ad export has no rupee revenue, so Ad Sales = ad orders × the week's Meesho price.");
        notes.push(...built.returnCoverageWarnings.filter((w) => w.startsWith("⚠ Data availability")));
      } else {
        const { buildShopifyWeeklySalesWorkbook } = await import("@/lib/shopifyWeeklySalesExport");
        const built = await buildShopifyWeeklySalesWorkbook({ thisWeek, lastWeek });
        wb = built.wb; filename = built.filename; staleDays = built.staleDays; dataThrough = built.dataThrough;
        products = built.productPeriods;
        kpis = built.kpis;
        notes.push("Shopify's feed has no returns data, so returns are not tracked here and Net Sales = Gross Sales. Google / Meta ad spend is not split per product, so ad spend reads ₹0 and ACOS / TACOS 0.00%.");
      }
      // Data availability (ERP range rule): the selected range is never extended or changed — say so.
      if (staleDays > 0 && dataThrough && !notes.some((n) => n.startsWith("⚠ Data availability"))) {
        notes.push(`⚠ Data availability: orders only reach ${dot(dataThrough)}, so this week is missing ${staleDays} day(s) of data. The selected range is kept as is; this week's figures (and TACOS) cover only the days with data.`);
      }
      const email = weeklyEmailData({ channel: name, products, last: lastP, now: nowP, kpis, salesBasisLabel, notes });
      mailType = "weeklyReport";
      mailData = email.data;
      subject = `📈 ${name} Weekly Performance Report — ${dot(thisWeek.start)} to ${dot(thisWeek.end)}`;
      body = "";
      weeklyTotals = email.totals;
    } else {
      const notes: string[] = [];
      if (channel === "flipkart") {
        const { buildFlipkartHistoricalReportWorkbook } = await import("@/lib/flipkartHistoricalReportExport");
        const built = await buildFlipkartHistoricalReportWorkbook({ endDate });
        wb = built.wb;
        filename = built.filename;
        keep = FLIPKART_HISTORICAL_EMAIL_SHEETS;
        if (built.missingSources?.length) notes.push(`Not uploaded for this window: ${built.missingSources.join(", ")}.`);
        notes.push(...(built.dataAvailabilityWarnings || []));
        mailData = {
          channel: name, currency: "INR", endDate: dot(endDate),
          win30Start: dot(isoAddDays(endDate, -29)), win7Start: dot(isoAddDays(endDate, -6)),
          skuCount: built.skuCount, pairCount: built.pairCount,
          totalSpend30: built.spendTax30, totalSpend7: built.spendTax7,
          topWorstAcos: built.topWorstAcos, totals30: built.totals30, totals7: built.totals7, notes,
          missingPriceSkus: built.missingPriceSkus || [],
        };
      } else {
        const { buildChannelHistoricalReportWorkbook } = await import("@/lib/channelHistoricalReportExport");
        const built = await buildChannelHistoricalReportWorkbook({ channel, endDate });
        wb = built.wb;
        filename = built.filename;
        if (channel === "shopify") notes.push("No ad spend data for Shopify (Google / Meta spend is not split per product), so ad spend reads ₹0 and ACOS / TACOS 0.00%; returns are not in the Shopify feed.");
        notes.push(...(built.dataAvailabilityWarnings || []));
        mailData = {
          channel: name, currency: "INR", endDate: dot(endDate),
          win30Start: dot(built.win30.start), win7Start: dot(built.win7.start),
          skuCount: built.skuCount, units30: built.totals30.units,
          noAds: channel === "shopify", sales30: built.totals30.sales, sales7: built.totals7.sales,
          totalSpend30: built.totals30.spendTax, totalSpend7: built.totals7.spendTax,
          topWorstAcos: built.topWorstAcos, totals30: built.totals30, totals7: built.totals7, notes,
          missingPriceSkus: built.missingPriceSkus || [],
        };
      }
      mailType = "historicalReport";
      body = "";
      subject = `📊 ${name} Historical 7/30 Days Analysis Report — ending ${dot(endDate)}`;
    }

    const { buf, dropped } = slimToFit(wb, keep);
    if (Math.ceil(buf.length / 3) * 4 > MAX_ATTACHMENT_BASE64_BYTES) {
      return res.status(413).json({ error: `The ${name} report is ${(buf.length / 1048576).toFixed(1)} MB, too big to email. Download it instead.` });
    }
    if (dropped.length && mailData?.notes) mailData.notes.push(`To fit in an email, the attachment leaves out the raw upload sheets (${esc(dropped.join(", "))}); Download on the dashboard has them.`);

    // Local testing only: return the workbook and email body instead of sending.
    if (dryRun && process.env.NODE_ENV !== "production") {
      // Rendered email HTML, exactly as it would be sent (send-email.ts preview: renders, sends nothing).
      const pv = await internalFetch(`${internalOrigin()}/api/send-email`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preview: true, type: mailType, to, subject, data: mailType === "custom" ? { html: body, channel } : mailData }),
      });
      const rendered = (await pv.json().catch(() => ({}))) as { html?: string };
      return res.status(200).json({ renderedHtml: rendered.html, dryRun: true, to, filename, subject, html: body, mailData, weeklyTotals, dropped, xlsxBase64: buf.toString("base64") });
    }
    const r = await internalFetch(`${internalOrigin()}/api/send-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: mailType,
        to,
        subject,
        data: mailType === "custom" ? { html: `<div style="font-family:Arial,sans-serif;color:#111827">${body}</div>`, channel } : mailData,
        attachments: [{ filename, content: buf.toString("base64"), encoding: "base64" }],
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(500).json({ error: j?.error || "send-email failed" });
    return res.status(200).json({ sent: true, to, filename, subject });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : String(err), endDate });
  }
}
