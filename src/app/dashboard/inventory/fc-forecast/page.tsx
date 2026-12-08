"use client";

// FC Forecast — the client's weekly "FC forecast sheet" (min stock per product for B-ARM's own warehouse),
// done the way its HOW TO DO tab says, without the pasting (2026-11-20; rebuilt on src/lib/fcEngine.ts 2026-12-08):
// five channels' self-ship sales → ALL IN ONE → VLOOKUP to SKUID,NAME → PIVOT 3 MONTHS (calendar months) and
// PIVOT 30 days → FORECAST SHEET  B = peak month, C = last 30 days, D = MAX(B,C), E = MAX(ROUND(D×1.5,0),5).
// The same engine builds the xlsx download and passed the 186/186 reconciliation against the 18.11 workbook.

import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { InventoryTabs } from "@/components/InventoryTabs";
import { KPICard } from "@/components/KPICard";
import { QueryErrorState } from "@/components/QueryErrorState";
import { supabasePublic } from "@/lib/amazonReportUpload";
import { FC_KEYS, fetchFcLines, fetchFcMap, fetchFcProductList, fetchFcProductNames, fetchFcSourceDates, saveSkuMappings } from "@/lib/fcForecastData";
import { fcFileName, rangeLabel, staleChannels, sourceCheckNotice, unmappedKpi, yesterdayIst, FC_CHANNELS, FC_CHANNEL_LABEL } from "@/lib/fcForecastRules";
import { CHANNEL_LABEL, NA, runFcEngine, type FcEngineResult, type FcForecastRow, type FcMapRow, type FcUnmappedRow, type LookupMode } from "@/lib/fcEngine";
import { runFcForecast, fcWindows } from "@/lib/fcForecastRun";
import { normalizeSku } from "@/lib/sellerFlexShipments";
import { buildFcWorkbook } from "@/lib/fcWorkbook";
import { uploadSellerFlexCsv } from "@/lib/sellerFlexUpload";
import { Loader2, Upload, Download, Search, CheckCircle2, AlertTriangle } from "lucide-react";

