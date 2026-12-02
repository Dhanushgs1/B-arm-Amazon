"use client";

import { useState, useEffect } from "react";
import { useDashboard } from "@/lib/DashboardContext";
import { PlatformReportCard } from "@/components/PlatformReportCard";
import {
  fetchAllMeeshoReportDataInfo,
  MS_REPORT_LABEL,
  type MeeshoUploadReportType,
  type MeeshoReportDataInfo,
} from "@/lib/meeshoReportUpload";
import { exportMeeshoWeeklySalesReport } from "@/lib/meeshoWeeklySalesExport";
import { resolveHistoricalEndDate } from "@/lib/historicalEndDate";
import { exportChannelHistoricalReport } from "@/lib/channelHistoricalReportExport";

// Same two reports as the Amazon Download page — Weekly Sales Report (SKU-wise) and Historical 7/30
// Days Analysis Report — each with Download and Send, built from Meesho's data in Supabase.
export default function MeeshoReportsPage() {
  const { endDate: dashboardEndDate } = useDashboard();
  const [info, setInfo] = useState<Record<MeeshoUploadReportType, MeeshoReportDataInfo> | null>(null);

  useEffect(() => {
    fetchAllMeeshoReportDataInfo().then(setInfo);
  }, []);

  const weeklyDownload = async () => {
    const r = await resolveHistoricalEndDate(dashboardEndDate, "meesho");
    const res = await exportMeeshoWeeklySalesReport({ endDate: dashboardEndDate ? r.endDate : undefined });
    return (
      (r.note ? r.note + " " : "") + (r.notes.length ? r.notes.join(" ") + " " : "") +
      `Downloaded ${res.filename} (${res.lastWeek.start} to ${res.thisWeek.end}) — ${res.skuCount} SKUs.` +
      (res.staleDays > 0 && res.dataThrough
        ? ` ⚠ meesho_barm_ord only goes up to ${res.dataThrough}, so "this week" covers just ${Math.max(0, 7 - res.staleDays)} of 7 days and every Growth % reads more negative than reality. Set the end date to ${res.dataThrough}, or load newer orders.`
        : "")
    );
  };

  const historicalDownload = async () => {
    const r = await resolveHistoricalEndDate(dashboardEndDate, "meesho");
    const res = await exportChannelHistoricalReport({ channel: "meesho", endDate: r.endDate });
    return (
      (r.note ? r.note + " " : "") + (r.notes.length ? r.notes.join(" ") + " " : "") +
      `Downloaded ${res.filename} — ${res.skuCount} SKUs.` +
      (res.staleDays > 0 && res.dataThrough ? ` ⚠ Orders only reach ${res.dataThrough}; the last ${res.staleDays} day(s) are empty.` : "")
    );
  };

  return (
    <div className="space-y-8 pb-10">
      <div>
        <h1 className="text-2xl font-bold tracking-tight mb-0.5">Download</h1>
        <p className="text-muted-foreground text-sm">Meesho · Download and export analytics reports</p>
      </div>

      <PlatformReportCard
        title="Meesho Weekly Sales Report (SKU-wise)"
        downloadLabel="Download Weekly Report"
        onDownload={weeklyDownload}
        sendBody={{ channel: "meesho", report: "weekly", endDate: dashboardEndDate || undefined }}
        description={
          <>
            Same sheets and formulas as the Amazon Weekly Sales Report — Growth Summary, Category Breakdown, Meesho
            Sales (Orders, All Returns, Customer Returns, Total Orders, Price, Total Sales, Growth %), Executive
            Dashboard and CEO Decision Center — comparing last week vs this week. Uses the date selected at the top of
            the dashboard ({dashboardEndDate || "yesterday"}) as the end of &quot;this week&quot;.
          </>
        }
      />

      <PlatformReportCard
        title="Generate Historical 7/30 Days Analysis Report"
        downloadLabel="Generate & Download"
        disabled={!dashboardEndDate}
        onDownload={historicalDownload}
        sendBody={{ channel: "meesho", report: "historical", endDate: dashboardEndDate }}
        description={
          <>
            The Amazon Analysis Report layout (Price, Spend+Tax, Ad Orders, Units, Orders, Returns, Final, Sales, CPC,
            ACOS, TACOS) from Meesho orders, returns and ads — one row per SKU. Compares a trailing 30-day window
            against a trailing 7-day one, both ending on the date selected at the top of the dashboard (
            {dashboardEndDate || "yesterday"}).
          </>
        }
        footer={
          <div className="text-xs text-muted-foreground mt-3">
            {info
              ? (Object.keys(info) as MeeshoUploadReportType[]).map((t) => (
                  <p key={t}>
                    {MS_REPORT_LABEL[t]}:{" "}
                    {info[t].error
                      ? `couldn't check — ${info[t].error}`
                      : info[t].minDate
                      ? `${info[t].minDate} to ${info[t].maxDate} (${info[t].rowCount.toLocaleString("en-IN")} rows)`
                      : "no data yet"}
                  </p>
                ))
              : "Checking what's on file…"}
          </div>
        }
      />
    </div>
  );
}
