"use client";

import { useState, useEffect, useCallback } from "react";
import { useDashboard } from "@/lib/DashboardContext";
import { PlatformReportCard } from "@/components/PlatformReportCard";
import { exportFlipkartHistoricalReport } from "@/lib/flipkartHistoricalReportExport";
import { exportFlipkartWeeklySalesReport } from "@/lib/flipkartWeeklySalesExport";
import { resolveHistoricalEndDate } from "@/lib/historicalEndDate";
import { fetchAllFlipkartReportDataInfo, flipkartUploadedDateRange } from "@/lib/flipkartReportUpload";

// Same two reports as the Amazon Download page — Weekly Sales Report (SKU-wise) and Historical 7/30
// Days Analysis Report — each with Download and Send, built from the files uploaded on
// /dashboard/flipkart/upload.
export default function FlipkartReportsPage() {
  const { endDate: dashboardEndDate } = useDashboard();
  const [range, setRange] = useState<{ min: string | null; max: string | null }>({ min: null, max: null });

  const refreshRange = useCallback(async () => {
    const info = await fetchAllFlipkartReportDataInfo();
    setRange(flipkartUploadedDateRange(info));
  }, []);

  useEffect(() => {
    refreshRange();
  }, [refreshRange]);

  const weeklyDownload = async () => {
    const r = await resolveHistoricalEndDate(dashboardEndDate, "flipkart");
    const res = await exportFlipkartWeeklySalesReport({ endDate: dashboardEndDate ? r.endDate : undefined });
    return (
      (r.note ? r.note + " " : "") + (r.notes.length ? r.notes.join(" ") + " " : "") +
      `Downloaded ${res.filename} (${res.lastWeek.start} to ${res.thisWeek.end}) — ${res.skuCount} SKUs.` +
      (res.hasListings
        ? ""
        : " ⚠ No Listings snapshot uploaded, so Price is 0 and the sales/growth columns are empty — upload the Flipkart listings export and regenerate.") +
      (res.staleDays > 0 && res.dataThrough
        ? ` ⚠ Orders only go up to ${res.dataThrough}, so "this week" covers just ${Math.max(0, 7 - res.staleDays)} of 7 days and every Growth % reads far more negative than reality. Set the end date to ${res.dataThrough}, or upload newer orders.`
        : "")
    );
  };

  const historicalDownload = async () => {
    const r = await resolveHistoricalEndDate(dashboardEndDate, "flipkart");
    const res = await exportFlipkartHistoricalReport({ endDate: r.endDate });
    refreshRange();
    return (
      (r.note ? r.note + " " : "") + (r.notes.length ? r.notes.join(" ") + " " : "") +
      `Downloaded ${res.filename} — ${res.skuCount} SKUs across ${res.pairCount} campaign × SKU rows` +
      (res.wastedSpend30 > 0 ? `, ₹${Math.round(res.wastedSpend30).toLocaleString("en-IN")} spend with zero attributed units` : "") +
      (res.missingSources.length ? `. Not uploaded for this window: ${res.missingSources.join(", ")}.` : ".") +
      (res.staleDays > 0
        ? ` ⚠️ Windows end on ${r.endDate}, but the newest uploaded row is from ${res.dataThrough} — the last ${res.staleDays} day(s) are empty. Upload the newer files, or pick ${res.dataThrough} as the end date.`
        : "")
    );
  };

  return (
    <div className="space-y-8 pb-10">
      <div>
        <h1 className="text-2xl font-bold tracking-tight mb-0.5">Download</h1>
        <p className="text-muted-foreground text-sm">Flipkart · Download and export analytics reports</p>
      </div>

      <PlatformReportCard
        title="Flipkart Weekly Sales Report (SKU-wise)"
        downloadLabel="Download Weekly Report"
        onDownload={weeklyDownload}
        sendBody={{ channel: "flipkart", report: "weekly", endDate: dashboardEndDate || undefined }}
        description={
          <>
            Week-by-week Orders, Returns, Price, Ad Spend and Growth % per SKU, comparing last week vs this week —
            built from the Order report, Returns report, Listings snapshot and FSN report uploaded above. Uses the date
            selected at the top of the dashboard ({dashboardEndDate || "yesterday"}) as the end of &quot;this
            week&quot;. Flipkart&apos;s order export carries no prices, so the sales column is <b>Price × Orders</b>{" "}
            (from the listing price), not realised revenue.
          </>
        }
      />

      <PlatformReportCard
        title="Generate Historical 7/30 Days Analysis Report"
        downloadLabel="Generate & Download"
        disabled={!dashboardEndDate}
        onDownload={historicalDownload}
        sendBody={{ channel: "flipkart", report: "historical", endDate: dashboardEndDate }}
        description={
          <>
            Your Fk Final Report layout (Price, Stock, Ad Spent, Ad Spent with Tax, Orders by Ad spent, Orders, Returns,
            Final Orders, CPC, ACOS, Real Time CPC, Real Time ACOS) from the data uploaded on the Upload page — one row
            per campaign × SKU, plus a per-SKU TACOS sheet and leaderboards. Compares a trailing 30-day window against a
            trailing 7-day one, both ending on the date selected at the top of the dashboard ({dashboardEndDate || "yesterday"}).
          </>
        }
        footer={
          range.min && range.max ? (
            <p className="text-[10px] text-muted-foreground mt-3">
              Uploaded Flipkart data currently covers {range.min} to {range.max}.
            </p>
          ) : null
        }
      />
    </div>
  );
}
