// LOCAL TEST ONLY (404 in production). Regenerates the Amazon figures of the Weekly, Monthly, Overview
// and Historical reports for given Friday–Thursday weeks — optionally on CORRECTED source data held
// in memory (devSourceOverlay.ts; the database is only read) — and returns them per SKU so they can
// be compared with the seller-panel raw files.
//
// POST { weeks: [{start,end}], overlayFile?: string }

import type { NextApiRequest, NextApiResponse } from "next";
import fs from "node:fs";
import * as XLSX from "xlsx-js-style";
import { checkSessionOrInternal, guard } from "@/lib/apiAuth";
import { setSourceOverlay } from "@/lib/devSourceOverlay";

export const config = { maxDuration: 300 };

const dot = (iso: string) => iso.split("-").reverse().join(".");

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (process.env.NODE_ENV === "production") return res.status(404).end();
  if (req.method !== "POST") return res.status(405).end();
  if (!guard(req, res, checkSessionOrInternal)) return;
  const { weeks, overlayFile } = req.body as { weeks: { start: string; end: string }[]; overlayFile?: string };
  try {
    setSourceOverlay(overlayFile ? JSON.parse(fs.readFileSync(overlayFile, "utf8")) : null);
    const { loadAmazonSkuPeriodData } = await import("@/lib/amazonSkuPeriodData");
    const { loadChannelReportData } = await import("@/lib/channelSalesReportData");
    const { fetchAmazonSummary } = await import("@/lib/channelSummary");
    const { buildHistoricalAnalysisReportWorkbook } = await import("@/lib/historicalAnalysisReportExport");

    const periods = weeks.map((w) => ({ label: `${dot(w.start)}-${dot(w.end)}`, start: w.start, end: w.end }));
    // Weekly Sales Report = loadAmazonSkuPeriodData over the two weeks (weeklySalesExport.ts buildWeeklySalesWorkbookFromHistorical).
    const weekly = await loadAmazonSkuPeriodData({ periods });
    const perSku = (d: Awaited<ReturnType<typeof loadAmazonSkuPeriodData>>) =>
      Object.fromEntries(d.rows.map((p) => [p.sku, Object.fromEntries(periods.map((pd) => {
        const s = p.periods[pd.label];
        return [pd.label, s ? { units: s.orders, allReturns: s.allReturns, customerReturns: s.returns, price: s.price, gross: s.price * s.orders, net: s.totalSales, visible: d.visibleRows.includes(p) } : null];
      }))]));
    // Monthly Sales Report path (channelSalesReportData.ts) over the same windows — must equal Weekly.
    const monthly = await loadChannelReportData("amazon", { previous: { ...periods[0] }, current: { ...periods[1] } } as never);
    // Overview (channelSummary.ts fetchAmazonSummary) per week.
    const overview = await Promise.all(weeks.map(async (w) => { const s = await fetchAmazonSummary(w.start, w.end); return { week: w, ...s.current }; }));
    // Historical 7/30: its 7-day block ending on each week's Thursday is that week.
    const historical: Record<string, Record<string, { units: number; returns: number }>> = {};
    for (const w of weeks) {
      const built = await buildHistoricalAnalysisReportWorkbook({ endDate: w.end, accountName: "B-ARM" });
      const a = XLSX.utils.sheet_to_json<unknown[]>(built.wb.Sheets["TACOS"], { header: 1 });
      const map: Record<string, { units: number; returns: number }> = {};
      for (const r of a.slice(2)) { const sku = String(r[0] ?? ""); if (!sku || /total/i.test(sku)) continue; map[sku] = { units: Number(r[9]) || 0, returns: Number(r[10]) || 0 }; }
      historical[w.end] = map;
    }
    return res.status(200).json({
      overlay: !!overlayFile, periods,
      weekly: perSku(weekly), monthly: perSku(monthly as never),
      weeklyTotals: weekly.periodTotals, overview, historical,
    });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.stack : String(err) });
  } finally {
    setSourceOverlay(null);
  }
}