const int = (v: number | null | undefined) => new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(v ?? 0));
const cellNum = (v: number | typeof NA) => (v === NA ? NA : int(v));
const dateLong = (iso: string | null | undefined) =>
  iso ? new Date(iso + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "no data";

type SortKey = "product" | "m0" | "m1" | "m2" | "peak" | "last30" | "max" | "minStock" | "ch_amazon" | "ch_flipkart" | "ch_meesho" | "ch_website" | "ch_sellerflex";
const sortVal = (r: FcForecastRow, k: SortKey): number | string => {
  if (k === "product") return r.product;
  if (k === "m0" || k === "m1" || k === "m2") return r.months[Number(k[1])];
  if (k.startsWith("ch_")) return r.channels[k.slice(3) as keyof FcForecastRow["channels"]];
  const v = r[k as "peak" | "last30" | "max" | "minStock"];
  return v === NA ? -1 : v;
};

export default function FcForecastPage() {
  const qc = useQueryClient();
  const yesterday = yesterdayIst();
  const [asOf, setAsOf] = useState(yesterday);
  const [mode, setMode] = useState<LookupMode>("excel");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "minStock", desc: true });
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // The same windows and run as the weekly job and the download (src/lib/fcForecastRun.ts).
  const { months, last30: l30, from } = fcWindows(asOf);

  const lines = useQuery({
    queryKey: FC_KEYS.lines(from, asOf),
    queryFn: () => fetchFcLines(from, asOf, (d, t) => setProgress([d, t])),
    staleTime: 5 * 60 * 1000,
  });
  const map = useQuery({ queryKey: FC_KEYS.map, queryFn: fetchFcMap });
  const productList = useQuery({ queryKey: FC_KEYS.productList, queryFn: fetchFcProductList });
  const sources = useQuery({ queryKey: FC_KEYS.sources, queryFn: fetchFcSourceDates });
  const productNames = useQuery({ queryKey: FC_KEYS.products, queryFn: () => fetchFcProductNames(map.data ?? []), enabled: !!map.data, staleTime: 10 * 60 * 1000 });

  // Both lookups from the same data: "excel" is what the manual sheet does, "cleaned" is shown beside it.
  const runs = useMemo(() => {
    if (!lines.data || !map.data || !productList.data) return null;
    return runFcForecast({ asOf, lines: lines.data, map: map.data, products: productList.data });
  }, [lines.data, map.data, productList.data, asOf]);
  const result: FcEngineResult | null = runs ? runs[mode] : null;

  const stale = useMemo(() => staleChannels(sources.data ?? [], asOf), [sources.data, asOf]);
  const newestByChannel = useMemo(() => {
    const m = new Map<string, string | null>();
    for (const s of sources.data ?? []) {
      const prev = m.get(s.channel);
      if (prev === undefined || (s.max_day && (!prev || s.max_day > prev))) m.set(s.channel, s.max_day ?? prev ?? null);
    }
    return m;
  }, [sources.data]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = (result?.forecast ?? []).filter((r) => !q || r.product.toLowerCase().includes(q));
    const { key, desc } = sort;
    return [...list].sort((x, y) => {
      const a = sortVal(x, key), c = sortVal(y, key);
      const d = typeof a === "string" ? a.localeCompare(String(c)) : a - (c as number);
      return (desc ? -d : d) || x.product.localeCompare(y.product);
    });
  }, [result, search, sort]);

  const loading = lines.isLoading || map.isLoading || productList.isLoading;
  const failed = lines.error ?? map.error ?? productList.error;
  const totalMin = (result?.forecast ?? []).reduce((a, r) => a + (r.minStock === NA ? 0 : r.minStock), 0);
  const naRows = (result?.allInOne3m ?? []).filter((r) => r.name === NA);
  const umKpi = unmappedKpi(result?.unmapped, !!failed);
  const sourceNotice = sourceCheckNotice(sources.isError, stale);
  const changed = runs ? [...new Set(runs.diffs.filter((d) => d.field === "minStock" || d.field === "missing").map((d) => d.product))] : [];

  const refreshAll = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["fc_sales_lines"] }),
      qc.invalidateQueries({ queryKey: FC_KEYS.map }),
      qc.invalidateQueries({ queryKey: FC_KEYS.productList }),
      qc.invalidateQueries({ queryKey: FC_KEYS.sources }),
      qc.invalidateQueries({ queryKey: FC_KEYS.products }),
    ]);
  };

  const download = async () => {
    if (!result || !map.data || !runs) return;
    const XLSX = await import("xlsx");
    XLSX.writeFile(buildFcWorkbook({ result, map: map.data, modeDiffs: runs.diffs, asOf }), fcFileName(asOf));
  };

  const uploadSellerFlex = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await uploadSellerFlexCsv(supabasePublic, file);
      setNote({ ok: true, text: `Seller Flex: ${int(r.saved)} shipments saved (${dateLong(r.minDate)} – ${dateLong(r.maxDate)})${r.skipped ? `, ${r.skipped} rows skipped` : ""}.` });
      await refreshAll();
    } catch (e) {
      setNote({ ok: false, text: e instanceof Error ? e.message : "Upload failed" });
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const sortBy = (key: SortKey) => setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key !== "product" }));
  const th = "px-2.5 py-2.5 text-right whitespace-nowrap cursor-pointer select-none hover:text-foreground";
  const td = "px-2.5 py-2 text-right tabular-nums";
  const arrow = (k: SortKey) => (sort.key === k ? (sort.desc ? " ↓" : " ↑") : "");
  const head = (k: SortKey, label: string, sub?: string, className = th) => (
    <th key={k} className={className} onClick={() => sortBy(k)}>{label}{arrow(k)}{sub && <div className="font-normal normal-case">{sub}</div>}</th>
  );
  const modeBtn = (m: LookupMode, label: string, title: string) => (
    <button key={m} onClick={() => setMode(m)} title={title}
      className={`rounded-md px-2.5 py-1 text-xs font-bold ${mode === m ? "bg-indigo-600 text-white" : "text-muted-foreground hover:text-foreground"}`}>{label}</button>
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight">FC Forecast</h1>
          <p className="mt-1 max-w-4xl text-sm text-muted-foreground">
            The FC forecast sheet, step by step as its HOW TO DO says: self-ship sales of the five channels (no FBA / FBF, cancelled left out) → ALL IN ONE →
            SKUID,NAME → monthly pivot of the last 3 complete months and the last 30 days → minimum stock = MAX(ROUND(MAX(peak month, last 30 days) × 1.5, 0), 5).
          </p>
        </div>
        <InventoryTabs />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-bold">
          As of
          <input id="fc-as-of" type="date" value={asOf} max={yesterday} onChange={(e) => e.target.value && setAsOf(e.target.value)} className="bg-transparent text-xs font-semibold outline-none" />
        </label>
        <div id="fc-lookup-mode" className="flex items-center gap-1 rounded-lg border border-border bg-background p-1">
          <span className="px-1.5 text-[11px] font-bold uppercase text-muted-foreground">SKU lookup</span>
          {modeBtn("excel", "As the Excel sheet", "VLOOKUP exactly as the manual sheet: case-insensitive, first row wins, spaces and hidden characters count")}
          {modeBtn("cleaned", "Cleaned", "Same, after removing hidden characters and leading/trailing spaces from SKUs and names")}
        </div>
        <button onClick={download} disabled={!result} className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-60">
          <Download className="h-3.5 w-3.5" /> Download xlsx
        </button>
        <input ref={fileRef} id="sellerflex-file" type="file" accept=".csv" className="hidden" onChange={(e) => uploadSellerFlex(e.target.files?.[0])} />
        <button
          onClick={() => fileRef.current?.click()}
          disabled={busy}
          title='Amazon Seller Flex "VSNC-CUSTOMER_SHIPMENTS-ALL-<from>-<to>.csv"'
          className="flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-background px-3.5 py-2 text-xs font-bold text-indigo-700 hover:bg-indigo-50 disabled:opacity-60 dark:border-indigo-700 dark:text-indigo-300 dark:hover:bg-indigo-950"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />} Upload Seller Flex shipments CSV
        </button>
        {note && (
          <span className={`flex items-center gap-1.5 text-xs font-semibold ${note.ok ? "text-green-700 dark:text-green-400" : "text-red-700 dark:text-red-400"}`}>
            {note.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}{note.text}
          </span>
        )}
      </div>

      <div id="fc-data-up-to" className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="font-bold text-foreground">Data up to:</span>
        {FC_CHANNELS.map((c) => (
          <span key={c} className={stale.includes(c) ? "font-semibold text-amber-700 dark:text-amber-300" : ""}>
            {FC_CHANNEL_LABEL[c]}: {dateLong(newestByChannel.get(c))}{stale.includes(c) ? " (before the as-of date)" : ""}
          </span>
        ))}
      </div>

      {sourceNotice && (
        <div role="alert" id="fc-stale-warning" className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs font-semibold text-amber-900 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{sourceNotice}</span>
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-16 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Reading sales {progress ? `(${progress[0]} of ${progress[1]} months)` : ""}…
        </div>
      ) : failed ? (
        <QueryErrorState message={`The FC forecast couldn't load: ${(failed as Error)?.message ?? "unknown error"}`} onRetry={() => { lines.refetch(); map.refetch(); productList.refetch(); }} />
      ) : result && runs ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <KPICard title="Products" value={int(result.forecast.length)} subtitle={`Product list${result.forecast.some((r) => r.added) ? ` + ${result.forecast.filter((r) => r.added).length} sold, not in the list (step 7)` : ""}`} accent="purple" />
            <KPICard title="Total minimum stock" value={int(totalMin)} subtitle="Units, all products" accent="green" />
            <KPICard title="Last 30 days sold" value={int(result.allInOne30.reduce((a, r) => a + r.qty, 0))} subtitle={rangeLabel(l30)} accent="blue" />
            <KPICard title="#N/A SKUs" value={umKpi.value} subtitle={`${int(naRows.reduce((a, r) => a + r.qty, 0))} units in the 3 months not in SKUID,NAME`} accent="orange" />
          </div>

          <StagePanel result={result} />

          {changed.length > 0 && (
            <div id="fc-mode-diff" className="rounded-xl border border-sky-300 bg-sky-50 px-3.5 py-2.5 text-xs text-sky-900 dark:border-sky-800 dark:bg-sky-950/50 dark:text-sky-200">
              <b>{changed.length} product{changed.length === 1 ? "" : "s"}</b> get a different minimum stock with the cleaned lookup (hidden characters or spaces in SKUs, or a sold product missing from the list):{" "}
              {changed.slice(0, 8).join(", ")}{changed.length > 8 ? ` and ${changed.length - 8} more` : ""}. The download lists them on the EXCEL VS CLEANED sheet.
            </div>
          )}

          <div className="relative max-w-sm">
            <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search product…" className="w-full rounded-lg border border-border bg-background py-2 pl-9 pr-3 text-sm" />
          </div>

          <div className="glass overflow-x-auto rounded-2xl border border-border">
            <table id="fc-forecast-table" className="w-full text-xs">
              <thead className="bg-muted/60 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
                <tr>
                  {head("product", "Product", undefined, "sticky left-0 z-10 bg-muted px-2.5 py-2.5 text-left cursor-pointer select-none")}
                  {head("m0", result.monthLabels[0], rangeLabel(months[0]))}
                  {head("m1", result.monthLabels[1], rangeLabel(months[1]))}
                  {head("m2", result.monthLabels[2], rangeLabel(months[2]))}
                  {head("peak", "Peak (B)", "highest month")}
                  {head("last30", "Last 30 days (C)", rangeLabel(l30))}
                  {head("max", "Max (D)")}
                  {head("minStock", "Min stock (E)")}
                  {FC_CHANNELS.map((c) => head(`ch_${c}` as SortKey, FC_CHANNEL_LABEL[c], "last 30 days"))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.product} className="border-t border-border hover:bg-muted/40">
                    <td className="sticky left-0 z-10 bg-background px-2.5 py-2 font-semibold">
                      {r.product}{r.added && <span className="ml-1.5 rounded bg-amber-100 px-1 text-[10px] font-bold text-amber-800 dark:bg-amber-950 dark:text-amber-300" title="Sold in the window but not in the product list; added as HOW TO DO step 7 says">new</span>}
                    </td>
                    {r.months.map((m, i) => <td key={i} className={td}>{int(m)}</td>)}
                    <td className={`${td} ${r.peak === NA ? "text-red-600" : ""}`}>{cellNum(r.peak)}</td>
                    <td className={td}>{int(r.last30)}</td>
                    <td className={td}>{cellNum(r.max)}</td>
                    <td className={`${td} font-extrabold text-indigo-700 dark:text-indigo-300`}>{cellNum(r.minStock)}</td>
                    {FC_CHANNELS.map((c) => <td key={c} className={td}>{int(r.channels[c as keyof FcForecastRow["channels"]])}</td>)}
                  </tr>
                ))}
                {!rows.length && (
                  <tr><td colSpan={13} className="px-3 py-10 text-center text-muted-foreground">No products match.</td></tr>
                )}
              </tbody>
            </table>
          </div>

          <UnmappedPanel items={result.unmapped} cleaned={runs.cleaned} mode={mode} names={productNames.data ?? []} onSaved={refreshAll}
            preview={(extra) => runFcEngine({ lines: lines.data ?? [], map: [...(map.data ?? []), ...extra], products: productList.data ?? [], months, last30: l30, mode: "excel", addMissingProducts: true })}
            base={runs.excel} />

          <WeeklyPanel />
        </>
      ) : null}
    </div>
  );
}

