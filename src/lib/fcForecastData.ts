// FC Forecast tab — data access (2026-11-20; 2026-12-08: the page computes everything with src/lib/fcEngine.ts).
// The engine gets what the team pastes by hand: the five channels' self-ship sales lines (fc_sales_lines(),
// supabase/migrations/20261120150000_fc_forecast_review_fixes.sql), the SKUID,NAME map and the product list.

import { supabasePublic } from "@/lib/amazonReportUpload";
import { normalizeSku } from "@/lib/sellerFlexShipments";
import { fcSourceViolations, type FcSourceDate } from "@/lib/fcForecastRules";
import type { FcChannel, FcLine, FcMapRow } from "@/lib/fcEngine";

export const FC_KEYS = {
  lines: (from: string, to: string) => ["fc_sales_lines", from, to] as const,
  map: ["fc_sku_product_map"] as const,
  productList: ["fc_products_active"] as const,
  sources: ["fc_source_dates"] as const,
  products: ["fc_product_names"] as const,
};

const CHANNELS = new Set<FcChannel>(["amazon", "flipkart", "meesho", "website", "sellerflex"]);
/** The API answers at most this many rows per request (Supabase default). */
export const API_ROW_LIMIT = 1000;

const addDay = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

type RawLine = { day: string; channel: string; sku: string | null; title: string | null; units: number | string | null };

const toLine = (r: RawLine): FcLine => {
  if (!CHANNELS.has(r.channel as FcChannel)) throw new Error(`Unknown channel "${r.channel}" in fc_sales_lines`);
  return { date: String(r.day).slice(0, 10), channel: r.channel as FcChannel, sku: r.sku, title: r.title, qty: Number(r.units ?? 0) };
};

/** Read counter for the performance check (requests sent to Supabase by the FC Forecast loaders). */
export const fcReadStats = { calls: 0, reset() { this.calls = 0; } };

async function linesFor(from: string, to: string): Promise<FcLine[]> {
  fcReadStats.calls++;
  const { data, error } = await supabasePublic.rpc("fc_sales_lines", { p_from: from, p_to: to }, { get: true });
  if (error) throw new Error(`Sales lines ${from} – ${to}: ${error.message}`);
  const rows = (data ?? []) as RawLine[];
  if (rows.length >= API_ROW_LIMIT) throw new RangeError(`${from}…${to}`);
  return rows.map(toLine);
}

/** fc_sales_lines_json (migration 20261208130000): the same lines in one json value, so no row cap. */
let jsonRpc: "unknown" | "yes" | "no" = "unknown";
const isMissingFunction = (e: { code?: string; message?: string }) =>
  e.code === "PGRST202" || e.code === "42883" || /could not find the function|does not exist/i.test(e.message ?? "");

async function linesJson(from: string, to: string): Promise<FcLine[] | null> {
  if (jsonRpc === "no") return null;
  fcReadStats.calls++;
  const { data, error } = await supabasePublic.rpc("fc_sales_lines_json", { p_from: from, p_to: to }, { get: true });
  if (error) {
    if (isMissingFunction(error)) jsonRpc = "no";
    return null; // missing, or the month timed out: the caller reads that month two days at a time
  }
  jsonRpc = "yes";
  return ((data ?? []) as RawLine[]).map(toLine);
}

/** Calendar-month pieces of from…to (the bulk read asks for one month per call). */
function monthChunks(from: string, to: string): [string, string][] {
  const out: [string, string][] = [];
  for (let a = from; a <= to; ) {
    const d = new Date(`${a}T00:00:00Z`);
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    const b = end < to ? end : to;
    out.push([a, b]);
    a = addDay(b, 1);
  }
  return out;
}

async function linesTwoDays(from: string, to: string, onChunk: () => void): Promise<FcLine[]> {
  const chunks: [string, string][] = [];
  for (let d = from; d <= to; d = addDay(d, 2)) chunks.push([d, addDay(d, 1) > to ? to : addDay(d, 1)]);
  const out: FcLine[][] = new Array(chunks.length);
  const get = async (a: string, b: string): Promise<FcLine[]> => {
    try {
      return await linesFor(a, b);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      if (a === b) throw new Error(`More than ${API_ROW_LIMIT - 1} sales lines on ${a}; the forecast can't load that day safely.`);
      return [...(await get(a, a)), ...(await get(b, b))];
    }
  };
  let next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const i = next++;
      out[i] = await get(chunks[i][0], chunks[i][1]);
      onChunk();
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, chunks.length) }, worker));
  return out.flat();
}

/** Date order, then a fixed order within the day, so the same data always gives the same ALL IN ONE. */
export const sortFcLines = (lines: FcLine[]) =>
  lines.sort((x, y) => x.date.localeCompare(y.date) || x.channel.localeCompare(y.channel) || (x.sku ?? "").localeCompare(y.sku ?? "") || (x.title ?? "").localeCompare(y.title ?? "") || x.qty - y.qty);

/**
 * Every self-ship sales line from `from` to `to`. One call per calendar month through fc_sales_lines_json when
 * that function exists; otherwise (or for a month that fails) two days at a time through fc_sales_lines, one
 * day when two days pass the API's row limit. No paging with offsets, so a line can never be read twice or
 * skipped; a single day over the limit stops with an error rather than coming back short. Both paths return
 * the same rows of the same function, sorted the same way.
 */
