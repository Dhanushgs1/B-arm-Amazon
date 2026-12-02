// Meesho return-table date reading (pure — no imports, unit-tested in meeshoReturnDateRules.test.ts).
export const RETURN_DATE_COLUMNS = ["Dispatch Date", "Return Created Date", "Expected Delivery Date", "Delivered Date"];

// A ROW is day-first (YYYY-DD-MM) when ANY of its own date cells has a "month" above 12 — rows of one load
// share one format, so its other cells (e.g. "2026-12-07" next to "2026-20-08") are day-first too. The
// batch-only test missed meesho_barm_return_ofd rows and read "2026-12-07" as 12 Dec instead of 7 Jul.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isDayFirstRow(r: any): boolean {
  return RETURN_DATE_COLUMNS.some((col) => {
    const m = String(r?.[col] ?? "").match(/^\d{4}-(\d{2})-\d{2}/);
    return !!m && Number(m[1]) > 12;
  });
}

export function readReturnDate(value: unknown, dayFirst: boolean): string | null {
  const m = String(value ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const [, y, a, b] = m;
  const [mm, dd] = dayFirst ? [b, a] : [a, b];
  return Number(mm) >= 1 && Number(mm) <= 12 ? `${y}-${mm}-${dd}` : null;
}
