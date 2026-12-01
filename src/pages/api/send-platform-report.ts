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
import { WEEKLY_MONTHLY_RECIPIENTS } from "@/lib/channelSalesReportRules";
import { meeshoWeeklyWindows } from "@/lib/meeshoWeeklySalesExport";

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
const pct = (a: number, b: number) => (a ? (((b - a) / a) * 100).toFixed(1) + "%" : b ? "new" : "0%");

function yesterdayIst(): string {
  const d = new Date(Date.now() + 5.5 * 3600_000 - 86_400_000);
  return d.toISOString().slice(0, 10);
}

function table(rows: [string, string, string?, string?][], head: string[]): string {
  const th = head.map((h) => `<th style="text-align:left;padding:6px 10px;background:#eef2ff;border:1px solid #e5e7eb">${esc(h)}</th>`).join("");
  const tr = rows
    .map((r) => `<tr>${r.filter((c) => c !== undefined).map((c) => `<td style="padding:6px 10px;border:1px solid #e5e7eb">${esc(String(c))}</td>`).join("")}</tr>`)
    .join("");
  return `<table style="border-collapse:collapse;font-size:13px;margin:8px 0">${th ? `<tr>${th}</tr>` : ""}${tr}</table>`;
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

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!guard(req, res, checkSessionOrInternal)) return;

  const { channel, report, endDate: bodyEnd, dryRun } = (req.body || {}) as { channel?: Channel; report?: Report; endDate?: string; dryRun?: boolean };
  if (!channel || !(channel in NAME)) return res.status(400).json({ error: "channel must be flipkart, meesho or shopify" });
  if (report !== "weekly" && report !== "historical") return res.status(400).json({ error: "report must be weekly or historical" });
  const endDate = bodyEnd && /^\d{4}-\d{2}-\d{2}$/.test(bodyEnd) ? bodyEnd : yesterdayIst();
  const name = NAME[channel];
  const to = WEEKLY_MONTHLY_RECIPIENTS.join(",");

  try {
    let wb: XLSX.WorkBook, filename: string, subject: string, body: string;
    let keep: string[] | null = null;

    if (report === "weekly") {
      const { thisWeek, lastWeek } = meeshoWeeklyWindows(endDate);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let built: any;
      if (channel === "flipkart") {
        const { buildFlipkartWeeklySalesWorkbook } = await import("@/lib/flipkartWeeklySalesExport");
        built = await buildFlipkartWeeklySalesWorkbook({ thisWeek, lastWeek });
      } else if (channel === "meesho") {
        const { buildMeeshoWeeklySalesWorkbook } = await import("@/lib/meeshoWeeklySalesExport");
        built = await buildMeeshoWeeklySalesWorkbook({ thisWeek, lastWeek });
      } else {
        const { buildShopifyWeeklySalesWorkbook } = await import("@/lib/shopifyWeeklySalesExport");
        built = await buildShopifyWeeklySalesWorkbook({ thisWeek, lastWeek });
      }
      wb = built.wb;
      filename = built.filename;
      subject = `${name} Weekly Sales Report (SKU-wise) — ${dot(thisWeek.start)} to ${dot(thisWeek.end)}`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const totals = (built.periodTotals || []) as any[];
      const L = totals.find((p) => p.start === lastWeek.start), T = totals.find((p) => p.start === thisWeek.start);
      const summary = L && T
        ? table(
            [
              ["Orders (units)", String(L.orders), String(T.orders), pct(L.orders, T.orders)],
              ["Returns", String(L.allReturns), String(T.allReturns), pct(L.allReturns, T.allReturns)],
              ["Total Sales", inr(L.totalSales), inr(T.totalSales), pct(L.totalSales, T.totalSales)],
            ],
            ["", `Last week (${dot(lastWeek.start)} – ${dot(lastWeek.end)})`, `This week (${dot(thisWeek.start)} – ${dot(thisWeek.end)})`, "Change"]
          )
        : "";
      const warn = built.staleDays > 0 && built.dataThrough ? `<p style="color:#b45309">⚠ Orders only reach ${dot(built.dataThrough)}, so this week is short of data.</p>` : "";
      body = `<p>${esc(name)} Weekly Sales Report (SKU-wise), ${built.skuCount ?? ""} SKUs — last week vs this week.</p>${summary}${warn}<p>The full report (every SKU) is attached.</p>`;
    } else {
      if (channel === "flipkart") {
        const { buildFlipkartHistoricalReportWorkbook } = await import("@/lib/flipkartHistoricalReportExport");
        const built = await buildFlipkartHistoricalReportWorkbook({ endDate });
        wb = built.wb;
        filename = built.filename;
        keep = FLIPKART_HISTORICAL_EMAIL_SHEETS;
        body = `<p>Flipkart Historical 7/30 Days Analysis Report ending ${dot(endDate)} — ${built.skuCount} SKUs across ${built.pairCount} campaign × SKU rows.</p>` +
          (built.missingSources?.length ? `<p style="color:#b45309">Not uploaded for this window: ${esc(built.missingSources.join(", "))}.</p>` : "") +
          (built.staleDays > 0 ? `<p style="color:#b45309">⚠ The newest uploaded row is from ${dot(String(built.dataThrough))}; the last ${built.staleDays} day(s) are empty.</p>` : "") +
          `<p>The full report is attached.</p>`;
      } else {
        const { buildChannelHistoricalReportWorkbook } = await import("@/lib/channelHistoricalReportExport");
        const built = await buildChannelHistoricalReportWorkbook({ channel, endDate });
        wb = built.wb;
        filename = built.filename;
        const t30 = built.totals30, t7 = built.totals7;
        const rows: [string, string, string][] = [
          ["Units", String(t30.units), String(t7.units)],
          ["Returns", String(t30.returns), String(t7.returns)],
          ["Sales", inr(t30.sales), inr(t7.sales)],
          ...(channel === "meesho" ? ([["Ad Spend+Tax", inr(t30.spendTax), inr(t7.spendTax)]] as [string, string, string][]) : []),
        ];
        body = `<p>${esc(name)} Historical 7/30 Days Analysis Report ending ${dot(endDate)} — ${built.skuCount} SKUs.</p>` +
          table(rows, ["", `Last 30 days (${dot(built.win30.start)} – ${dot(built.win30.end)})`, `Last 7 days (${dot(built.win7.start)} – ${dot(built.win7.end)})`]) +
          (built.topWorstAcos.length
            ? `<p><b>Highest ACOS (30 days, spend over ₹500):</b></p>` + table(built.topWorstAcos.map((r) => [r.name, inr(r.spendTax), (r.acos * 100).toFixed(1) + "%"]), ["Product", "Spend+Tax", "ACOS"])
            : "") +
          (built.staleDays > 0 && built.dataThrough ? `<p style="color:#b45309">⚠ Orders only reach ${dot(built.dataThrough)}.</p>` : "") +
          `<p>The full report is attached.</p>`;
      }
      subject = `${name} Historical 7/30 Days Analysis Report — ending ${dot(endDate)}`;
    }

    const { buf, dropped } = slimToFit(wb, keep);
    if (Math.ceil(buf.length / 3) * 4 > MAX_ATTACHMENT_BASE64_BYTES) {
      return res.status(413).json({ error: `The ${name} report is ${(buf.length / 1048576).toFixed(1)} MB, too big to email. Download it instead.` });
    }
    if (dropped.length) body += `<p style="color:#6b7280;font-size:12px">To fit in an email, the attachment leaves out the raw upload sheets (${esc(dropped.join(", "))}); Download on the dashboard has them.</p>`;

    // Local testing only: return the workbook and email body instead of sending.
    if (dryRun && process.env.NODE_ENV !== "production") {
      return res.status(200).json({ dryRun: true, to, filename, subject, html: body, dropped, xlsxBase64: buf.toString("base64") });
    }
    const r = await internalFetch(`${internalOrigin()}/api/send-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "custom",
        to,
        subject,
        data: { html: `<div style="font-family:Arial,sans-serif;color:#111827">${body}</div>`, channel },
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
