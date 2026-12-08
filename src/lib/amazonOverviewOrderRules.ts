// Amazon Overview (B-ARM) — how order lines become Total Sales / Units / order items. Dependency-free so
// node --test can run it.
//
// Two stored sources of the same Amazon orders:
//   - primary: barm_amazon_am_orders (the Orders upload card; purchase_date = UTC calendar day). Last loaded
//     26 Oct 2026, so the Overview read ₹0 for every day after 25 Oct.
//   - fill: barm_daily_am_orders (the daily "Last 7 days" workbook's "AM ord" sheet; report_date = IST business
//     day). Loaded every upload, through the latest day.
// The fill is used only for days AFTER the primary's last day (dailyOrderFallbackRules.dailyFallbackStart), the same
// rule the Overall page uses with the MIS feed, so a day is never read from both. The two tables cut the day at
// different hours (UTC vs IST), so orders placed 00:00–05:30 IST on the first fill day sit in BOTH tables: a fill
// line whose order id is already in the primary lines is skipped. Cancelled lines and non-standard "S02-" order
// ids (zero price, quantities in the hundreds) are excluded from both, as before.

export interface AmOrderLine { order_id: string; status: string; qty: number; price: number }
export interface AmOrderTotals { sales: number; units: number; items: number; fillSales: number; fillUnits: number; fillItems: number; seamSkipped: number }

const STANDARD_ORDER_ID = /^\d{3}-/;
const counts = (l: AmOrderLine) => !/^cancel/i.test(l.status ?? "") && STANDARD_ORDER_ID.test(l.order_id ?? "");

export function combineAmazonOrders(primary: AmOrderLine[], fill: AmOrderLine[]): AmOrderTotals {
  const t: AmOrderTotals = { sales: 0, units: 0, items: 0, fillSales: 0, fillUnits: 0, fillItems: 0, seamSkipped: 0 };
  const primaryIds = new Set<string>();
  for (const l of primary) {
    primaryIds.add(l.order_id);
    if (!counts(l)) continue;
    t.sales += Number(l.price) || 0; t.units += Number(l.qty) || 0; t.items += 1;
  }
  for (const l of fill) {
    if (!counts(l)) continue;
    if (primaryIds.has(l.order_id)) { t.seamSkipped += 1; continue; }
    const p = Number(l.price) || 0, q = Number(l.qty) || 0;
    t.sales += p; t.units += q; t.items += 1;
    t.fillSales += p; t.fillUnits += q; t.fillItems += 1;
  }
  return t;
}