/** HOW TO DO steps 1–2 as numbers: what went into ALL IN ONE per channel, and what found no product. */
function StagePanel({ result }: { result: FcEngineResult }) {
  const tot = (k: "lines3m" | "qty3m" | "lines30" | "qty30") => result.channels.reduce((a, c) => a + c[k], 0);
  const na = (rows: FcEngineResult["allInOne3m"]) => rows.filter((r) => r.name === NA);
  const c = "px-2.5 py-1.5 text-right tabular-nums";
  return (
    <details id="fc-stages" className="glass rounded-2xl border border-border p-4">
      <summary className="cursor-pointer text-sm font-extrabold">
        Sales read for this forecast <span className="font-normal text-muted-foreground">— {int(tot("lines3m"))} order lines in {result.monthLabels.join(", ")}; {int(tot("lines30"))} in the last 30 days</span>
      </summary>
      <table className="mt-3 w-full max-w-3xl text-xs">
        <thead className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
          <tr><th className="px-2.5 py-1.5 text-left">Channel (ALL IN ONE label)</th><th className={c}>Lines, 3 months</th><th className={c}>Units, 3 months</th><th className={c}>Lines, 30 days</th><th className={c}>Units, 30 days</th></tr>
        </thead>
        <tbody>
          {result.channels.map((x) => (
            <tr key={x.channel} className="border-t border-border">
              <td className="px-2.5 py-1.5">{FC_CHANNEL_LABEL[x.channel]} <span className="text-muted-foreground">({CHANNEL_LABEL[x.channel]})</span></td>
              <td className={c}>{int(x.lines3m)}</td><td className={c}>{int(x.qty3m)}</td><td className={c}>{int(x.lines30)}</td><td className={c}>{int(x.qty30)}</td>
            </tr>
          ))}
          <tr className="border-t border-border font-bold"><td className="px-2.5 py-1.5">Total</td><td className={c}>{int(tot("lines3m"))}</td><td className={c}>{int(tot("qty3m"))}</td><td className={c}>{int(tot("lines30"))}</td><td className={c}>{int(tot("qty30"))}</td></tr>
          <tr className="border-t border-border text-red-700 dark:text-red-400"><td className="px-2.5 py-1.5">#N/A (SKU not in SKUID,NAME)</td>
            <td className={c}>{int(na(result.allInOne3m).length)}</td><td className={c}>{int(na(result.allInOne3m).reduce((a, r) => a + r.qty, 0))}</td>
            <td className={c}>{int(na(result.allInOne30).length)}</td><td className={c}>{int(na(result.allInOne30).reduce((a, r) => a + r.qty, 0))}</td></tr>
        </tbody>
      </table>
    </details>
  );
}


