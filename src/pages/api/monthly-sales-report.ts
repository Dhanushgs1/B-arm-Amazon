// Monthly sales email (B-ARM) — replaces the old placeholder "Monthly Performance Report", which
// mailed a fixed "not wired up yet" note on the 1st. Called daily by the cron (scheduled-reports.ts)
// when the account's "Monthly summary" setting is on; this route decides whether today is the day:
// from the 3rd of the next month, once Amazon, Flipkart, Meesho and Website data all reach the
// month's last day (after the 10th it goes regardless, naming the gaps) — and only once per month
// (email_log). One mail: a per-marketplace summary table plus each marketplace's Monthly Sales Report
// (channelSalesReportExport.ts, the same workbook the Download pages give).
//
// POST (signed server calls only) { to, cc?, today?, dryRun? } — dryRun returns the decision, subject,
// recipients and mail body without sending.

import type { NextApiRequest, NextApiResponse } from "next";
import * as XLSX from "xlsx-js-style";
import { checkInternal, guard } from "@/lib/apiAuth";
import { internalFetch, internalOrigin } from "@/lib/internalFetch";
import { emailSendingPaused, EMAIL_PAUSED_ERROR } from "@/lib/emailPause";
import { supabasePublic } from "@/lib/amazonReportUpload";
import {
  CHANNEL_LABEL, SALES_CHANNELS, change, findDuplicateSend, istToday, monthlyMailDecision, reportWindows,
  type SalesChannel, WEEKLY_MONTHLY_RECIPIENTS, reportDataCompleteness, holdNotice, RETURNS_LAG_ALLOWED_DAYS,
} from "@/lib/channelSalesReportRules";
import { buildChannelSalesWorkbook, type BuiltChannelReport } from "@/lib/channelSalesReportExport";
import { loadChannelReportData } from "@/lib/channelSalesReportData";

