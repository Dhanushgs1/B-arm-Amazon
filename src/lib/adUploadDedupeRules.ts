// Duplicate protection for the Flipkart and Meesho ad rows of the daily combined upload (user, 15 Dec 2026).
// Dependency-free so node --test can run it.
//
// What counts as a duplicate: a row identical to an earlier row of the SAME file in EVERY column (the whole
// mapped row, including the original sheet row kept in `raw`) — a copy-pasted line. Such a row is skipped and
// reported with its spend.
//
// What never counts as a duplicate (never removed):
//   - rows that share a business key but differ in any column. Flipkart's FSN export really does split one
//     SKU / day / campaign / ad group across a stub row (blank Product Name, a few views) and the named row
//     carrying the spend — barm_daily_fk_ads holds three such pairs (1-3 Sep 2026) and the reports sum both;
//   - two campaigns / ad groups / products for the same SKU and day;
//   - rows of different files or days: a repeated file upload is already idempotent because the upload
//     replaces the file's whole date range (daily tables) or upserts on the key (FSN table).

export type Row = Record<string, unknown>;

/** Stable text of a value: object keys sorted, strings trimmed, so the same sheet row always gives the same text. */
export function canonicalRow(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return JSON.stringify(v.trim());
  if (typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalRow).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Row;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalRow(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(String(v));
}

export interface AdDedupeResult {
  rows: Row[];
  /** Rows skipped because an identical row came earlier in the file. */
  duplicates: number;
  /** Spend that those skipped rows carried (shown to the user, never silently dropped). */
  duplicateSpend: number;
  /** Rows kept although another row shares their business key (the Flipkart stub/named split etc.). */
  sameKeyKept: number;
}

/**
 * keyOf = the business key (date + campaign / ad group / SKU …); spendOf = the row's ad spend.
 * Only whole-row duplicates are skipped; same-key rows that differ are kept and counted.
 */
export function dedupeExactAdRows(rows: Row[], keyOf: (r: Row) => string, spendOf: (r: Row) => number): AdDedupeResult {
  const seen = new Set<string>();
  const perKey = new Map<string, number>();
  const kept: Row[] = [];
  let duplicates = 0, duplicateSpend = 0;
  for (const r of rows) {
    const id = canonicalRow(r);
    if (seen.has(id)) {
      duplicates++;
      duplicateSpend += Number(spendOf(r)) || 0;
      continue;
    }
    seen.add(id);
    kept.push(r);
    const k = keyOf(r);
    perKey.set(k, (perKey.get(k) ?? 0) + 1);
  }
  let sameKeyKept = 0;
  for (const n of perKey.values()) if (n > 1) sameKeyKept += n;
  return { rows: kept, duplicates, duplicateSpend, sameKeyKept };
}

/** One sentence for the upload result: "" when nothing was skipped and nothing shares a key. */
export function adDedupeNote(r: AdDedupeResult, inr: (n: number) => string): string {
  const parts: string[] = [];
  if (r.duplicates) parts.push(`${r.duplicates} exact duplicate row${r.duplicates === 1 ? "" : "s"} repeated in the file skipped (${inr(r.duplicateSpend)} not counted twice)`);
  if (r.sameKeyKept) parts.push(`${r.sameKeyKept} rows share a campaign/SKU/day with another row but differ, so all were kept`);
  return parts.join("; ");
}
