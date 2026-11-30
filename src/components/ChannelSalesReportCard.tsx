"use client";

// "Weekly & Monthly Sales Report" card — the same on the Amazon, Flipkart, Meesho and Website
// Download pages (/api/channel-sales-report). Download saves the workbook; Send first shows a preview
// of the exact mail (subject, recipients, figures), and only "Send now" mails it. Test recipients are
// the default. A repeat of a mail already sent in the last 24 hours needs a second confirmation.

import { useState } from "react";
import { Download, Eye, Loader2, Send } from "lucide-react";
import { useDashboard } from "@/lib/DashboardContext";
import { CHANNEL_LABEL, TEST_RECIPIENTS, reportWindows, type ReportPeriod, type SalesChannel } from "@/lib/channelSalesReportRules";

type Summary = { units: number; orders: number; allReturns: number; netUnits: number; grossSales: number; netSales: number; aov: number | null };
type ApiResult = {
  error?: string; duplicate?: boolean; incomplete?: boolean; sentAt?: string; emailed?: boolean; paused?: boolean;
  completeness?: { complete: boolean; reasons: string[] };
  filename?: string; content?: string; subject?: string; to?: string[]; cc?: string[];
  windows?: { current: { label: string; start: string; end: string }; previous: { label: string }; partialCurrent: boolean };
  current?: Summary; previous?: Summary; skuCount?: number; warnings?: string[];
};

const inr = (n: number) => "₹" + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(n || 0));
const btn = "px-3 py-2 text-xs font-bold rounded-lg flex items-center gap-1.5 border transition-colors disabled:opacity-50";