export const config = { maxDuration: 300 };
const ACCOUNT = "B-ARM";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const money = (n: number) => "₹" + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(n));
const pct = (v: number | null) => (v === null ? "—" : `${v >= 0 ? "▲" : "▼"} ${Math.abs(v * 100).toFixed(1)}%`);

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!guard(req, res, checkInternal)) return;
  const body = req.body || {};
  // B-ARM monthly email: Dhanush only (user, 30 Nov 2026), whatever the caller passes.
  const to: string[] = [...WEEKLY_MONTHLY_RECIPIENTS];
  const cc: string[] = [];
  const today = /^\d{4}-\d{2}-\d{2}$/.test(body.today || "") ? body.today : istToday();

  try {
    const windows = reportWindows("monthly", { today });
    const built: Partial<Record<SalesChannel, BuiltChannelReport & { warnings: string[]; dataThrough: string | null; completeness: { complete: boolean; reasons: string[] } }>> = {};
    const errors: string[] = [];
    for (const ch of SALES_CHANNELS) {
      try {
        const data = await loadChannelReportData(ch, windows);
        built[ch] = { ...buildChannelSalesWorkbook({ channel: ch, windows, data, accountName: ACCOUNT }), warnings: data.returnCoverageWarnings, dataThrough: data.dataThrough,
          completeness: reportDataCompleteness(windows, data.dataThrough, data.returnCoverageWarnings, data.orderDays, { returnsLagAllowedDays: RETURNS_LAG_ALLOWED_DAYS[ch] }) };
      } catch (e) {
        errors.push(`${CHANNEL_LABEL[ch]}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Complete = this month AND the month before, every marketplace (a marketplace that failed to build is not complete).
    const decision = monthlyMailDecision(today, Object.fromEntries(SALES_CHANNELS.map((c) => [c, built[c]?.completeness.complete === true])));
    const subject = `${ACCOUNT} Monthly Sales Report — ${windows.current.label}`;
    const reasons = Object.fromEntries(SALES_CHANNELS.map((c) => [c, built[c] ? built[c]!.completeness.reasons : [`could not be built: ${errors.find((e) => e.startsWith(CHANNEL_LABEL[c])) || "error"}`]]));
    if (decision.action === "hold") {
      // Never send incomplete data: hold, and tell the recipient once per month.
      const notice = holdNotice(subject, reasons);
      if (body.dryRun === true) return res.status(200).json({ emailed: false, held: true, dryRun: true, decision, notice, reasons });
      const { data: prior } = await supabasePublic.from("email_log").select("subject,to_addr,cc_addr,status,created_at").eq("subject", notice.subject);
      if (findDuplicateSend(prior || [], { subject: notice.subject, to }, new Date(), 24 * 62)) return res.status(200).json({ emailed: false, held: true, notified: "already", decision, reasons });
      if (emailSendingPaused()) return res.status(503).json({ paused: true, held: true, error: EMAIL_PAUSED_ERROR });
      const r = await internalFetch(`${internalOrigin()}/api/send-email`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "custom", to: to.join(","), subject: notice.subject, data: { html: notice.html, channel: "all" } }),
      });
      return res.status(200).json({ emailed: false, held: true, notified: r.ok, decision, reasons });
    }
    if (decision.action !== "send") return res.status(200).json({ emailed: false, decision, month: windows.current.label, errors, reasons });

    const rows = SALES_CHANNELS.map((c) => {
      const b = built[c];
      if (!b) return `<tr><td style="padding:6px 10px;border:1px solid #e5e7eb;font-weight:600">${CHANNEL_LABEL[c]}</td><td colspan="6" style="padding:6px 10px;border:1px solid #e5e7eb;color:#b91c1c">Could not be built — see below</td></tr>`;
      const td = (v: string, bold = false) => `<td style="padding:6px 10px;border:1px solid #e5e7eb;text-align:right${bold ? ";font-weight:700" : ""}">${v}</td>`;
      return `<tr><td style="padding:6px 10px;border:1px solid #e5e7eb;font-weight:600">${CHANNEL_LABEL[c]}</td>`
        + td(b.current.units.toLocaleString("en-IN")) + td(b.current.orders.toLocaleString("en-IN")) + td(b.current.allReturns.toLocaleString("en-IN"))
        + td(money(b.current.grossSales))
        + td(money(b.current.netSales), true) + td(pct(change(b.previous.netSales, b.current.netSales))) + `</tr>`;
    }).join("");
    const gaps = [
      ...errors,
      ...SALES_CHANNELS.flatMap((c) => (built[c]?.warnings || []).filter((w) => w.startsWith("⚠")).map((w) => `${CHANNEL_LABEL[c]}: ${w}`)),
    ];
    const html = `<div style="font-family:Arial,sans-serif;font-size:13px;color:#111827"><p>Hi team,</p>`
      + `<p>${ACCOUNT} sales for <b>${esc(windows.current.label)}</b> (vs ${esc(windows.previous.label)}). Each marketplace's Monthly Sales Report is attached — the same workbook as its Download page.</p>`
      + `<table style="border-collapse:collapse;margin:10px 0"><tr style="background:#eef2ff">${["Marketplace", "Units", "Orders", "Returns", "Gross sales", "Net sales", `vs ${esc(windows.previous.label)}`].map((h) => `<th style="padding:6px 10px;border:1px solid #e5e7eb">${h}</th>`).join("")}</tr>${rows}</table>`
      + (gaps.length ? `<p style="font-weight:700">Data coverage</p><ul style="color:#92400e">${gaps.map((g) => `<li>${esc(g)}</li>`).join("")}</ul>` : "")
      + `<p style="color:#6b7280;font-size:12px">Gross = before returns, Net = after returns. How each figure is worked out is on each workbook's Notes sheet.</p></div>`;
    const attachments = SALES_CHANNELS.filter((c) => built[c]).map((c) => ({
      filename: built[c]!.filename,
      content: (XLSX.write(built[c]!.wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer).toString("base64"),
      encoding: "base64",
    }));
    if (body.dryRun === true) return res.status(200).json({ emailed: false, dryRun: true, decision, subject, to, cc, html, attachments: attachments.map((a) => a.filename) });

    const { data: log, error: logErr } = await supabasePublic.from("email_log").select("subject,to_addr,cc_addr,status,created_at").eq("subject", subject);
    if (logErr) return res.status(500).json({ error: `email_log check failed: ${logErr.message} — nothing was sent` });
    // Once per month: any earlier send of this month's mail to the same people, however long ago.
    if (findDuplicateSend(log || [], { subject, to, cc }, new Date(), 24 * 62)) return res.status(200).json({ emailed: false, skipped: `already sent for ${windows.current.label}` });
    if (emailSendingPaused()) return res.status(503).json({ paused: true, error: EMAIL_PAUSED_ERROR });

    const r = await internalFetch(`${internalOrigin()}/api/send-email`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "custom", to: to.join(","), cc: cc.length ? cc.join(",") : undefined, subject, data: { html, channel: "all" }, attachments }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ emailed: false, error: j?.error || `send-email ${r.status}` });
    return res.status(200).json({ emailed: true, subject, to, cc, attachments: attachments.map((a) => a.filename), decision });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
