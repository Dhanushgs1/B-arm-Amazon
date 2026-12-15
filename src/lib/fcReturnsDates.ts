// Date parsing for the Seller Flex RETURNS table (information only; see fcReturnsInfo.ts). No "@/" imports.

const MON: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };

/** "9-Oct-26" / "09-Oct-2026" → "2026-10-09"; anything else → null. */
export function parseReturnDay(v: unknown): string | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/.exec(String(v ?? "").trim());
  const mon = m && MON[m[2].toLowerCase()];
  if (!m || !mon) return null;
  const y = m[3].length === 2 ? `20${m[3]}` : m[3];
  return `${y}-${mon}-${m[1].padStart(2, "0")}`;
}

export function latestReturnDay(values: readonly unknown[]): string | null {
  let best: string | null = null;
  for (const v of values) { const d = parseReturnDay(v); if (d && (!best || d > best)) best = d; }
  return best;
}


export type SfReturnRecord = { shipmentId: unknown; msku: unknown; units: unknown; pickup: unknown };

/**
 * The FC Seller Flex rule (same as SQL fc_sales_lines): one record per Shipment ID + mSKU (never the internal X00 SKU),
 * Units = the MAX over its status-history rows, date = the EARLIEST valid "Pick -up date". Pairs with no valid
 * pick-up date are excluded and counted. Rows without Shipment ID or mSKU are ignored.
 */
export function dedupeSellerFlexReturns(rows: readonly SfReturnRecord[]): { lines: { sku: string; date: string; units: number }[]; pairs: number; excluded: number } {
  const by = new Map<string, { sku: string; units: number; date: string | null }>();
  for (const r of rows) {
    const sid = String(r.shipmentId ?? "").trim(), sku = String(r.msku ?? "").trim();
    if (!sid || !sku) continue;
    const u = Number(String(r.units ?? "").replace(/[^0-9]/g, "") || 0);
    const d = parseReturnDay(r.pickup);
    const k = `${sid}|${sku}`;
    const e = by.get(k);
    if (!e) by.set(k, { sku, units: u, date: d });
    else { if (u > e.units) e.units = u; if (d && (!e.date || d < e.date)) e.date = d; }
  }
  const lines = [...by.values()].filter((e) => e.date).map((e) => ({ sku: e.sku, date: e.date as string, units: e.units }));
  return { lines, pairs: by.size, excluded: by.size - lines.length };
}
