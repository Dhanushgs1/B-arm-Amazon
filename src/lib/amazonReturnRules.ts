// Pure rules for Amazon returns of a product that had NO orders in the selected period — kept
// dependency-free so node --test can run them.
//
// Total Sales = Price × Total Orders, with Price = that period's own order value ÷ units. A product
// with returns but no orders in the period had Price 0, so its returns cut Total Orders (to a
// negative number) but took nothing off Total Sales — the week's sales were overstated by the value
// of every such return. Its name and category also came only from order rows, so a product with no
// orders that week showed under its raw SKU and could be filed under "Other", which the report hides.

/** Per-unit value for the returns of a product with no orders in the period, in order of preference:
 *  1. the product's own average order price in another period of the same report,
 *  2. the refund value Amazon reports on the return itself (Order Amount ÷ Order quantity),
 *  3. the current listing price.
 *  0 when none is known. */
export function returnsOnlyPrice(opts: { otherPeriodPrice?: number; returnUnitValue?: number; listingPrice?: number }): number {
  for (const v of [opts.otherPeriodPrice, opts.returnUnitValue, opts.listingPrice]) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return 0;
}

/** Average per-unit order value carried on AM return rows (Order Amount ÷ Order quantity). */
export function returnUnitValue(rows: { order_amount?: unknown; order_quantity?: unknown }[]): number {
  let amount = 0, qty = 0;
  for (const r of rows) {
    const a = Number(r.order_amount) || 0, q = Number(r.order_quantity) || 0;
    if (a > 0 && q > 0) { amount += a; qty += q; }
  }
  return qty > 0 ? amount / qty : 0;
}

/** Period figures for one SKU. A period with returns and no orders takes `fallbackPrice`, so its
 *  returns reduce Total Sales the same way they reduce Total Orders. */
export function periodFigures(raw: { orders: number; allReturns: number; totalSales: number }, fallbackPrice: number) {
  const totalOrders = raw.orders - raw.allReturns;
  const price = raw.orders > 0 ? raw.totalSales / raw.orders : raw.allReturns > 0 ? fallbackPrice : 0;
  return { totalOrders, price, totalSales: price * totalOrders };
}

/** Gross value of one Amazon order line. item_price is Amazon's LINE total. A shipped line at ₹0 is a
 *  genuine zero-value shipment (e.g. a free replacement) and stays ₹0; a Pending line at ₹0 is not
 *  priced yet, so it is estimated at quantity × listing price until a newer upload brings the price. */
export function orderLineGross(line: { itemPrice: number; quantity: number; orderStatus: string; listingPrice: number }): number {
  if (line.itemPrice > 0) return line.itemPrice;
  const pending = String(line.orderStatus || "").trim().toLowerCase().startsWith("pending");
  return pending ? line.quantity * (line.listingPrice > 0 ? line.listingPrice : 0) : 0;
}
