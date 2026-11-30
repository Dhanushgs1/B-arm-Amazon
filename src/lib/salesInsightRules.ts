// Decision-focused insights for the Weekly / Monthly Sales Report (all four marketplaces). Pure: every
// figure comes from the per-SKU period data the report already shows — nothing is estimated.
//
// Rules (kept few and explicit so each insight can be checked against the Sales sheet):
//   Drop        net sales fell ≥ 20% AND by at least the "material" amount → an issue, with the most
//               likely cause read from the data: stopped selling, price cut, returns up, or fewer units.
//   Returns     return rate ≥ the larger of 20% and 1.5 × the marketplace's own rate this period, on at
//               least MIN_UNITS units → an issue (not for Website: the Shopify feed carries no returns).
//   Growth      net sales up ≥ 30% AND by at least the material amount → an opportunity.
//   Concentration  one product ≥ 40% of this period's net sales → a risk.
//   "Material"  = the larger of ₹1,000 and 1% of the previous period's total net sales.
//   Priority    High ≥ 5% of the previous period's total net sales (or a top-10 product that stopped
//               selling), Medium ≥ 1%, else Low. Lists are ranked by ₹ impact and capped.

export interface SkuPeriodLike { orders: number; allReturns: number; returns: number; totalOrders: number; price: number; totalSales: number; grossSales?: number }
export interface SkuRowIn { sku: string; name: string; periods: Record<string, SkuPeriodLike | undefined> }

export interface SkuMove {
  sku: string; name: string; category: string;
  unitsP: number; unitsC: number; netP: number; netC: number; grossC: number;
  priceP: number; priceC: number; returnsC: number; returnRateC: number | null;
  delta: number; pct: number | null;
}

export type InsightKind = "drop" | "stopped" | "returns" | "growth" | "concentration";
export interface Insight {
  kind: InsightKind; priority: "High" | "Medium" | "Low";
  sku?: string; product: string; category?: string;
  issue: string; impact: number; action: string;
}

export const DROP_PCT = 0.2, GROWTH_PCT = 0.3, RETURN_RATE = 0.2, CONCENTRATION = 0.4, MIN_UNITS = 10;

const gross = (s: SkuPeriodLike | undefined) => (s ? (typeof s.grossSales === "number" ? s.grossSales : s.price * s.orders) : 0);
const pctChange = (a: number, b: number) => (a ? (b - a) / Math.abs(a) : null);
const inr = (n: number) => "₹" + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(n));
const pctText = (v: number) => `${Math.round(Math.abs(v) * 100)}%`;

export function skuMoves(rows: SkuRowIn[], P: string, C: string, catOf: (sku: string) => string): SkuMove[] {
  // Two SKUs sharing a product name would read as one product moving both ways — name them by SKU too.
  const nameCount = new Map<string, number>();
  rows.forEach((r) => nameCount.set(r.name, (nameCount.get(r.name) || 0) + 1));
  return rows.map((r) => {
    const p = r.periods[P], c = r.periods[C];
    const unitsC = c?.orders || 0;
    const returnsC = c?.allReturns || 0;
    const netP = p?.totalSales || 0, netC = c?.totalSales || 0;
    return {
      sku: r.sku, name: (nameCount.get(r.name) || 0) > 1 ? `${r.name} (${r.sku})` : r.name, category: catOf(r.sku),
      unitsP: p?.orders || 0, unitsC, netP, netC, grossC: gross(c),
      priceP: p?.price || 0, priceC: c?.price || 0, returnsC,
      returnRateC: unitsC > 0 ? returnsC / unitsC : null,
      delta: netC - netP, pct: pctChange(netP, netC),
    };
  });
}

/** `currentComplete` false = the current period is missing days (data not loaded yet). Then no drop or
 *  "stopped selling" issue is raised — a shortfall could be the missing days, not a real fall — and
 *  `incomplete` says so. Growth and returns are still reported (they can only be understated). */
