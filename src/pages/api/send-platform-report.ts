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
import { overallAcos, tacos as tacosRule, ratioText, type Ratio } from "@/lib/acosTacosRules";

export const config = { maxDuration: 300 };

type Channel = "flipkart" | "meesho" | "shopify";
type Report = "weekly" | "historical";
const NAME: Record<Channel, string> = { flipkart: "Flipkart", meesho: "Meesho", shopify: "Shopify" };

// Vercel's 4.5 MB request-body cap, less headroom for the JSON envelope.
const MAX_ATTACHMENT_BASE64_BYTES = 4 * 1024 * 1024;
// Flipkart's historical workbook also carries verbatim dumps of every uploaded file; the mailed copy
// keeps only the analysis sheets when the whole file is too big to send.
const FLIPKART_HISTORICAL_EMAIL_SHEETS = ["Analysis report", "Non-advertised sales", "TACOS", "Orders, returns, adspend", "Key Insights", "Notes"];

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
// platform line, department breakup, metric comparison, best sellers, gainers, decliners. Every number
// comes from the attached workbook's own per-product rows, so the email and the file always agree.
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
type WeekAd = { spend: number; adRevenue: number; estAdRevenue: number };
type WeekAdInput = { last: WeekAd; now: WeekAd; salesEstimated: boolean; tacosSales?: { last: number; now: number }; nowSalesIncomplete?: boolean };
/** ACOS = Σ spend ÷ Σ ad revenue (Est. when only Meesho's ad orders × price exist), TACOS = Σ spend ÷
 *  the week's total sales — the same acosTacosRules.ts the Excel uses; N/A when nothing to divide by. */
