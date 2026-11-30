// Pure rule for how far the weekly ERP feeds (amazon_orders, fk_orders, meesho_barm_ord) should reach —
// dependency-free so node --test can run it.
//
// Verified on production load history (Oct–Nov 2026): the ERP feeds are loaded once a week, on Friday
// or Saturday, with orders through the Thursday before (loaded Fri 9 Oct → through Thu 8 Oct, Sat 17 Oct
// → Thu 15 Oct, … Fri 27 Nov → Thu 26 Nov). Days after that Thursday come from the daily uploads until
// the next ERP load (the per-order fill in amazonWeeklyFillRules.ts / flipkartOrderRules.ts).

const DAY = 86_400_000;

/** The Thursday the ERP feed should already reach on `today` (IST, YYYY-MM-DD). The load happens on
 *  Friday or Saturday, so until Sunday the previous week's Thursday is still the expectation; from
 *  Sunday on, the Thursday just gone. */
export function expectedErpThrough(today: string): string {
  const t = Date.parse(`${today}T00:00:00Z`);
  const dow = new Date(t).getUTCDay(); // 0 Sun … 4 Thu, 5 Fri, 6 Sat
  const back = dow === 0 ? 3 : dow >= 5 ? dow - 4 + 7 : dow + 3; // Sun→Thu just gone; Fri/Sat→Thu a week before; Mon–Thu→last Thu
  return new Date(t - back * DAY).toISOString().slice(0, 10);
}

/** A warning when a feed is behind its expected Thursday, else null. */
export function erpFeedLagWarning(feed: string, dataThrough: string | null, today: string): string | null {
  const expected = expectedErpThrough(today);
  if (dataThrough && dataThrough >= expected) return null;
  const dot = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
  return `⚠ The ERP feed ${feed} should reach Thursday ${dot(expected)} by now (it is loaded every Friday/Saturday with data through Thursday), but it ${dataThrough ? `only reaches ${dot(dataThrough)}` : "has no data"}. Orders after that come from the daily upload where available.`;
}
