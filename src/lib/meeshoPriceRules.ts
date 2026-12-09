// The ONE Meesho selling-price rule for the Daily Ad Spend, Weekly and Historical 7/30 reports
// (9 Dec 2026). Meesho's ad export has no ₹ ad revenue, so every Meesho ACOS is Estimated =
// Spend ÷ (ad orders × price), and the three reports must use the same price for the same SKU and window.
//
// Source audit (1–7 Dec 2026): meesho_price_marketing — the scraped listing price the Daily Ad Spend
// report used — was last updated 3 Sep 2026 and is 10–36% above what Meesho orders actually sold at
// (B-CH-PS-B ₹243 vs ₹191, B-CT-R ₹183 vs ₹134). The verified source is the orders themselves:
// "Supplier Listed Price (Incl. GST + Commission)" on each order line (meesho_barm_ord merged with the
// daily upload's barm_daily_ms_barm_orders — fetchMeeshoOrderRows), the same figure the reports already
// use for Total Sales. Rule:
//   1. quantity-weighted average Supplier Listed Price of the window's non-cancelled order lines;
//   2. no such line in the window → the latest order line (any status) dated on or before the window end;
//   3. neither → no price (ACOS N/A).
// Pure (no imports) so it is unit tested directly and bundled unchanged into the Edge job.

export interface MeeshoPriceLine {
  sku: string;
  order_date: string | null;
  quantity: number | null;
  supplier_listed_price: number | null;
  cancelled: boolean;
}

export type MeeshoPriceSource = "orders in window" | "latest earlier order" | "none";

export function buildMeeshoPriceIndex(lines: MeeshoPriceLine[]): (sku: string, start: string, end: string) => { price: number; source: MeeshoPriceSource } {
  const bySku = new Map<string, MeeshoPriceLine[]>();
  for (const l of lines) {
    const sku = String(l.sku || "").trim();
    if (!sku || !l.order_date || !(Number(l.supplier_listed_price) > 0)) continue;
    const list = bySku.get(sku);
    if (list) list.push(l); else bySku.set(sku, [l]);
  }
  for (const list of bySku.values()) list.sort((a, b) => String(a.order_date).localeCompare(String(b.order_date)));
  return (sku, start, end) => {
    const list = bySku.get(String(sku || "").trim());
    if (!list) return { price: 0, source: "none" };
    let qty = 0, value = 0;
    for (const l of list) {
      const d = String(l.order_date);
      if (d < start || d > end || l.cancelled) continue;
      const q = Number(l.quantity) || 0;
      qty += q;
      value += q * Number(l.supplier_listed_price);
    }
    if (qty > 0) return { price: Math.round((value / qty) * 100) / 100, source: "orders in window" };
    for (let i = list.length - 1; i >= 0; i--) {
      if (String(list[i].order_date) <= end) return { price: Number(list[i].supplier_listed_price), source: "latest earlier order" };
    }
    return { price: 0, source: "none" };
  };
}
