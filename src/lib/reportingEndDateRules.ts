// The common reporting end date (pure — see historicalEndDate.ts for the tables it reads).
export function commonEndDate(
  selected: string,
  newest: { amazon: string | null; flipkart: string | null; meesho: string | null },
): { endDate: string; clamped: boolean } {
  let endDate = selected;
  for (const d of [newest.amazon, newest.flipkart, newest.meesho]) if (d && d < endDate) endDate = d;
  return { endDate, clamped: endDate !== selected };
}

/** Marker rule: the report ends on the selected date, but never past the last completed weekly upload. */
export function endDateFromMarker(selected: string, completeEndDate: string): { endDate: string; clamped: boolean } {
  const endDate = completeEndDate < selected ? completeEndDate : selected;
  return { endDate, clamped: endDate !== selected };
}
