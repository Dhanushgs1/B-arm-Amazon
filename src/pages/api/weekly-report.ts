// Weekly report: compares this week vs last week (WoW) across sales, units,
// ad spend/sales, ROAS and returns, plus per-product Top Gainers / Top Decliners.
// Emails via the "weeklyReport" template. Used by the Settings button and cron.
//
// POST body: { slot?, amazon_account_id, workspace_id, to, currency?, endDate?, send? }
// endDate: last day of "this week" (default: yesterday).

import type { NextApiRequest, NextApiResponse } from "next";
import { buildWeeklySalesWorkbookFromHistorical } from "@/lib/weeklySalesExport";
import { fetchAllRows } from "@/lib/historicalAnalysisReportExport";
import { spCampaignDays, isSplitCoveredCampaignRow } from "@/lib/amazonSpendRules";
import { amazonAdRowsForReports } from "@/lib/amazonAdSourceRules";
import { weekAdKpis, roasOf, productMapForPeriod } from "@/lib/weeklyEmailKpis";
import { overallAcos, tacos as tacosRule, ratioText, type Ratio } from "@/lib/acosTacosRules";
import { internalFetch, internalOrigin } from "@/lib/internalFetch";
import { checkSessionOrInternal, guard, isInternalRequest } from "@/lib/apiAuth";
import { readEmailSettings } from "@/lib/emailSettingsStore";
import * as XLSX from "xlsx-js-style";
import { istToday } from "@/lib/amazonOrderTimeRules";
import { WEEKLY_MONTHLY_RECIPIENTS, WEEKLY_HISTORICAL_REPORT_RECIPIENTS, latestCompletedThursday, reportDataCompleteness, holdNotice, RETURNS_LAG_ALLOWED_DAYS, dot as dotIso } from "@/lib/channelSalesReportRules";
import { loadChannelReportData } from "@/lib/channelSalesReportData";

// See send-email.ts's own config comment — this route's Supabase fetches (MIS orders/returns
// across two weeks, ad-spend tables, the attached workbook) can run long, so it needs the same
// raised Vercel timeout.
export const config = {
  maxDuration: 300,
};

// Every KPI in this email (Total Sales, Units Ordered, Ad Spend, Ad Sales, ROAS, ACOS, Returns) is
// sourced from the app's own synced/uploaded data — the attached Weekly Sales workbook's own totals
// (MIS orders + AM/FBA/SellerFlex returns) and the barm_amazon_sp/sb/sd_campaign ad-spend tables — never from a live
// SellerMate API call. This used to call SellerMate's get_retail_product_performance /
// get_fba_customer_returns for these numbers; that was replaced after confirming (see the
// ppc-dashboard-sellermate-summary-bug finding) that get_retail_product_performance is inflated
// ~1.7-2.2x at the source for this account, and per the seller's own standing instruction that no
// downloadable/emailed report may source figures from a live SellerMate pull.
async function fetchWeeklyAdRows(start: string, end: string) {
  const [spRows, sbRows, sdRows, dailyRows] = await Promise.all([
    fetchAllRows("barm_amazon_sp_advertised_product", (q: any) => q.gte("report_date", start).lte("report_date", end)),
    fetchAllRows("barm_amazon_sb_campaign", (q: any) => q.gte("report_date", start).lte("report_date", end)),
    fetchAllRows("barm_amazon_sd_campaign", (q: any) => q.gte("report_date", start).lte("report_date", end)),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fetchAllRows("barm_daily_am_ads", (q: any) => q.gte("report_date", start).lte("report_date", end)),
  ]);
  // ONE Amazon ad-row source with the Daily Ad Spend and Historical 7/30 reports (9 Dec 2026,
  // amazonAdRowsForReports): the daily combined upload per day (exact re-uploads counted once) with the
  // SB/SD cards, and the SP/SB/SD Upload-page cards only for a day the daily upload lacks.
  const src = amazonAdRowsForReports(spRows, sbRows, sdRows, dailyRows);
  return { spRows: src.spRows, sbRows: src.sbRows, sdRows: src.sdRows };
}

