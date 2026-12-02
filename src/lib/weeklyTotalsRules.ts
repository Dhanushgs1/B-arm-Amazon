// Dashboard / Growth Summary totals: computed over EVERY SKU row of the SKU sheet (pure, unit-tested).
// SKUs with 0 net sales in both weeks (e.g. 1 order + 1 return) still count their units and orders.
type PeriodCell = { orders?: number } | undefined;
export function totalUnits(rows: { periods: Record<string, PeriodCell> }[], label: string): number {
  return rows.reduce((a, p) => a + (p.periods[label]?.orders || 0), 0);
}
export function distinctOrderCount(rows: { sku: string }[], idsBySkuPeriod: Map<string, Set<string>>, label: string): number {
  const ids = new Set<string>();
  rows.forEach((d) => idsBySkuPeriod.get(`${d.sku}|${label}`)?.forEach((id) => ids.add(id)));
  return ids.size;
}
