// Weekly / Monthly Sales Report for one marketplace (Amazon, Flipkart, Meesho, Website) — one format
// for all four (channelSalesReportExport.ts). Used by each Download page's "Weekly & Monthly Sales
// Report" card. Separate from every automated email: no cron calls this route, and nothing here
// changes the existing weekly report or its schedule.
//
// POST { channel, period: "weekly"|"monthly", endDate?, month?, action, recipients?, resend? }
//   action "download" → { filename, content (base64 xlsx), summary }        — sends nothing
//   action "preview"  → the exact subject, recipients and mail body a send would use — sends nothing
//   action "send"     → mails the SAME workbook. recipients "test" (default) = the two test addresses
//                       only; "team" = the B-ARM account's saved Settings recipients. Recipients are
//                       never taken from the browser.
// Duplicate prevention: a send is refused (409) when email_log already has the same subject going to
// the same recipients in the last 24 hours (sent or queued), unless resend: true is passed after the
// user confirms again on the page.

import type { NextApiRequest, NextApiResponse } from "next";
import * as XLSX from "xlsx-js-style";
import { checkSessionOrInternal, guard } from "@/lib/apiAuth";
import { internalFetch, internalOrigin } from "@/lib/internalFetch";
import { emailSendingPaused, EMAIL_PAUSED_ERROR } from "@/lib/emailPause";
import { supabasePublic } from "@/lib/amazonReportUpload";
import {
  SALES_CHANNELS, TEST_RECIPIENTS, WEEKLY_MONTHLY_RECIPIENTS, reportDataCompleteness, holdNotice, RETURNS_LAG_ALLOWED_DAYS, findDuplicateSend, reportSubject, reportWindows,
  type ReportPeriod, type SalesChannel,
} from "@/lib/channelSalesReportRules";
import { buildChannelSalesWorkbook, channelReportMailHtml } from "@/lib/channelSalesReportExport";
import { loadChannelReportData } from "@/lib/channelSalesReportData";

export const config = { maxDuration: 300 };

const ACCOUNT = "B-ARM";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!guard(req, res, checkSessionOrInternal)) return;

  const body = req.body || {};
  const channel = body.channel as SalesChannel;
  const period = body.period as ReportPeriod;
  const action = body.action === "send" ? "send" : body.action === "preview" ? "preview" : "download";
  if (!SALES_CHANNELS.includes(channel)) return res.status(400).json({ error: "channel must be amazon, flipkart, meesho or website" });
  if (period !== "weekly" && period !== "monthly") return res.status(400).json({ error: "period must be weekly or monthly" });

  try {
    const windows = reportWindows(period, { endDate: body.endDate, month: body.month });
    const data = await loadChannelReportData(channel, windows);
    const built = buildChannelSalesWorkbook({ channel, windows, data, accountName: ACCOUNT });
    const content = (XLSX.write(built.wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer).toString("base64");
    const completeness = reportDataCompleteness(windows, data.dataThrough, data.returnCoverageWarnings, data.orderDays, { returnsLagAllowedDays: RETURNS_LAG_ALLOWED_DAYS[channel] });
    const summary = { windows, current: built.current, previous: built.previous, skuCount: built.skuCount, dataThrough: data.dataThrough, warnings: data.returnCoverageWarnings, completeness };
    if (action === "download") return res.status(200).json({ filename: built.filename, content, ...summary });

    const test = body.recipients !== "team";
    // Weekly / Monthly emails go to Dhanush only, test or not (user, 30 Nov 2026) — never the saved
    // Settings list, which the daily emails use.
    const to: string[] = test ? [...TEST_RECIPIENTS] : [...WEEKLY_MONTHLY_RECIPIENTS], cc: string[] = [];
    const subject = reportSubject(channel, windows, ACCOUNT, test);
    const html = channelReportMailHtml({ channel, windows, built, warnings: data.returnCoverageWarnings, accountName: ACCOUNT, test });
    if (action === "preview") return res.status(200).json({ subject, to, cc, html, filename: built.filename, ...summary });

    // ── send ── never with incomplete data unless the user confirms it explicitly
    if (!completeness.complete && body.sendIncomplete !== true) {
      // HOLD the report and notify the recipient (Dhanush) — at most once a day per report.
      const notice = holdNotice(subject.replace(/^\[TEST\] /, ""), completeness.reasons);
      let notified = false;
      if (!emailSendingPaused()) {
        const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
        const { data: prior } = await supabasePublic.from("email_log").select("subject,to_addr,cc_addr,status,created_at").eq("subject", notice.subject).gte("created_at", since);
        if (!findDuplicateSend(prior || [], { subject: notice.subject, to: WEEKLY_MONTHLY_RECIPIENTS })) {
          const r = await internalFetch(`${internalOrigin()}/api/send-email`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "custom", to: WEEKLY_MONTHLY_RECIPIENTS.join(","), subject: notice.subject, data: { html: notice.html, channel } }),
          });
          notified = r.ok;
        }
      }
      return res.status(409).json({ incomplete: true, held: true, notified, reasons: completeness.reasons, subject, to, error: `Data is not complete — the report is held, nothing was sent${notified ? " (a hold notice went to " + WEEKLY_MONTHLY_RECIPIENTS.join(", ") + ")" : ""}: ${completeness.reasons.join("; ")}.` });
    }
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const { data: log, error: logErr } = await supabasePublic.from("email_log")
      .select("subject,to_addr,cc_addr,status,created_at").eq("subject", subject).gte("created_at", since);
    if (logErr) return res.status(500).json({ error: `Could not check for an earlier send (email_log): ${logErr.message} — nothing was sent` });
    const dup = findDuplicateSend(log || [], { subject, to, cc });
    if (dup && body.resend !== true) {
      return res.status(409).json({ duplicate: true, sentAt: dup.created_at, subject, to, error: `This report already went to the same recipients at ${dup.created_at} — nothing was sent. Confirm to send it again.` });
    }
    if (emailSendingPaused()) return res.status(503).json({ paused: true, error: EMAIL_PAUSED_ERROR });

    const r = await internalFetch(`${internalOrigin()}/api/send-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "custom", to: to.join(","), cc: cc.length ? cc.join(",") : undefined, subject,
        data: { html, channel }, attachments: [{ filename: built.filename, content, encoding: "base64" }],
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ emailed: false, error: j?.error || `send-email ${r.status}`, subject, to });
    return res.status(200).json({ emailed: true, subject, to, cc, filename: built.filename, ...summary });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
