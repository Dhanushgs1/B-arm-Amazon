// FC Forecast weekly mail (src/lib/fcWeekly.ts) — B-ARM only.
// Callers:
//   - the daily 9:00 AM IST cron (scheduled-reports.ts, slot B), trigger "cron": on Monday it builds the forecast
//     as of Sunday; when the data checks pass it stores the dated snapshot and mails the complete workbook to the
//     B-ARM Settings recipients. If a check fails it logs "waiting" and the next daily runs retry that week.
//   - the FC Forecast page: { trigger: "manual", noMail?: true } generates (and mails unless noMail) now.
// Needs migration 20261208130000 (fc_forecast_snapshots). Same engine as the page and its download.
//
// POST body (signed server call): { slot: "B", to, cc?, trigger: "cron" }
// POST body (browser session):    { trigger: "manual", noMail?: boolean }

import type { NextApiRequest, NextApiResponse } from "next";
import * as XLSX from "xlsx";
import { supabasePublic } from "@/lib/amazonReportUpload";
import { readEmailSettings } from "@/lib/emailSettingsStore";
import { internalFetch, internalOrigin } from "@/lib/internalFetch";
import { checkSessionOrInternal, guard, isInternalRequest } from "@/lib/apiAuth";
import { emailSendingPaused } from "@/lib/emailPause";
import { fcWeeklyCronEnabled } from "@/lib/fcWeeklySwitch";
import { fetchFcLines, fetchFcMap, fetchFcProductList, fetchFcSourceDates } from "@/lib/fcForecastData";
import { yesterdayIst } from "@/lib/fcForecastRules";
import { buildFcWorkbook } from "@/lib/fcWorkbook";
import { runFcWeekly, FC_SNAPSHOT_BUCKET, FC_SNAPSHOT_TABLE, type FcWeeklyDeps } from "@/lib/fcWeekly";

export const config = { maxDuration: 300 };

const IST_OFFSET_MS = 330 * 60 * 1000;

const fcWeeklyDeps: FcWeeklyDeps = {
  sourceDates: fetchFcSourceDates,
  async loadData(asOf, from) {
    const [lines, map, products, sources] = await Promise.all([fetchFcLines(from, asOf), fetchFcMap(), fetchFcProductList(), fetchFcSourceDates()]);
    return { lines, map, products, sources };
  },
  async snapshotsFor(asOf) {
    const { data, error } = await supabasePublic.from(FC_SNAPSHOT_TABLE).select("status").eq("as_of", asOf);
    if (error) throw new Error(`${FC_SNAPSHOT_TABLE}: ${error.message}`);
    return data ?? [];
  },
  async previousSnapshot(asOf) {
    const { data, error } = await supabasePublic.from(FC_SNAPSHOT_TABLE).select("as_of, forecast")
      .lt("as_of", asOf).in("status", ["sent", "generated"]).not("forecast", "is", null)
      .order("as_of", { ascending: false }).order("created_at", { ascending: false }).limit(1);
    if (error) throw new Error(`${FC_SNAPSHOT_TABLE}: ${error.message}`);
    return data?.[0] ?? null;
  },
  async saveSnapshot(row) {
    const { error } = await supabasePublic.from(FC_SNAPSHOT_TABLE).insert(row);
    if (error) throw new Error(`Saving the FC snapshot failed: ${error.message}`);
  },
  async uploadWorkbook(path, bytes) {
    const { error } = await supabasePublic.storage.from(FC_SNAPSHOT_BUCKET).upload(path, bytes, {
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", upsert: true,
    });
    if (error) throw new Error(`Storing the workbook failed: ${error.message}`);
  },
  buildWorkbook(run, map) {
    const wb = buildFcWorkbook({ result: run.excel, map, modeDiffs: run.diffs, asOf: run.asOf });
    return new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer);
  },
  async sendMail(m) {
    const r = await internalFetch(`${internalOrigin()}/api/send-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "custom", to: m.to, cc: m.cc, subject: m.subject, data: { html: m.html }, attachments: [{ filename: m.filename, content: m.content, encoding: "base64" }] }),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true } : { ok: false, error: j?.error || `send-email ${r.status}` };
  },
  paused: () => emailSendingPaused(),
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!guard(req, res, checkSessionOrInternal)) return;
  const internal = isInternalRequest(req.headers);
  const body = req.body || {};
  // B-ARM only: the FC sheet, its tables and its recipients belong to slot B.
  if (internal && body.slot && body.slot !== "B") return res.status(200).json({ status: "skipped", reason: "FC forecast is B-ARM only" });
  // The scheduled run stays off until FC_WEEKLY_EMAILS_ENABLED is set (src/lib/fcWeeklySwitch.ts): no read, no snapshot, no mail.
  if (internal && !fcWeeklyCronEnabled()) return res.status(200).json({ status: "disabled", reason: "FC weekly emails are switched off (FC_WEEKLY_EMAILS_ENABLED is not set)" });
  const s = await readEmailSettings("B");
  const trigger = internal ? "cron" : "manual";
  const now = new Date();
  const isMonday = new Date(now.getTime() + IST_OFFSET_MS).getUTCDay() === 1;
  const result = await runFcWeekly(fcWeeklyDeps, {
    trigger, yesterday: yesterdayIst(now), isMonday,
    to: (internal ? body.to : s.notifEmail) || undefined, cc: (internal ? body.cc : s.ccEmail) || undefined,
    noMail: !internal && body.noMail === true,
  });
  return res.status(200).json(result);
}