// Week ad KPIs (weekAdKpis in weeklyEmailKpis.ts) sum spend AND sales over every day of the week.
// SP spend is a plain sum of every SP-card row (the seller's rule for every report). An SB/SD
// campaign-day already split per SKU in the SP rows is dropped so its spend isn't counted twice
// (24 Sep 2026); the SP card carries no such split, so in practice every SB/SD card row counts. SB/SD
// sales are kept for split days — split rows carry spend only.
function adKpisForWeek(spRows: any[], sbRows: any[], sdRows: any[], start: string, end: string) {
  const splitDays = spCampaignDays(spRows);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // Since 9 Dec 2026 the SP rows are the daily upload's, whose per-SKU split rows carry the campaign-day's
  // sales as well as its spend — so a split-covered SB/SD card row is dropped whole (spend AND sales),
  // exactly as the Daily Ad Spend and Historical 7/30 reports do; keeping its sales counted them twice.
  const notSplit = (r: Parameters<typeof isSplitCoveredCampaignRow>[0]) => !isSplitCoveredCampaignRow(r, splitDays);
  return weekAdKpis(spRows, sbRows.filter(notSplit), sdRows.filter(notSplit), start, end);
}

// Local Y-M-D (avoid toISOString's UTC shift on an IST server, which would
// slide every window back a day).
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const label = (a: string, b: string) => {
  const f = (s: string) => new Date(s + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  return `${f(a)} – ${f(b)}`;
};
const pctChange = (last: number, now: number) => {
  if (!last) return now > 0 ? 100 : 0;
  return ((now - last) / last) * 100;
};


// Same fixed distribution list as send-ad-spend-email.ts / send-historical-email.ts — used only
// when the caller doesn't pass `to` (the Reports page's own manual "Send" button, which — like
// those two — has no per-account Settings row to read a recipient from). The cron and the Settings
// page's "Send Weekly Report Now" button always pass an explicit `to`/`cc` (Settings' notifEmail/
// ccEmail), so this fallback never overrides either of those.
const DEFAULT_TO = "kaviyapriyabarm@gmail.com";
const DEFAULT_CC = [
  "jayaprakashbarm@gmail.com",
  "dangibbs@b-arm.com",
  "nivetha@b-arm.com",
  "prinesh@b-arm.com",
  "akshaya.v@b-arm.com",
  "ceo@barmenterprises.com",
  "sriram@b-arm.com",
].join(",");

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  // Browser-facing (Reports and Settings buttons) and called by cron: session or signed call.
  if (!guard(req, res, checkSessionOrInternal)) return;

  const { slot = "B", amazon_account_id, workspace_id, to: bodyTo, cc: bodyCc, recipients, currency = "INR", endDate, send = true, accountName = "B-ARM" } = req.body || {};
  if (!amazon_account_id || !workspace_id) return res.status(400).json({ error: "amazon_account_id and workspace_id are required" });
  // Recipients are never taken from a browser request. A signed server call (the cron) passes the
  // saved notifEmail/ccEmail as to/cc; the Settings button asks for recipients:"saved" and gets
  // this slot's saved settings; anything else (the Reports page "Send") gets the fixed list.
  let toBody: string | undefined, ccBody: string | undefined;
  if (isInternalRequest(req.headers)) {
    toBody = bodyTo; ccBody = bodyCc;
  } else if (recipients === "saved") {
    const saved = await readEmailSettings(slot === "A" ? "A" : "B");
    if (!saved.notifEmail) return res.status(400).json({ error: "No alert email saved in Settings" });
    toBody = saved.notifEmail; ccBody = saved.ccEmail || undefined;
  }
  // Fallback applies only when no recipient was resolved above — gating the whole fallback on
  // `to` (not `cc` individually) keeps an intentional "no CC" from being overwritten with DEFAULT_CC.
  // B-ARM's weekly email goes to Dhanush only (user, 30 Nov 2026), from every path (cron, Settings
  // button, Reports button). The Lkn slot (A) keeps its recipients unchanged.
  const barm = slot !== "A";
  const to = barm ? WEEKLY_HISTORICAL_REPORT_RECIPIENTS.join(",") : toBody !== undefined ? toBody : DEFAULT_TO;
  const cc = barm ? undefined : toBody !== undefined ? ccBody : DEFAULT_CC;

  // Windows: this week = [end-6, end]; last week = [end-13, end-7]. Default end = yesterday.
  // Default end = yesterday in IST (the server runs in UTC: before 05:30 IST its local "yesterday" was
  // the day before IST yesterday, so a manual run in the early morning reported a week a day stale).
  let end = endDate as string | undefined;
  // B-ARM's reporting week is Friday–Thursday (user, 30 Nov 2026): by default the latest COMPLETED
  // Friday–Thursday week vs the one before. The schedule (cron) is unchanged.
  if (!end) end = latestCompletedThursday(istToday());
  const endD = new Date(end + "T00:00:00");
  const thisStart = new Date(endD); thisStart.setDate(endD.getDate() - 6);
  const lastEnd = new Date(endD); lastEnd.setDate(endD.getDate() - 7);
  const lastStart = new Date(endD); lastStart.setDate(endD.getDate() - 13);
  const T = { start: iso(thisStart), end }, L = { start: iso(lastStart), end: iso(lastEnd) };

  try {
    // Sales, units and returns are the attached workbook's own figures (same build, same rows), so
    // the email body can never disagree with its attachment: Total Sales is the workbook's net-of-
    // returns Total Sales, Units Ordered its Orders, and Returns shows both its All Returns and its
    // Customer Returns units (AM + FBA + SellerFlex; customer = courier RTO excluded), per the
    // seller's choice — IST days, end date included.
    const built = await buildWeeklySalesWorkbookFromHistorical({ thisWeek: T, lastWeek: L });
    const totalsFor = (w: { start: string; end: string }) => built.periodTotals.find((p) => p.start === w.start && p.end === w.end)!;
    const tTot = totalsFor(T), lTot = totalsFor(L);
    const tMap = productMapForPeriod(built.productPeriods, tTot.label);
    const lMap = productMapForPeriod(built.productPeriods, lTot.label);
    const tSalesTotal = tTot.totalSales, lSalesTotal = lTot.totalSales;
    const tUnitsTotal = tTot.orders, lUnitsTotal = lTot.orders;
    const returnsStr = (t: { allReturns: number; customerReturns: number }) => `${t.allReturns} (${t.customerReturns} customer)`;

    // One fetch spanning both weeks (14 days), split by date below — same "fetch once, filter
    // twice" approach the rest of this file (and historicalAnalysisReportExport.ts) uses.
    const { spRows, sbRows, sdRows } = await fetchWeeklyAdRows(L.start, T.end);
    const tAd = adKpisForWeek(spRows, sbRows, sdRows, T.start, T.end);
    const lAd = adKpisForWeek(spRows, sbRows, sdRows, L.start, L.end);
    const roas = roasOf;
    // Shared rules (acosTacosRules.ts): ad-report spend is already ex-GST; ACOS = Σ spend ÷ Σ ad sales,
    // TACOS = Σ spend ÷ gross sales (below); N/A when there is nothing to divide by.
    const acosR = (a: { spend: number; adSales: number }) => overallAcos(a.spend, a.adSales);
    const ratioDelta = (x: Ratio, y: Ratio) => (x.value == null || y.value == null ? NaN : pctChange(x.value, y.value));
    // TACOS divides by GROSS sales (order value before returns) — the same total the Daily Ad Spend and
    // Historical 7/30 reports divide by; the "Total Sales" line above it stays the workbook's net figure.
    const grossOf = (label: string) => built.productPeriods.reduce((t: number, p: { periods: Record<string, { grossSales?: number } | undefined> }) => t + (Number(p.periods[label]?.grossSales) || 0), 0);
    const tGross = grossOf(tTot.label), lGross = grossOf(lTot.label);
    const lAcos = acosR(lAd), tAcos = acosR(tAd), lTacos = tacosRule(lAd.spend, lGross), tTacos = tacosRule(tAd.spend, tGross);

    const money = (v: number) => (currency === "INR" ? "₹" : "$") + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(v || 0));
    const compare = [
      { label: "Total Sales", lastStr: money(lSalesTotal), thisStr: money(tSalesTotal), deltaPct: pctChange(lSalesTotal, tSalesTotal), goodUp: true },
      { label: "Units Ordered", lastStr: String(lUnitsTotal || 0), thisStr: String(tUnitsTotal || 0), deltaPct: pctChange(lUnitsTotal, tUnitsTotal), goodUp: true },
      { label: "Ad Spend (ex-GST)", lastStr: money(lAd.spend), thisStr: money(tAd.spend), deltaPct: pctChange(lAd.spend, tAd.spend), goodUp: false },
      { label: "Ad Sales", lastStr: money(lAd.adSales), thisStr: money(tAd.adSales), deltaPct: pctChange(lAd.adSales, tAd.adSales), goodUp: true },
      { label: "ROAS", lastStr: roas(lAd).toFixed(2) + "x", thisStr: roas(tAd).toFixed(2) + "x", deltaPct: pctChange(roas(lAd), roas(tAd)), goodUp: true },
      { label: "ACOS", lastStr: ratioText(lAcos), thisStr: ratioText(tAcos), deltaPct: ratioDelta(lAcos, tAcos), goodUp: false },
      { label: "TACOS", lastStr: ratioText(lTacos), thisStr: ratioText(tTacos), deltaPct: ratioDelta(lTacos, tTacos), goodUp: false },
      // Week-over-week % tracks All Returns — the figure Total Orders is reduced by.
      { label: "Returns", lastStr: returnsStr(lTot), thisStr: returnsStr(tTot), deltaPct: pctChange(lTot.allReturns, tTot.allReturns), goodUp: false },
    ];

    // Per-product movers: only products with meaningful sales in either week
    const skus = new Set<string>([...tMap.keys(), ...lMap.keys()]);
    const movers: any[] = [];
    for (const sku of skus) {
      const t = tMap.get(sku), l = lMap.get(sku);
      const thisSales = t?.sales || 0, lastSales = l?.sales || 0;
      if (thisSales < 500 && lastSales < 500) continue; // ignore noise
      movers.push({ name: t?.name || l?.name || sku, this: thisSales, last: lastSales, diff: thisSales - lastSales, deltaPct: pctChange(lastSales, thisSales) });
    }
    const gainers = movers.filter((m) => m.diff > 0).sort((a, b) => b.diff - a.diff).slice(0, 5);
    const losers = movers.filter((m) => m.diff < 0).sort((a, b) => a.diff - b.diff).slice(0, 5);
    // Best Sellers: top 5 by raw sales THIS week, regardless of growth direction — distinct from
    // Gainers/Decliners above, which rank by week-over-week change instead of absolute volume.
    const bestSellers = [...movers].sort((a, b) => b.this - a.this).slice(0, 5);

    // Platform line: only Amazon is connected today — structured as a list so
    // Flipkart/other marketplaces can be appended here once wired up.
    const platforms = [{ name: "Amazon", sales: tSalesTotal || 0 }];

    // Department breakdown, this week AND last week — the workbook's own per-product rows and the
    // department each carries there (Product Master first, categoryMap.ts fallback).
    function aggregateByDept(map: ReturnType<typeof productMapForPeriod>) {
      const agg = new Map<string, { sales: number; units: number }>();
      for (const p of map.values()) {
        const dept = p.category;
        const d = agg.get(dept) || { sales: 0, units: 0 };
        d.sales += p.sales;
        d.units += p.units;
        agg.set(dept, d);
      }
      return agg;
    }
    const deptThis = aggregateByDept(tMap);
    const deptLast = aggregateByDept(lMap);
    const deptNames = new Set<string>([...deptThis.keys(), ...deptLast.keys()]);
    const departments = [...deptNames]
      .map((name) => {
        const t = deptThis.get(name) || { sales: 0, units: 0 };
        const l = deptLast.get(name) || { sales: 0, units: 0 };
        return { name, sales: t.sales, units: t.units, lastSales: l.sales, lastUnits: l.units, deltaPct: pctChange(l.sales, t.sales) };
      })
      .sort((a, b) => b.sales - a.sales);

    const emailData = {
      channel: "Amazon",
      currency, accountName,
      thisLabel: label(T.start, T.end), lastLabel: label(L.start, L.end),
      compare, gainers, losers, bestSellers, platforms, departments,
    };

    // Plain-text version of the two summary lines Barath sir asked for, formatted
    // for copy-pasting straight into a WhatsApp message.
    const waMoney = (v: number) => (currency === "INR" ? "₹" : "$") + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(v || 0));
    const whatsappText = [
      `📈 *Weekly Performance Report* — ${accountName}`,
      `${emailData.thisLabel} vs ${emailData.lastLabel}`,
      "",
      `🛒 *Platform Sales:* ${platforms.map((p) => `${p.name} ${waMoney(p.sales)}`).join(" · ")} → *Total ${waMoney(tSalesTotal || 0)}* (${pctChange(lSalesTotal, tSalesTotal) >= 0 ? "▲" : "▼"} ${Math.abs(pctChange(lSalesTotal, tSalesTotal)).toFixed(1)}% WoW)`,
      `🏥 *Department Breakup:* ${departments.map((d) => `${d.name} ${waMoney(d.sales)} (${d.units} units)`).join(" · ")}`,
    ].join("\n");

    // Attach the full per-SKU Amazon Sales Report spanning last week + this week — same L/T
    // window as the WoW comparison above, so the attachment's Growth Summary sheet lines up
    // exactly with the email body. Sourced from uploaded data (barm_amazon_am_orders/returns),
    // not the live API. Best-effort: a failure here must not block the email itself.
    let attachments: any[] | undefined;
    try {
      const buf = XLSX.write(built.wb, { type: "buffer", bookType: "xlsx" });
      attachments = [{ filename: built.filename, content: buf.toString("base64"), encoding: "base64" }];
    } catch (err) {
      console.error("[Marketplace360] Weekly Amazon Sales Report attachment failed:", err);
    }

    let emailResult: any = null;
    // B-ARM: check BOTH weeks are complete before sending; if not, HOLD and notify (user, 30 Nov 2026).
    if (send && to && barm) {
      const w = { period: "weekly" as const, current: { ...T, label: `${dotIso(T.start)}-${dotIso(T.end)}` }, previous: { ...L, label: `${dotIso(L.start)}-${dotIso(L.end)}` }, partialCurrent: T.end >= istToday() };
      const chk = await loadChannelReportData("amazon", w);
      const completeness = reportDataCompleteness(w, chk.dataThrough, chk.returnCoverageWarnings, chk.orderDays, { returnsLagAllowedDays: RETURNS_LAG_ALLOWED_DAYS.amazon });
      if (!completeness.complete) {
        const notice = holdNotice(`B-ARM Amazon Weekly Sales Report — ${dotIso(T.start)} to ${dotIso(T.end)}`, completeness.reasons);
        const r = await internalFetch(`${internalOrigin()}/api/send-email`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "custom", to: WEEKLY_MONTHLY_RECIPIENTS.join(","), subject: notice.subject, data: { html: notice.html, channel: "amazon" } }),
        });
        return res.status(200).json({ thisWeek: T, lastWeek: L, whatsappText, emailed: false, held: true, notified: r.ok, reasons: completeness.reasons });
      }
    }
    if (send && to) {
      const r = await internalFetch(`${internalOrigin()}/api/send-email`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "weeklyReport", to, cc, subject: `📈 Amazon Weekly Performance Report — ${dotIso(T.start)} to ${dotIso(T.end)}`, data: emailData, attachments }),
      });
      emailResult = await r.json().catch(() => ({}));
      if (!r.ok) emailResult = { error: emailResult?.error || "send-email failed" };
    }

    // Only what the UIs read (Settings shows whatsappText); the report body itself goes out by email.
    return res.status(200).json({ thisWeek: T, lastWeek: L, whatsappText, emailed: !!(send && to), emailResult });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || "weekly-report failed" });
  }
}