type Proposal = { sku: string; channel: string; qty: number; product: string };

/**
 * #N/A SKUs → SKUID,NAME. Nothing is written while choosing: "Review" shows every proposed mapping with its effect on
 * minimum stock (the engine re-run with the proposals), and only "Approve and save" writes them to fc_sku_product_map,
 * all together. A SKU that already has a mapping is never overwritten from here.
 */
function UnmappedPanel({ items, cleaned, mode, names, onSaved, preview, base }: {
  items: FcUnmappedRow[]; cleaned: FcEngineResult; mode: LookupMode; names: string[]; onSaved: () => Promise<void>;
  preview: (extra: FcMapRow[]) => FcEngineResult; base: FcEngineResult;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [review, setReview] = useState<Proposal[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const known = useMemo(() => new Set(names.map((n) => n.toLowerCase())), [names]);
  const cleanedName = (u: FcUnmappedRow) => {
    if (mode === "cleaned") return null;
    const r = cleaned.allInOne3m.find((x) => x.sku === u.sku && x.channel === u.channel) ?? cleaned.allInOne30.find((x) => x.sku === u.sku && x.channel === u.channel);
    return r && r.name !== NA ? r.name : null;
  };
  const keyOf = (u: FcUnmappedRow) => `${u.sku}|${u.channel}`;
  const proposals: Proposal[] = items.filter((u) => normalizeSku(u.sku) && !cleanedName(u) && (draft[keyOf(u)] ?? "").trim())
    .map((u) => ({ sku: u.sku, channel: u.channel, qty: u.qty, product: draft[keyOf(u)].trim() }));

  // Effect of the proposals on minimum stock (Excel lookup, as the weekly mail uses).
  const impact = useMemo(() => {
    if (!review) return [];
    const after = preview(review.map((p) => ({ sku: normalizeSku(p.sku), product: p.product })));
    const before = new Map(base.forecast.map((r) => [r.product.toLowerCase(), r.minStock]));
    return after.forecast
      .map((r) => ({ product: r.product, before: before.has(r.product.toLowerCase()) ? before.get(r.product.toLowerCase())! : null, after: r.minStock }))
      .filter((r) => r.before !== r.after);
  }, [review, preview, base]);

  const approve = async () => {
    if (!review) return;
    setSaving(true);
    setMsg(null);
    try {
      const n = await saveSkuMappings(review.map((p) => ({ sku: p.sku, product: p.product })));
      setMsg({ ok: true, text: `${n} mapping${n === 1 ? "" : "s"} approved and saved to SKUID,NAME.` });
      setReview(null);
      setDraft({});
      await onSaved();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Save failed" });
    } finally {
      setSaving(false);
    }
  };

  const cell = (v: number | typeof NA | null) => (v === null ? "not listed" : cellNum(v));
  return (
    <div id="fc-unmapped" className="glass rounded-2xl border border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-extrabold">#N/A — SKUs not in SKUID,NAME</h2>
          <p className="text-xs text-muted-foreground">These sales are in no product above (HOW TO DO step 2). Choose a product for each SKU, review the effect on minimum stock, then approve: only approved mappings are saved.</p>
        </div>
        {msg && <span className={`text-xs font-semibold ${msg.ok ? "text-green-700 dark:text-green-400" : "text-red-700 dark:text-red-400"}`}>{msg.text}</span>}
      </div>
      <datalist id="fc-product-names">{names.map((n) => <option key={n} value={n} />)}</datalist>
      {!items.length ? (
        <p className="mt-3 flex items-center gap-1.5 text-xs font-semibold text-green-700 dark:text-green-400"><CheckCircle2 className="h-3.5 w-3.5" /> Every SKU sold in the window is in SKUID,NAME.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
              <tr><th className="px-2 py-2 text-left">SKU</th><th className="px-2 py-2 text-left">Channel</th><th className="px-2 py-2 text-right">Lines</th><th className="px-2 py-2 text-right">Units</th><th className="px-2 py-2 text-left">Title</th><th className="px-2 py-2 text-left">Product</th></tr>
            </thead>
            <tbody>
              {items.map((u) => {
                const key = keyOf(u);
                const hint = cleanedName(u);
                const v = (draft[key] ?? "").trim();
                return (
                  <tr key={key} className="border-t border-border">
                    <td className="px-2 py-2 font-mono font-semibold">{u.sku ? JSON.stringify(u.sku).slice(1, -1) : <i className="font-sans font-normal text-muted-foreground">(blank)</i>}</td>
                    <td className="px-2 py-2">{FC_CHANNEL_LABEL[u.channel] ?? u.channel}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{int(u.lines)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{int(u.qty)}</td>
                    <td className="max-w-xs truncate px-2 py-2 text-muted-foreground" title={u.title ?? ""}>{u.title ?? ""}</td>
                    <td className="px-2 py-2">
                      {!normalizeSku(u.sku) ? (
                        <span className="text-[11px] text-amber-800 dark:text-amber-300">No SKU on these orders — fix the order data at the source; a blank SKU can&apos;t be mapped</span>
                      ) : hint ? (
                        <span className="text-[11px] text-sky-800 dark:text-sky-300" title="The SKU has a hidden character or a space; the saved map can&apos;t hold that spelling">
                          Matches <b>{hint}</b> with the cleaned lookup
                        </span>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <input list="fc-product-names" value={draft[key] ?? ""} disabled={!!review}
                            onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))} placeholder="Product name" className="w-64 rounded-md border border-border bg-background px-2 py-1 text-xs" />
                          {v && !known.has(v.toLowerCase()) && <span className="rounded bg-amber-100 px-1 text-[10px] font-bold text-amber-800 dark:bg-amber-950 dark:text-amber-300">new product</span>}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!review ? (
            <button id="fc-review-mappings" onClick={() => setReview(proposals)} disabled={!proposals.length}
              className="mt-3 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-60">
              Review {proposals.length || ""} mapping{proposals.length === 1 ? "" : "s"}
            </button>
          ) : (
            <div id="fc-mapping-review" className="mt-3 rounded-xl border border-indigo-300 bg-indigo-50/60 p-3 dark:border-indigo-800 dark:bg-indigo-950/40">
              <p className="text-xs font-bold">To be saved in SKUID,NAME ({review.length}):</p>
              <ul className="mt-1 list-disc pl-5 text-xs">
                {review.map((p) => <li key={`${p.sku}|${p.channel}`}><span className="font-mono">{normalizeSku(p.sku)}</span> → <b>{p.product}</b>{!known.has(p.product.toLowerCase()) && " (new product name)"} — {int(p.qty)} units in the window</li>)}
              </ul>
              <p className="mt-2 text-xs font-bold">Effect on minimum stock (Excel lookup):</p>
              {impact.length ? (
                <table className="mt-1 text-xs">
                  <thead className="text-[11px] font-bold uppercase text-muted-foreground"><tr><th className="px-2 py-1 text-left">Product</th><th className="px-2 py-1 text-right">Now</th><th className="px-2 py-1 text-right">After</th></tr></thead>
                  <tbody>{impact.map((r) => <tr key={r.product}><td className="px-2 py-1">{r.product}</td><td className="px-2 py-1 text-right tabular-nums">{cell(r.before)}</td><td className="px-2 py-1 text-right font-bold tabular-nums">{cell(r.after)}</td></tr>)}</tbody>
                </table>
              ) : <p className="text-xs text-muted-foreground">No minimum stock changes (the units stay under the 5-unit floor or the product&apos;s peak).</p>}
              <div className="mt-3 flex gap-2">
                <button id="fc-approve-mappings" onClick={approve} disabled={saving} className="flex items-center gap-1.5 rounded-lg bg-green-700 px-3.5 py-2 text-xs font-bold text-white hover:bg-green-800 disabled:opacity-60">
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Approve and save
                </button>
                <button onClick={() => setReview(null)} disabled={saving} className="rounded-lg border border-border px-3.5 py-2 text-xs font-bold">Back</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type Snapshot = { id: number; as_of: string; trigger: string; status: string; summary: { products?: number; totalMinStock?: number; unmappedSkus?: number }; xlsx_storage_path: string | null; error: string | null; created_at: string };

/** The weekly Monday runs (fc_forecast_snapshots): status, checks outcome and the stored workbook of each week. */
function WeeklyPanel() {
  const snaps = useQuery({
    queryKey: ["fc_forecast_snapshots"],
    queryFn: async () => {
      const { data, error } = await supabasePublic.from("fc_forecast_snapshots")
        .select("id, as_of, trigger, status, summary, xlsx_storage_path, error, created_at").order("created_at", { ascending: false }).limit(10);
      if (error) throw new Error(error.message);
      return (data ?? []) as Snapshot[];
    },
    retry: false,
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const generate = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch("/api/fc-forecast-weekly", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trigger: "manual", noMail: true }) });
      const j = await r.json();
      setMsg(`${j.asOf ?? ""}: ${j.status}${j.reason ? ` — ${j.reason}` : ""}`);
      await snaps.refetch();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  };
  const download = async (s: Snapshot) => {
    if (!s.xlsx_storage_path) return;
    const { data, error } = await supabasePublic.storage.from("fba-forecast-reports").download(s.xlsx_storage_path, { cacheNonce: String(s.id) }, { cache: "no-store" });
    if (error || !data) return setMsg(error?.message ?? "Download failed");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(data);
    a.download = fcFileName(s.as_of);
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <div id="fc-weekly" className="glass rounded-2xl border border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-extrabold">Weekly Monday forecast</h2>
          <p className="text-xs text-muted-foreground">Every Monday 9:00 AM IST: the forecast as of Sunday, checked for complete data, stored with its workbook and mailed to the B-ARM Settings recipients. Incomplete data waits and is retried daily.</p>
        </div>
        <button id="fc-weekly-generate" onClick={generate} disabled={busy} className="flex items-center gap-1.5 rounded-lg border border-indigo-300 px-3.5 py-2 text-xs font-bold text-indigo-700 hover:bg-indigo-50 disabled:opacity-60 dark:border-indigo-700 dark:text-indigo-300">
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Generate this week&apos;s snapshot (no mail)
        </button>
      </div>
      {msg && <p className="mt-2 text-xs font-semibold">{msg}</p>}
      {snaps.isError ? (
        <p className="mt-3 text-xs text-amber-800 dark:text-amber-300">Weekly snapshots are not available yet: {(snaps.error as Error).message}. They need migration 20261208130000 (awaiting approval).</p>
      ) : (
        <table className="mt-3 w-full max-w-4xl text-xs">
          <thead className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
            <tr><th className="px-2 py-1.5 text-left">As of</th><th className="px-2 py-1.5 text-left">Run</th><th className="px-2 py-1.5 text-left">Status</th><th className="px-2 py-1.5 text-right">Products</th><th className="px-2 py-1.5 text-right">Total min stock</th><th className="px-2 py-1.5 text-right">#N/A SKUs</th><th className="px-2 py-1.5 text-left">Workbook / reason</th></tr>
          </thead>
          <tbody>
            {(snaps.data ?? []).map((s) => (
              <tr key={s.id} className="border-t border-border">
                <td className="px-2 py-1.5">{dateLong(s.as_of)}</td>
                <td className="px-2 py-1.5">{s.trigger} · {new Date(s.created_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "short", timeStyle: "short" })}</td>
                <td className={`px-2 py-1.5 font-bold ${s.status === "sent" || s.status === "generated" ? "text-green-700 dark:text-green-400" : s.status === "waiting" ? "text-amber-700 dark:text-amber-300" : "text-red-700 dark:text-red-400"}`}>{s.status}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{s.summary?.products != null ? int(s.summary.products) : "—"}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{s.summary?.totalMinStock != null ? int(s.summary.totalMinStock) : "—"}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{s.summary?.unmappedSkus != null ? int(s.summary.unmappedSkus) : "—"}</td>
                <td className="px-2 py-1.5">{s.xlsx_storage_path ? <button onClick={() => download(s)} className="font-bold text-indigo-700 underline dark:text-indigo-300">Download</button> : <span className="text-muted-foreground">{s.error}</span>}</td>
              </tr>
            ))}
            {snaps.data && !snaps.data.length && <tr><td colSpan={7} className="px-2 py-4 text-center text-muted-foreground">No weekly run yet.</td></tr>}
          </tbody>
        </table>
      )}
    </div>
  );
}