export async function fetchFcLines(from: string, to: string, onProgress?: (done: number, total: number) => void): Promise<FcLine[]> {
  await assertErpOnly(); // never compute a forecast while the database still feeds it daily-upload data
  const months = monthChunks(from, to);
  let done = 0;
  const parts: (FcLine[] | null)[] = await Promise.all(months.map(async ([a, b]) => {
    const fast = await linesJson(a, b);
    if (fast) onProgress?.(++done, months.length);
    return fast;
  }));
  // Months the bulk read could not serve: two days at a time, one month after another (at most 6 calls in flight).
  for (let i = 0; i < months.length; i++) {
    if (parts[i]) continue;
    parts[i] = await linesTwoDays(months[i][0], months[i][1], () => {});
    onProgress?.(++done, months.length);
  }
  return sortFcLines(parts.flat() as FcLine[]);
}

/** SKUID,NAME as stored (one row per SKU, the workbook's first match; seeded from the 18.11 sheet). */
export async function fetchFcMap(): Promise<FcMapRow[]> {
  if (jsonRpc !== "no") {
    fcReadStats.calls++;
    const j = await supabasePublic.rpc("fc_sku_product_map_json", {}, { get: true });
    if (!j.error) return ((j.data ?? []) as { sku: string; product: string }[]).map((r) => ({ sku: r.sku, product: r.product }));
  }
  const out: FcMapRow[] = [];
  for (let from = 0; ; from += API_ROW_LIMIT) {
    fcReadStats.calls++;
    const m = await supabasePublic.from("fc_sku_product_map").select("sku, product").order("sku").range(from, from + API_ROW_LIMIT - 1);
    if (m.error) throw new Error(m.error.message);
    out.push(...(m.data ?? []).map((r: { sku: string; product: string }) => ({ sku: r.sku, product: r.product })));
    if ((m.data ?? []).length < API_ROW_LIMIT) break;
  }
  return out;
}

/** FORECAST SHEET column A: the active products, in name order. */
export async function fetchFcProductList(): Promise<string[]> {
  fcReadStats.calls++;
  const p = await supabasePublic.from("fc_products").select("product").eq("active", true).order("product");
  if (p.error) throw new Error(p.error.message);
  return (p.data ?? []).map((r: { product: unknown }) => String(r.product));
}

/** Refuses to run unless fc_source_dates() reports ERP-approved sources only (see FC_APPROVED_SOURCES). */
async function assertErpOnly(): Promise<void> {
  const bad = fcSourceViolations(await fetchFcSourceDates());
  if (bad.length) throw new Error(`FC Forecast must use ERP data only, but the database still reads: ${bad.join(", ")}. Apply the ERP-only FC migration.`);
}

export async function fetchFcSourceDates(): Promise<FcSourceDate[]> {
  fcReadStats.calls++;
  const { data, error } = await supabasePublic.rpc("fc_source_dates", {}, { get: true });
  if (error) throw new Error(error.message);
  return data ?? [];
}

/** Every product name the map and the product list know, for the Unmapped panel's picker (the map is passed in, not read again). */
export async function fetchFcProductNames(map: FcMapRow[]): Promise<string[]> {
  fcReadStats.calls++;
  const p = await supabasePublic.from("fc_products").select("product");
  if (p.error) throw new Error(p.error.message);
  const names = [...(p.data ?? []).map((r: { product: unknown }) => String(r.product)), ...map.map((m) => String(m.product ?? ""))];
  return [...new Set(names.map((n) => n.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/**
 * Saves approved SKU → product mappings (the Unmapped panel's Save button), all in one request. Refuses the
 * whole batch if any SKU already has a mapping: an existing SKUID,NAME row is never changed from the page.
 * Returns how many were saved. The next forecast load picks them up.
 */
export async function saveSkuMappings(items: { sku: string; product: string; exact?: boolean }[]): Promise<number> {
  // exact = the user approved mapping the SKU with its hidden characters / spaces as sold (the Excel lookup matches that spelling only).
  const rows = items.map((i) => ({ sku: i.exact ? i.sku.toLowerCase() : normalizeSku(i.sku), product: i.product.trim() }));
  if (!rows.length) return 0;
  if (rows.some((r) => !r.sku || !r.product)) throw new Error("Every mapping needs a SKU and a product name.");
  if (new Set(rows.map((r) => r.sku)).size !== rows.length) throw new Error("The same SKU is proposed twice; keep one.");
  // Fresh read of the saved map, compared without regard to letter case (the Excel lookup is case-insensitive too).
  let saved: FcMapRow[];
  try {
    saved = await fetchFcMap();
  } catch (e) {
    throw new Error(`Checking existing mappings failed: ${e instanceof Error ? e.message : "unknown error"}`);
  }
  const bySku = new Map(saved.map((m) => [(m.sku ?? "").toLowerCase(), m]));
  const bySkuClean = new Map(saved.map((m) => [normalizeSku(m.sku ?? ""), m]));
  const clash = rows.map((r, i) => ({ r, m: items[i].exact ? bySku.get(r.sku) : bySkuClean.get(r.sku) })).filter((x) => x.m);
  if (clash.length) throw new Error(`Already mapped, not changed: ${clash.map((x) => `${x.m!.sku} → ${x.m!.product}`).join("; ")}`);
  const now = new Date().toISOString();
  const { error } = await supabasePublic.from("fc_sku_product_map").insert(rows.map((r) => ({ ...r, source: "dashboard", updated_at: now })));
  if (error) throw new Error(`Saving the mappings failed: ${error.message}`);
  return rows.length;
}