function weekRatioRows(ad: WeekAdInput, lastSales: number, nowSales: number) {
  const a = (w: WeekAd) => overallAcos(w.spend, w.adRevenue, w.estAdRevenue);
  // TACOS denominator = gross total sales where the channel reports them separately from the mail's
  // sales line (Meesho: Σ Quantity × Supplier Listed Price, the same total the Historical and Daily Ad
  // Spend reports divide by), else that sales line.
  if (ad.tacosSales) { lastSales = ad.tacosSales.last; nowSales = ad.tacosSales.now; }
  const t = (w: WeekAd, sales: number, incomplete = false): Ratio => {
    // Freshness rule (historicalReportRatios.ts): orders ending before the week ends → N/A, never a
    // TACOS of a full week's spend over a part week's sales.
    if (incomplete) return { value: null, basis: "N/A" };
    const r = tacosRule(w.spend, sales);
    return ad.salesEstimated && r.basis === "Actual" ? { ...r, basis: "Estimated" } : r;
  };
  const d = (x: Ratio, y: Ratio) => (x.value == null || y.value == null ? NaN : pctChange(x.value, y.value));
  const al = a(ad.last), an = a(ad.now), tl = t(ad.last, lastSales), tn = t(ad.now, nowSales, !!ad.nowSalesIncomplete);
  return [
    { label: "Ad Spend (ex-GST)", lastStr: inr(ad.last.spend), thisStr: inr(ad.now.spend), deltaPct: pctChange(ad.last.spend, ad.now.spend), goodUp: false },
    { label: "ACOS", lastStr: ratioText(al), thisStr: ratioText(an), deltaPct: d(al, an), goodUp: false },
    { label: "TACOS", lastStr: ratioText(tl), thisStr: ratioText(tn), deltaPct: d(tl, tn), goodUp: false },
  ];
}
function weeklyEmailData(o: {
  channel: string;
  products: EmailProduct[];
  last: { label: string; start: string; end: string };
  now: { label: string; start: string; end: string };
  salesLabel: string;
  returnsTracked: boolean;
  adSpend?: { label: string; last: number; now: number };
  /** Week ad totals for the shared ACOS/TACOS rules: spend is ex-GST; adRevenue is the ads report's
   *  own revenue (actual); estAdRevenue is Meesho's ad orders × price (no ₹ revenue in its ads data). */
  ad?: WeekAdInput;
  notes: string[];
}) {
  const sum = (label: string, f: (s: { orders: number; allReturns: number; totalSales: number }) => number) =>
    o.products.reduce((a, p) => a + (p.periods[label] ? f(p.periods[label]) : 0), 0);
  const L = { sales: sum(o.last.label, (s) => s.totalSales), units: sum(o.last.label, (s) => s.orders), returns: sum(o.last.label, (s) => s.allReturns) };
  const T = { sales: sum(o.now.label, (s) => s.totalSales), units: sum(o.now.label, (s) => s.orders), returns: sum(o.now.label, (s) => s.allReturns) };
  const compare = [
    { label: o.salesLabel, lastStr: inr(L.sales), thisStr: inr(T.sales), deltaPct: pctChange(L.sales, T.sales), goodUp: true },
    { label: "Units Ordered", lastStr: String(L.units), thisStr: String(T.units), deltaPct: pctChange(L.units, T.units), goodUp: true },
    o.returnsTracked
      ? { label: "Returns (units)", lastStr: String(L.returns), thisStr: String(T.returns), deltaPct: pctChange(L.returns, T.returns), goodUp: false }
      : { label: "Returns", lastStr: "Not tracked", thisStr: "Not tracked", deltaPct: NaN, goodUp: false },
    ...(o.adSpend
      ? [{ label: o.adSpend.label, lastStr: inr(o.adSpend.last), thisStr: inr(o.adSpend.now), deltaPct: pctChange(o.adSpend.last, o.adSpend.now), goodUp: false }]
      : []),
    ...(o.ad ? weekRatioRows(o.ad, L.sales, T.sales) : []),
  ];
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
      platforms: [{ name: o.channel, sales: T.sales }],
      departments,
      notes: o.notes,
    },
    totals: { L, T },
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
      let salesLabel = "Total Sales";
      let returnsTracked = true;
      let adSpend: { label: string; last: number; now: number } | undefined;
      let ad: WeekAdInput | undefined;
      const notes: string[] = [];
      let staleDays = 0, dataThrough: string | null = null;
      if (channel === "flipkart") {
        const { buildFlipkartWeeklySalesWorkbook } = await import("@/lib/flipkartWeeklySalesExport");
        const built = await buildFlipkartWeeklySalesWorkbook({ thisWeek, lastWeek });
        wb = built.wb; filename = built.filename; staleDays = built.staleDays; dataThrough = built.dataThrough;
        products = built.productPeriods;
        salesLabel = "Sales (Price × Orders)";
        const adOf = (label: string) => built.productPeriods.reduce((a, p) => a + (p.periods[label]?.adSpendTax || 0), 0);
        adSpend = { label: "Ad Spend (incl. GST)", last: adOf(lastP.label), now: adOf(nowP.label) };
        const wk = (label: string): WeekAd => built.productPeriods.reduce((a, p) => {
          const s = p.periods[label];
          return { spend: a.spend + (s?.adSpend || 0), adRevenue: a.adRevenue + (s?.adRevenue || 0), estAdRevenue: 0 };
        }, { spend: 0, adRevenue: 0, estAdRevenue: 0 });
        ad = { last: wk(lastP.label), now: wk(nowP.label), salesEstimated: true };
        notes.push("Flipkart's order report has no prices, so Sales = listing price × units ordered (before returns).");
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
        salesLabel = "Net Sales (after returns)";
        // Meesho ads carry no ₹ revenue: ACOS is Estimated on ad orders × the week's price — the shared
        // Meesho price rule (meeshoPriceRules.ts), the same price the Daily Ad Spend and Historical
        // reports use. Every SKU with ad rows counts, also one with spend and no sale (no visible row).
        const wk = (pd: { label: string; start: string; end: string }): WeekAd => built.data.adSkus.reduce((a, sku) => {
          const ads = built.data.adsOf(sku, pd.label);
          const price = built.data.priceOf(sku, pd.start, pd.end).price;
          return { spend: a.spend + (ads?.spend || 0), adRevenue: 0, estAdRevenue: a.estAdRevenue + (Number((ads as { adUnits?: number } | undefined)?.adUnits) || 0) * price };
        }, { spend: 0, adRevenue: 0, estAdRevenue: 0 });
        // TACOS over GROSS sales (Σ Quantity × Supplier Listed Price, before returns) — the mail's sales
        // line is net of returns, which the other reports never divide by.
        const gross = (label: string) => built.productPeriods.reduce((t, p) => t + (Number((p.periods[label] as { grossSales?: number } | undefined)?.grossSales) || 0), 0);
        ad = { last: wk(lastP), now: wk(nowP), salesEstimated: false, tacosSales: { last: gross(lastP.label), now: gross(nowP.label) } };
      } else {
        const { buildShopifyWeeklySalesWorkbook } = await import("@/lib/shopifyWeeklySalesExport");
        const built = await buildShopifyWeeklySalesWorkbook({ thisWeek, lastWeek });
        wb = built.wb; filename = built.filename; staleDays = built.staleDays; dataThrough = built.dataThrough;
        products = built.productPeriods;
        salesLabel = "Total Sales (order total)";
        returnsTracked = false;
        notes.push("Shopify's feed has no returns data, so returns are not tracked here.");
      }
      if (staleDays > 0 && dataThrough) notes.push(`⚠ Orders only reach ${dot(dataThrough)}, so this week is missing ${staleDays} day(s) of data.${ad ? " This week's TACOS reads N/A until they are loaded." : ""}`);
      if (ad && staleDays > 0) ad.nowSalesIncomplete = true;
      const email = weeklyEmailData({ channel: name, products, last: lastP, now: nowP, salesLabel, returnsTracked, adSpend, ad, notes });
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
        if (built.staleDays > 0) notes.push(`⚠ The newest uploaded row is from ${dot(String(built.dataThrough))}; the last ${built.staleDays} day(s) are empty.`);
        mailData = {
          channel: name, currency: "INR", endDate: dot(endDate),
          win30Start: dot(isoAddDays(endDate, -29)), win7Start: dot(isoAddDays(endDate, -6)),
          skuCount: built.skuCount, pairCount: built.pairCount,
          totalSpend30: built.spendTax30, totalSpend7: built.spendTax7,
          topWorstAcos: built.topWorstAcos, totals30: built.totals30, totals7: built.totals7, notes,
        };
      } else {
        const { buildChannelHistoricalReportWorkbook } = await import("@/lib/channelHistoricalReportExport");
        const built = await buildChannelHistoricalReportWorkbook({ channel, endDate });
        wb = built.wb;
        filename = built.filename;
        if (channel === "shopify") notes.push("Google / Meta ad spend is not split per product, so this report has no Spend, CPC, ACOS or TACOS; returns are not in the Shopify feed.");
        if (built.staleDays > 0 && built.dataThrough) notes.push(`⚠ Orders only reach ${dot(built.dataThrough)}.`);
        mailData = {
          channel: name, currency: "INR", endDate: dot(endDate),
          win30Start: dot(built.win30.start), win7Start: dot(built.win7.start),
          skuCount: built.skuCount, units30: built.totals30.units,
          noAds: channel === "shopify", sales30: built.totals30.sales, sales7: built.totals7.sales,
          totalSpend30: built.totals30.spendTax, totalSpend7: built.totals7.spendTax,
          topWorstAcos: built.topWorstAcos, totals30: built.totals30, totals7: built.totals7, notes,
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
