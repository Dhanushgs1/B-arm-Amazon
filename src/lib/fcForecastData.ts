// FC Forecast tab — data access (2026-11-20; 2026-12-08: the page computes everything with src/lib/fcEngine.ts).
// The engine gets what the team pastes by hand: the five channels' self-ship sales lines (fc_sales_lines(),
// supabase/migrations/20261120150000_fc_forecast_review_fixes.sql), the SKUID,NAME map and the product list.

import { supabasePublic } from "@/lib/amazonReportUpload";
import { normalizeSku } from "@/lib/sellerFlexShipments";
import type { FcSourceDate } from "@/lib/fcForecastRules";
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

async function linesFor(from: string, to: string): Promise<FcLine[]> {
  const { data, error } = await supabasePublic.rpc("fc_sales_lines", { p_from: from, p_to: to }, { get: true });
  if (error) throw new Error(`Sales lines ${from} – ${to}: ${error.message}`);
  const rows = (data ?? []) as { day: string; channel: string; sku: string | null; title: string | null; units: number | string | null }[];
  if (rows.length >= API_ROW_LIMIT) throw new RangeError(`${from}…${to}`);
  return rows.map((r) => {
    if (!CHANNELS.has(r.channel as FcChannel)) throw new Error(`Unknown channel "${r.channel}" in fc_sales_lines`);
    return { date: String(r.day).slice(0, 10), channel: r.channel as FcChannel, sku: r.sku, title: r.title, qty: Number(r.units ?? 0) };
  });
}

/**
 * Every self-ship sales line from `from` to `to`, fetched two days at a time (one day when two days pass the API's
 * row limit). No paging with offsets, so a line can never be read twice or skipped; a single day over the limit
 * stops with an error rather than coming back short.
 */
export async function fetchFcLines(from: string, to: string, onProgress?: (done: number, total: number) => void): Promise<FcLine[]> {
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
  let next = 0, done = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const i = next++;
      out[i] = await get(chunks[i][0], chunks[i][1]);
      onProgress?.(++done, chunks.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, chunks.length) }, worker));
  // Date order, then a fixed order within the day, so the same data always gives the same ALL IN ONE.
  return out.flat().sort((x, y) => x.date.localeCompare(y.date) || x.channel.localeCompare(y.channel) || (x.sku ?? "").localeCompare(y.sku ?? "") || (x.title ?? "").localeCompare(y.title ?? "") || x.qty - y.qty);
}

/** SKUID,NAME as stored (one row per SKU, the workbook's first match; seeded from the 18.11 sheet). */
export async function fetchFcMap(): Promise<FcMapRow[]> {
  const out: FcMapRow[] = [];
  for (let from = 0; ; from += API_ROW_LIMIT) {
    const m = await supabasePublic.from("fc_sku_product_map").select("sku, product").order("sku").range(from, from + API_ROW_LIMIT - 1);
    if (m.error) throw new Error(m.error.message);
    out.push(...(m.data ?? []).map((r: { sku: string; product: string }) => ({ sku: r.sku, product: r.product })));
    if ((m.data ?? []).length < API_ROW_LIMIT) break;
  }
  return out;
}

/** FORECAST SHEET column A: the active products, in name order. */
export async function fetchFcProductList(): Promise<string[]> {
  const p = await supabasePublic.from("fc_products").select("product").eq("active", true).order("product");
  if (p.error) throw new Error(p.error.message);
  return (p.data ?? []).map((r: { product: unknown }) => String(r.product));
}

export async function fetchFcSourceDates(): Promise<FcSourceDate[]> {
  const { data, error } = await supabasePublic.rpc("fc_source_dates", {}, { get: true });
  if (error) throw new Error(error.message);
  return data ?? [];
}

/** Every product name the map and the product list know, for the Unmapped panel's picker. */
export async function fetchFcProductNames(): Promise<string[]> {
  const p = await supabasePublic.from("fc_products").select("product");
  if (p.error) throw new Error(p.error.message);
  const names = (p.data ?? []).map((r: { product: unknown }) => String(r.product));
  // The API returns at most 1,000 rows per request; the map has ~1,500.
  for (let from = 0; ; from += 1000) {
    const m = await supabasePublic.from("fc_sku_product_map").select("product").order("sku").range(from, from + 999);
    if (m.error) throw new Error(m.error.message);
    names.push(...(m.data ?? []).map((r: { product: unknown }) => String(r.product)));
    if ((m.data ?? []).length < 1000) break;
  }
  return [...new Set(names.map((n) => n.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/** Maps a sold SKU to a product (new or existing name). The next forecast load picks it up. */
export async function saveSkuMapping(sku: string, product: string): Promise<void> {
  const key = normalizeSku(sku);
  const name = product.trim();
  if (!key || !name) throw new Error("Pick or type a product name first.");
  const { error } = await supabasePublic
    .from("fc_sku_product_map")
    .upsert({ sku: key, product: name, source: "dashboard", updated_at: new Date().toISOString() }, { onConflict: "sku" });
  if (error) throw new Error(`Saving the mapping failed: ${error.message}`);
}