function saveBase64(filename: string, b64: string) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ChannelSalesReportCard({ channel }: { channel: SalesChannel }) {
  const { endDate } = useDashboard();
  const [period, setPeriod] = useState<ReportPeriod>("weekly");
  const [month, setMonth] = useState(() => reportWindows("monthly").current.start.slice(0, 7));
  const [recipients, setRecipients] = useState<"test" | "team">("test");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [preview, setPreview] = useState<ApiResult | null>(null);
  const [dup, setDup] = useState<ApiResult | null>(null);
  const label = CHANNEL_LABEL[channel];

  const call = async (action: "download" | "preview" | "send", extra: Record<string, unknown> = {}): Promise<ApiResult & { status: number }> => {
    const r = await fetch("/api/channel-sales-report", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel, period, endDate: endDate || undefined, month, action, recipients, ...extra }),
    });
    const j = (await r.json().catch(() => ({}))) as ApiResult;
    return { ...j, status: r.status };
  };

  const run = async (name: string, fn: () => Promise<void>) => {
    setBusy(name); setMsg(null);
    try { await fn(); } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }); } finally { setBusy(null); }
  };

  const download = () => run("download", async () => {
    const j = await call("download");
    if (j.status !== 200 || !j.content || !j.filename) throw new Error(j.error || `Download failed (HTTP ${j.status})`);
    saveBase64(j.filename, j.content);
    setMsg({ ok: true, text: `Downloaded ${j.filename} — ${j.skuCount} products. ${j.windows?.current.label}: net sales ${inr(j.current!.netSales)} (previous ${inr(j.previous!.netSales)}).` });
  });

  const showPreview = (to: "test" | "team" = recipients) => run("preview", async () => {
    setDup(null);
    setRecipients(to);
    const j = await call("preview", { recipients: to });
    if (j.status !== 200) throw new Error(j.error || `Preview failed (HTTP ${j.status})`);
    setPreview(j);
  });

  const send = (resend = false, sendIncomplete = false) => run("send", async () => {
    const j = await call("send", { resend, sendIncomplete });
    if (j.status === 409 && (j.duplicate || j.incomplete)) { setDup(j); return; }
    if (j.status !== 200 || !j.emailed) throw new Error(j.error || `Send failed (HTTP ${j.status})`);
    setPreview(null); setDup(null);
    setMsg({ ok: true, text: `Sent "${j.subject}" to ${j.to?.join(", ")}.` });
  });

  return (
    <div className="glass rounded-2xl border border-border p-6 shadow-sm">
      <h3 className="font-bold text-sm mb-1">{label} Weekly &amp; Monthly Sales Report</h3>
      <p className="text-xs text-muted-foreground mb-4">
        The same format for every marketplace: Executive Dashboard, CEO Decision Center, Growth Summary, Category Breakdown, the
        marketplace&apos;s Sales sheet (every SKU) and Notes. Weekly = the Friday–Thursday week ending the latest completed Thursday (on or before {endDate || "yesterday"}, the date at the top of the dashboard) vs the Friday–Thursday week before;
        Monthly = the chosen calendar month vs the month before. Download and Send use the same workbook.
      </p>

      <div className="flex flex-wrap items-center gap-3 mb-4">
        <div className="inline-flex rounded-lg border border-border overflow-hidden text-xs font-bold" role="group" aria-label="Report period">
          {(["weekly", "monthly"] as const).map((p) => (
            <button key={p} onClick={() => { setPeriod(p); setPreview(null); setDup(null); }}
              className={`px-3 py-1.5 ${period === p ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
              {p === "weekly" ? "Weekly" : "Monthly"}
            </button>
          ))}
        </div>
        {period === "monthly" && (
          <label className="text-xs flex items-center gap-2">Month
            <input id={`csr-month-${channel}`} type="month" value={month} onChange={(e) => { setMonth(e.target.value); setPreview(null); }}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs" />
          </label>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <button onClick={download} disabled={!!busy} className={`${btn} bg-primary text-primary-foreground border-primary`}>
          {busy === "download" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download size={14} />} Download {period === "weekly" ? "Weekly" : "Monthly"} Report
        </button>
        <button onClick={() => showPreview()} disabled={!!busy} className={`${btn} border-indigo-300 text-indigo-700 dark:text-indigo-300`}>
          {busy === "preview" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye size={14} />} Send…
        </button>
      </div>

      {preview && (
        <div className="mt-4 rounded-xl border border-border p-4 text-xs space-y-2">
          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-1.5"><input type="radio" name={`csr-rcpt-${channel}`} checked={recipients === "test"} disabled={!!busy} onChange={() => showPreview("test")} /> Test mail ({TEST_RECIPIENTS.join(", ")})</label>
            <label className="flex items-center gap-1.5"><input type="radio" name={`csr-rcpt-${channel}`} checked={recipients === "team"} disabled={!!busy} onChange={() => showPreview("team")} /> Final mail (no [TEST] mark) — Dhanush only</label>
          </div>
          <p><b>Subject:</b> {preview.subject}</p>
          <p><b>To:</b> {preview.to?.join(", ")}{preview.cc?.length ? <> · <b>Cc:</b> {preview.cc.join(", ")}</> : null}</p>
          <p><b>Attachment:</b> {preview.filename} ({preview.skuCount} products)</p>
          {preview.current && preview.previous && (
            <p><b>{preview.windows?.current.label}:</b> {preview.current.units} units · {preview.current.orders} orders · {preview.current.allReturns} returns · gross {inr(preview.current.grossSales)} · net {inr(preview.current.netSales)} · AOV {preview.current.aov === null ? "n/a" : inr(preview.current.aov)}
              <span className="text-muted-foreground"> (previous: net {inr(preview.previous.netSales)})</span></p>
          )}
          {preview.completeness && (preview.completeness.complete
            ? <p className="text-green-700 dark:text-green-400 font-semibold">✔ Data complete for this period — ready to send.</p>
            : <p className="text-amber-700 dark:text-amber-400 font-semibold">⚠ Data not complete: {preview.completeness.reasons.join("; ")}. Sending needs a second confirmation.</p>)}
          {!!preview.warnings?.length && <ul className="list-disc pl-5 text-amber-800 dark:text-amber-300">{preview.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
          {dup ? (
            <div className="rounded-md bg-amber-50 dark:bg-amber-950 p-2 space-y-2">
              <p className="font-semibold text-amber-900 dark:text-amber-200">{dup.error}</p>
              <button onClick={() => (dup.incomplete ? send(false, true) : send(true, preview.completeness?.complete === false))} disabled={!!busy} className={`${btn} border-amber-400 text-amber-900 dark:text-amber-200`}>
                {busy === "send" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send size={14} />} {dup.incomplete ? "Send anyway with incomplete data" : "Send again anyway"}
              </button>
            </div>
          ) : (
            <button onClick={() => send(false)} disabled={!!busy} className={`${btn} bg-indigo-600 text-white border-indigo-600`}>
              {busy === "send" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send size={14} />} Send now to {recipients === "test" ? "test recipient" : "Dhanush"}
            </button>
          )}
        </div>
      )}

      {msg && <p className={`text-xs mt-3 font-semibold ${msg.ok ? "text-green-700 dark:text-green-400" : "text-red-600 dark:text-red-400"}`}>{msg.text}</p>}
    </div>
  );
}
