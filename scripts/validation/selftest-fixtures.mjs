// Synthetic data — NOT client data. Each block plants one known bug case with a known right answer.
let idn = 0; const id = () => `00000000-0000-0000-0000-${String(++idn).padStart(12, "0")}`;
const T = {};
const add = (t, r) => (T[t] ||= []).push({ id: id(), ...r });
const days = (a, b) => { const o = []; for (let d = new Date(a + "T00:00:00Z"); d.toISOString().slice(0, 10) <= b; d.setUTCDate(d.getUTCDate() + 1)) o.push(d.toISOString().slice(0, 10)); return o; };
let oc = 1000000; const amzId = () => `402-${String(++oc).padStart(7, "0")}-${String(oc).padStart(7, "0")}`;

// ── AMAZON (last week 16-22 Nov, this week 23-29 Nov) ──
// SCG-B-1: 2 orders/day @ ₹500, every day of both weeks — but MIS (ERP) is MISSING 26 Nov.
for (const d of days("2026-11-16", "2026-11-29")) for (let k = 0; k < 2; k++) {
  const oid = amzId();
  const row = { "amazon-order-id": oid, "purchase-date": `${d} 1${k}:15:00`, "order-status": "Shipped", sku: "SCG-B-1", quantity: "1", "item-price": "500.00", "product-name": "Gluco spark Meter" };
  if (d !== "2026-11-26") add("amazon_orders", row);
  // daily "AM ord" upload (UTC timestamp with offset), report_date = IST day
  const utc = new Date(Date.parse(`${d}T1${k}:15:00+05:30`)).toISOString().replace(".000Z", "+00:00");
  if (d >= "2026-11-23") add("barm_daily_am_orders", { order_id: oid, report_date: d, purchase_datetime: utc, order_status: "Shipped", sku: "SCG-B-1", product_name: "Gluco spark Meter", quantity: 1, item_price: 500, raw: { "order-item-id": `OI${oid}`, "purchase-date": utc } });
}
// SCG-B-2: one order placed 23 Nov 01:30 IST, stored by MIS WITH its UTC offset.
add("amazon_orders", { "amazon-order-id": amzId(), "purchase-date": "2026-11-22T20:00:00+00:00", "order-status": "Shipped", sku: "SCG-B-2", quantity: "1", "item-price": "800.00", "product-name": "Gluco spark Strips" });
// SCG-B-3: 2 orders last week @ ₹1000; this week 0 orders and 1 customer return.
for (const d of ["2026-11-17", "2026-11-18"]) add("amazon_orders", { "amazon-order-id": amzId(), "purchase-date": `${d} 12:00:00`, "order-status": "Shipped", sku: "SCG-B-3", quantity: "1", "item-price": "1000.00", "product-name": "Gluco spark 50 Strips" });
add("amazon_returns", { "Order ID": "402-1111111-1111111", "Return request date": "25-Nov-26", "Merchant SKU": "SCG-B-3", "Return quantity": "1", "Return type": "Customer return", "Item Name": "Gluco spark 50 Strips", "Order Amount": "1000", "Order quantity": "1", "Order date": "10-Nov-26" });
// GSB01: no orders in either week, 1 FBA return this week; listing price ₹300.
add("amazon_fba_returns", { "return-date": "2026-11-24T10:00:00+00:00", "order-id": "402-2222222-2222222", sku: "GSB01", quantity: "1", reason: "CUSTOMER_DAMAGED", "product-name": "Gluco Spark Bare" });
add("barm_amazon_price_listing", { seller_sku: "GSB01", price: 300 });

// ── FLIPKART (same weeks) ──
const fk = (oi, od, d, status, qty, created, sku = "SCG-B-1") =>
  add("fk_orders", { order_item_id: `OI:${oi}`, order_id: `OD:${od}`, order_date: `${d} 10:00:00`, order_item_status: status, sku: `SKU:${sku}`, quantity: String(qty), product_title: "Gluco spark", created_at: created });