export function buildInsights(moves: SkuMove[], opts: { returnsTracked: boolean; period: "week" | "month"; currentComplete?: boolean }): { issues: Insight[]; opportunities: Insight[]; risks: Insight[]; dropsSuppressed: boolean } {
  const complete = opts.currentComplete !== false;
  const totalP = moves.reduce((a, m) => a + m.netP, 0);
  const totalC = moves.reduce((a, m) => a + m.netC, 0);
  const material = Math.max(1000, totalP * 0.01);
  const priority = (impact: number, forceHigh = false): Insight["priority"] =>
    forceHigh || (totalP > 0 && impact >= totalP * 0.05) ? "High" : totalP > 0 && impact >= totalP * 0.01 ? "Medium" : "Low";
  // A product's return rate only counts as high when it is clearly above this marketplace's own rate.
  const unitsC = moves.reduce((a, m) => a + m.unitsC, 0), returnsC = moves.reduce((a, m) => a + m.returnsC, 0);
  const highReturns = Math.max(RETURN_RATE, unitsC > 0 ? 1.5 * (returnsC / unitsC) : 0);
  const top10 = new Set([...moves].sort((a, b) => b.netP - a.netP).slice(0, 10).filter((m) => m.netP > 0).map((m) => m.sku));
  const last = `last ${opts.period}`;

  const issues: Insight[] = [];
  for (const m of moves) {
    const lost = -m.delta;
    if (!complete) continue;
    if (m.netP > 0 && m.netC <= 0 && m.unitsC === 0 && lost >= material) {
      issues.push({ kind: "stopped", priority: priority(lost, top10.has(m.sku)), sku: m.sku, product: m.name, category: m.category,
        issue: `No sales this ${opts.period} (${inr(m.netP)} ${last})`, impact: lost,
        action: "Check the listing is live, in stock and not suppressed; check ads are running." });
      continue;
    }
    if (m.pct !== null && m.pct <= -DROP_PCT && lost >= material) {
      const priceCut = m.priceP > 0 && m.priceC > 0 && m.priceC <= m.priceP * 0.95 && m.unitsC >= m.unitsP;
      // returns this period (often of earlier orders) at or above the units ordered wipe out net sales
      const returnsAteSales = opts.returnsTracked && m.unitsC > 0 && m.returnsC >= m.unitsC;
      const returnsUp = returnsAteSales || (opts.returnsTracked && m.returnRateC !== null && m.returnRateC >= highReturns && m.unitsC >= MIN_UNITS);
      const cause = priceCut
        ? `price cut ${pctText(pctChange(m.priceP, m.priceC)!)} (${inr(m.priceP)} → ${inr(m.priceC)})`
        : returnsAteSales
          ? `${m.returnsC} returns vs ${m.unitsC} units ordered`
          : returnsUp
          ? `returns at ${pctText(m.returnRateC!)} of units`
          : `units ${m.unitsP} → ${m.unitsC}`;
      const action = priceCut
        ? "Confirm the price cut was intended; restore the price if it is not lifting units."
        : returnsUp
          ? "Read this product's return reasons and fix the listing or quality issue."
          : "Check stock, ad spend and competitor prices for this product.";
      issues.push({ kind: "drop", priority: priority(lost), sku: m.sku, product: m.name, category: m.category,
        issue: `Sales down ${pctText(m.pct)} (${inr(m.netP)} → ${inr(m.netC)}); ${cause}`, impact: lost, action });
    }
  }
  if (opts.returnsTracked) {
    for (const m of moves) {
      if (m.unitsC >= MIN_UNITS && m.returnRateC !== null && m.returnRateC >= highReturns && !issues.some((i) => i.sku === m.sku)) {
        const value = m.unitsC > 0 ? (m.grossC / m.unitsC) * m.returnsC : 0;
        issues.push({ kind: "returns", priority: priority(value), sku: m.sku, product: m.name, category: m.category,
          issue: `High returns: ${m.returnsC} of ${m.unitsC} units (${pctText(m.returnRateC)}; marketplace ${pctText(unitsC ? returnsC / unitsC : 0)})`, impact: value,
          action: "Read the return reasons; fix size, description or quality before adding ad spend." });
      }
    }
  }

  const opportunities: Insight[] = moves
    .filter((m) => m.pct !== null && m.pct >= GROWTH_PCT && m.delta >= material)
    .map((m) => ({ kind: "growth" as const, priority: priority(m.delta), sku: m.sku, product: m.name, category: m.category,
      issue: `Sales up ${pctText(m.pct!)} (${inr(m.netP)} → ${inr(m.netC)})`, impact: m.delta,
      action: "Keep stock ready and raise ad budget while it is growing." }));

  const risks: Insight[] = [];
  const topNow = [...moves].sort((a, b) => b.netC - a.netC)[0];
  if (topNow && totalC > 0 && topNow.netC / totalC >= CONCENTRATION && moves.filter((m) => m.netC > 0).length > 1) {
    risks.push({ kind: "concentration", priority: "Low", sku: topNow.sku, product: topNow.name, category: topNow.category,
      issue: `${pctText(topNow.netC / totalC)} of all sales come from this one product`, impact: topNow.netC,
      action: "Protect its stock and rating; grow the next best sellers to spread the risk." });
  }

  const rank = (a: Insight, b: Insight) => (["High", "Medium", "Low"].indexOf(a.priority) - ["High", "Medium", "Low"].indexOf(b.priority)) || b.impact - a.impact;
  return { issues: issues.sort(rank), opportunities: opportunities.sort(rank), risks, dropsSuppressed: !complete };
}

/** A text bar for a cell: `width` blocks at the maximum. */
export function bar(value: number, max: number, width = 20): string {
  if (!(max > 0) || !(value > 0)) return "";
  return "█".repeat(Math.max(1, Math.round((value / max) * width)));
}
