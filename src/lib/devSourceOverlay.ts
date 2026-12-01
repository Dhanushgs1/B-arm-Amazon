// LOCAL TEST ONLY — server-side, imported only by src/pages/api/dev/amazon-audit.ts, which refuses to
// run in production. Regenerates the reports on CORRECTED source data without writing to the database:
// while installed, rows that fetchAllRows reads from the listed source tables are patched in memory —
// `updates` change matching rows, `inserts` add rows. The callers' own date filters
// (misAdapters.ts applyMemoryFilter) still trim inserted rows to each report window.
//
// Overlay JSON (written by scripts/source-reconcile/run.mjs):
// { "<table>": { "updates": [{ "match": {col: value}, "set": {col: value} }], "inserts": [row, …] } }

type Row = Record<string, unknown>;
export interface TableOverlay { updates?: { match: Row; set: Row }[]; inserts?: Row[] }

export function applyOverlay<T>(overlay: Record<string, TableOverlay>, table: string, rows: T[]): T[] {
  const o = overlay[table];
  if (!o) return rows;
  const out = rows.map((r) => {
    const row = r as unknown as Row;
    const u = o.updates?.find((x) => Object.entries(x.match).every(([k, v]) => row[k] === v));
    return (u ? { ...row, ...u.set } : row) as unknown as T;
  });
  (o.inserts || []).forEach((r, i) => out.push({ id: `overlay-${table}-${i}`, created_at: "2026-12-01T00:00:00Z", ...r } as unknown as T));
  return out;
}

/** Install (or remove, with null) the overlay fetchAllRows applies. Refuses in production. */
export function setSourceOverlay(overlay: Record<string, TableOverlay> | null) {
  if (process.env.NODE_ENV === "production") throw new Error("source overlay is local-test only");
  (globalThis as { __barmSourceOverlay?: unknown }).__barmSourceOverlay = overlay
    ? (table: string, rows: unknown[]) => applyOverlay(overlay, table, rows)
    : undefined;
}