// Last week: 5 lines, 5 orders, each loaded once, DELIVERED.
for (let i = 0; i < 5; i++) fk(`L${i}`, `LO${i}`, "2026-11-18", "DELIVERED", 1, "2026-11-25T06:00:00+00:00");
// This week: 10 lines in 6 orders, each line loaded 3 times as its status advanced.
for (let i = 0; i < 10; i++) {
  const od = `TO${i % 6}`;
  fk(`T${i}`, od, "2026-11-24", "APPROVED", 1, "2026-11-24 12:00:00+00");
  fk(`T${i}`, od, "2026-11-24", "SHIPPED", 1, "2026-11-26 12:00:00+00");
  fk(`T${i}`, od, "2026-11-24", "DELIVERED", 1, "2026-11-29 12:00:00+00");
}
// 2 lines approved, then cancelled in a later load.
for (let i = 0; i < 2; i++) { fk(`C${i}`, `CO${i}`, "2026-11-25", "APPROVED", 1, "2026-11-25 12:00:00+00"); fk(`C${i}`, `CO${i}`, "2026-11-25", "CANCELLED", 1, "2026-11-27 12:00:00+00"); }
// A partial return: one line, 3 units, exported in the latest load as 2 RETURNED + 1 DELIVERED.
fk("P1", "PO1", "2026-11-23", "SHIPPED", 3, "2026-11-24 12:00:00+00");
fk("P1", "PO1", "2026-11-23", "RETURNED", 2, "2026-11-29 12:00:00+00");
fk("P1", "PO1", "2026-11-23", "DELIVERED", 1, "2026-11-29 12:00:00+00");
// A split order: Flipkart splits a 2-unit order of one SKU into two order lines (S1, S2) of 1 unit
// each, both loaded twice. Both are genuine units — each counts once (2 units, 1 order).
for (const oi of ["S1", "S2"]) { fk(oi, "SO1", "2026-11-26", "APPROVED", 1, "2026-11-26 12:00:00+00"); fk(oi, "SO1", "2026-11-26", "DELIVERED", 1, "2026-11-29 12:00:00+00"); }
// The daily upload (barm_daily_fk_orders) is NOT a Flipkart source any more (user, 30 Nov 2026):
// these lines for 24 and 28 Nov must not be counted. 27–29 Nov have no fk_orders data at all, so the
// reports must say "data not available" for those days instead of showing them as zero sales.
add("barm_daily_fk_orders", { order_item_id: "OI:D1", order_id: "OD:DO1", report_date: "2026-11-28", order_status: "DELIVERED", sku: "SKU:SCG-B-1", quantity: 1, created_at: "2026-11-29T05:00:00+00:00" });
add("barm_daily_fk_orders", { order_item_id: "OI:D2", order_id: "OD:DO2", report_date: "2026-11-28", order_status: "SHIPPED", sku: "SKU:SCG-B-1", quantity: 1, created_at: "2026-11-29T05:00:00+00:00" });
add("barm_daily_fk_orders", { order_item_id: "OI:T0", order_id: "OD:TO0", report_date: "2026-11-24", order_status: "DELIVERED", sku: "SKU:SCG-B-1", quantity: 1, created_at: "2026-11-29T05:00:00+00:00" });
add("barm_daily_fk_orders", { order_item_id: "OI:D3", order_id: "OD:DO3", report_date: "2026-11-24", order_status: "DELIVERED", sku: "SKU:SCG-B-1", quantity: 5, created_at: "2026-11-29T05:00:00+00:00" });
// ERP MIS invoices (flipkart_monthly_mis_input): the 10 "T" lines (orders TO0–TO5) and the partial-return
// order PO1 are invoiced at ₹280 a unit; the cancelled lines and the daily-upload lines are not invoiced yet.
for (let o = 0; o < 6; o++) {
  const units = [...Array(10).keys()].filter((i) => i % 6 === o).length;
  add("flipkart_monthly_mis_input", { "Order ID": `TO${o}`, SKU: "SKU:SCG-B-1", "Event Type": "Sale", "Event Sub Type": "Sale", "Item Quantity": units, "Buyer Invoice Amount": String(280 * units), "Buyer Invoice Date": "2026-11-25 00:00:00", mis_month: "2026-11-01" });
}
add("flipkart_monthly_mis_input", { "Order ID": "PO1", SKU: "SCG-B-1", "Event Type": "Sale", "Event Sub Type": "Sale", "Item Quantity": 3, "Buyer Invoice Amount": "840", "Buyer Invoice Date": "2026-11-24 00:00:00", mis_month: "2026-11-01" });
add("flipkart_monthly_mis_input", { "Order ID": "PO1", SKU: "SCG-B-1", "Event Type": "Return", "Event Sub Type": "Return", "Item Quantity": 2, "Buyer Invoice Amount": "560", "Buyer Invoice Date": "2026-11-29 00:00:00", mis_month: "2026-11-01" });
add("barm_flipkart_listings", { seller_sku_id: "SCG-B-1", selling_price: 400, product_title: "Gluco spark", stock_count: 100 });
// fk_returns: 3 returns this week in three date formats; one of them loaded twice.
const fr = (rid, oi, date, created) => add("fk_returns", { "Return ID": rid, "Order Item ID": oi, "Order ID": "OD:X", SKU: "SCG-B-1", Quantity: "1", "Return Requested Date": date, "Return Type": "customer_return", created_at: created });
fr("R1", "T1", "25-Nov-26", "2026-11-26 10:00:00+00");
fr("R1", "T1", "25-Nov-26", "2026-11-29 10:00:00+00"); // repeat load
fr("R2", "T2", "2026-11-26", "2026-11-29 10:00:00+00");
fr("R3", "T3", "27/11/2026", "2026-11-29 10:00:00+00");

