"use client";

import { useState, type ReactNode } from "react";
import { Download, Loader2, Send } from "lucide-react";

// One Download page report card — title, "Every Monday" badge, description, a Download button and a
// Send button that mails the same workbook (Dhanush only while testing; see send-platform-report.ts).
// Used for the Weekly Sales Report (SKU-wise) and the Historical 7/30 Days report on the Flipkart,
// Meesho and Shopify Download pages, laid out like the Amazon page's own cards.
export function PlatformReportCard(props: {
  title: string;
  description: ReactNode;
  downloadLabel: string;
  disabled?: boolean;
  onDownload: () => Promise<string>;
  sendBody: Record<string, unknown>;
  footer?: ReactNode;
}) {
  const [busy, setBusy] = useState<"download" | "send" | null>(null);
  const [msg, setMsg] = useState<{ text: string; failed: boolean } | null>(null);
  const [sendMsg, setSendMsg] = useState<{ text: string; failed: boolean } | null>(null);

  const download = async () => {
    setBusy("download");
    setMsg(null);
    try {
      setMsg({ text: await props.onDownload(), failed: false });
    } catch (err) {
      setMsg({ text: "Failed: " + (err instanceof Error ? err.message : String(err)), failed: true });
    } finally {
      setBusy(null);
    }
  };

  const send = async () => {
    setBusy("send");
    setSendMsg(null);
    try {
      const r = await fetch("/api/send-platform-report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(props.sendBody),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.error) throw new Error(j.error || "Send failed");
      setSendMsg({ text: `Emailed ${j.filename} to ${j.to}.`, failed: false });
    } catch (err) {
      setSendMsg({ text: "Failed: " + (err instanceof Error ? err.message : String(err)), failed: true });
    } finally {
      setBusy(null);
    }
  };

  const msgClass = (failed: boolean) => `text-xs font-semibold ${failed ? "text-red-600 dark:text-red-400" : ""}`;

  return (
    <div className="glass rounded-2xl border border-border p-6 shadow-sm">
      <h3 className="font-bold text-sm mb-1 flex items-center gap-2">
        {props.title}
        <span className="text-[10px] font-black uppercase tracking-wide text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 rounded-full px-2 py-0.5">
          Every Monday
        </span>
      </h3>
      <div className="text-xs text-muted-foreground mb-4">{props.description}</div>
      <div className="flex flex-wrap gap-2">
        <button
          onClick={download}
          disabled={busy !== null || props.disabled}
          className="px-4 py-2 bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-bold rounded-lg transition-colors flex items-center gap-2 shadow-md disabled:opacity-50"
        >
          {busy === "download" ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Generating…
            </>
          ) : (
            <>
              <Download size={14} /> {props.downloadLabel}
            </>
          )}
        </button>
        <button
          onClick={send}
          disabled={busy !== null || props.disabled}
          title="Emails the same workbook instead of downloading it"
          className="px-4 py-2 bg-white dark:bg-white/10 border border-border hover:border-primary/50 text-foreground text-xs font-bold rounded-lg transition-colors flex items-center gap-2 shadow-sm disabled:opacity-50"
        >
          {busy === "send" ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Sending…
            </>
          ) : (
            <>
              <Send size={14} /> Send
            </>
          )}
        </button>
      </div>
      {props.footer}
      {msg && <p className={`${msgClass(msg.failed)} mt-3`}>{msg.text}</p>}
      {sendMsg && <p className={`${msgClass(sendMsg.failed)} mt-1`}>{sendMsg.text}</p>}
    </div>
  );
}