// ── MEESHO (this week) ──
const ms = (status, sub, date, created) => add("meesho_barm_ord", { "Reason for Credit Entry": status, "Sub Order No": sub, "Order Date": date, SKU: "SCG-B-1", Quantity: "1", "Supplier Listed Price (Incl. GST + Commission)": "350", "Product Name": "Gluco spark", created_at: created });
const md = (status, sub, date, created) => add("barm_daily_ms_barm_orders", { order_status: status, sub_order_no: sub, report_date: date, sku: "SCG-B-1", quantity: 1, listed_price: 350, product_name: "Gluco spark", created_at: created });
for (let i = 0; i < 5; i++) ms("DELIVERED", `M${i}_1`, "2026-11-24", "2026-11-28 09:00:00+00");
// 2 sub-orders cancelled (daily upload, 27 Nov) — then a STALE meesho_barm_ord file (taken before the
// cancellation) is loaded on 28 Nov and still says READY_TO_SHIP.
for (let i = 0; i < 2; i++) { md("CANCELLED", `X${i}_1`, "2026-11-25", "2026-11-27T05:00:00.000+00:00"); ms("READY_TO_SHIP", `X${i}_1`, "2026-11-25", "2026-11-28 09:00:00+00"); }

// ── WEBSITE: WooCommerce (history) + Shopify live orders (barm_shopify_order_lines_live) ──
const woo = (num, ddmmyyyy, sku, name, qty, total) => add("barm_online_orders", { "Order Number": num, "Order Date": `${ddmmyyyy} 11:00:00`, "Order Status": "Received", SKU: sku, "Item Name": name, Quantity: String(qty), "Order Total Amount": String(total), "created at": "2026-10-30T00:00:00Z" });
["16", "17", "18", "19", "20"].forEach((d, i) => woo(`W${i}`, `${d}-10-2026`, "SCG-B-1", "Postpartum Kit", 1, 2699));
let shop = 0;
// Shopify through barm_shopify_orders_summary (one row per real order), as the Shopify tab reads it.
const shopify = (day, over = {}) => add("rpc/barm_shopify_orders_summary", {
  order_gid: `gid://shopify/Order/${++shop}`, order_name: `#${1000 + shop}`, order_number: 1000 + shop, order_date: day,
  order_created_at: `${day}T06:00:00+00:00`, is_cancelled: false, order_total_price: 5398, order_subtotal_price: 5398, order_total_tax: 0,
  order_total_shipping: 0, order_total_discounts: 0, item_quantity: 2,
  items: [{ title: "Postpartum kit", variant_title: null, sku: null, quantity: 2, refunded_quantity: 0, price: 2699, line_total: 5398 }], ...over,
});
for (const d of days("2026-10-23", "2026-10-29")) shopify(d); // one 2-unit order a day → mapped to SCG-B-1 by name
shopify("2026-10-25", { is_cancelled: true }); // cancelled — must not count
// Uploaded Shopify file rows are NOT a source any more — must be ignored.
add("barm_daily_google_orders", { invoice: "SHOPIFY-2026-10-23-Postpartum kit", order_date: "2026-10-23", product_name: "Postpartum kit", quantity: 99, price: 2699 });

export const tables = T;
