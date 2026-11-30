// READ-ONLY. Breaks a Flipkart month down step by step, to explain the gap between the dashboard's
// de-duplicated Flipkart sales and the client's ERP MIS (₹27.5L vs ₹21.3L). Every non-read request is
// refused, so it cannot change any record.
//
//   NEXT_PUBLIC_SUPABASE_URL=… NEXT_PUBLIC_SUPABASE_ANON_KEY=… APP_ROOT=$PWD START=2026-10-01 END=2026-10-31 \
//     node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/flipkart-gap-diagnostics.mjs
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const method = String(init.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") throw new Error(`read-only — refused ${method}`);
  return realFetch(input, init);
};
const ROOT = process.env.APP_ROOT || process.cwd();
const L = (p) => import(`${ROOT}/src/lib/${p}.ts`);
const START = process.env.START || "2026-10-01", END = process.env.END || "2026-10-31";
const { fetchMisFkOrders, fetchMisFkReturns } = await L("misAdapters");
const { dedupeFkOrderLines, isFkCancelled, fkStatusRank } = await L("flipkartOrderRules");
const { dedupeFkReturns } = await L("flipkartReturnRules");
const { fetchAllRows } = await L("amazonReportShared");
const { fetchMasterSkuidMap, buildMasterSkuidResolver, gstMultiplierFromTax } = await L("masterProductSkuid");

const raw = await fetchMisFkOrders((q) => q.gte("order_date", START).lte("order_date", END));
const { rows, stats } = dedupeFkOrderLines(raw);
const listings = await fetchAllRows("barm_flipkart_listings", (q) => q);
const price = new Map(); listings.forEach((r) => { const s = String(r.seller_sku_id || "").trim(); if (s && Number(r.selling_price) > 0 && !price.has(s)) price.set(s, Number(r.selling_price)); });
const { resolveTax } = buildMasterSkuidResolver(await fetchMasterSkuidMap());
const units = (rs) => rs.reduce((a, r) => a + (Number(r.quantity) || 0), 0);
const value = (rs) => rs.reduce((a, r) => a + (Number(r.quantity) || 0) * (price.get(r.sku) || 0), 0);
const exGst = (rs) => rs.reduce((a, r) => a + ((Number(r.quantity) || 0) * (price.get(r.sku) || 0)) / gstMultiplierFromTax(resolveTax(r.sku)), 0);
const invoiceKey = raw.length ? Object.keys(raw[0].raw || {}).find((k) => /invoice.*amount|amount.*invoice/i.test(k)) : undefined;
const invoice = (rs) => (invoiceKey ? rs.reduce((a, r) => a + (Number(String(r.raw?.[invoiceKey] ?? "").replace(/[^0-9.-]/g, "")) || 0), 0) : null);
const live = rows.filter((r) => !isFkCancelled(r.order_item_status));
const returned = live.filter((r) => fkStatusRank(r.order_item_status) >= 6 && !isFkCancelled(r.order_item_status));
const notReturned = live.filter((r) => !returned.includes(r));
const noPrice = live.filter((r) => !price.get(r.sku));
const ret = dedupeFkReturns(await fetchMisFkReturns((q) => q.gte("return_requested_date", START).lte("return_requested_date", END))).rows;
const inr = (n) => (n == null ? "n/a" : "₹" + Math.round(n).toLocaleString("en-IN"));
const lines = [
  [`Flipkart ${START} … ${END}`, ""],
  ["raw fk_orders rows", raw.length],
  ["  after de-dup (one per order line, latest status)", stats.output, `(${stats.olderSnapshots} older copies, ${stats.exactRepeats} repeats, ${stats.skeletons} skeletons, ${stats.unstampedConflicts} unstamped conflicts)`],
  ["A. gross units, non-cancelled", units(live)],
  ["A. value = listing price × units (dashboard basis)", inr(value(live))],
  ["   units with NO listing price (value 0)", units(noPrice)],
  ["B. minus lines whose latest status is a return (RETURN_*/RETURNED)", inr(value(notReturned)), `${units(returned)} units`],
  ["C. A without GST (per-SKU GST from master_product_skuid)", inr(exGst(live))],
  ["D. B without GST", inr(exGst(notReturned))],
  [`E. raw invoice amount (${invoiceKey || "no invoice column in fk_orders"})`, inr(invoice(live))],
  ["F. returns report units requested in window", units(ret)],
  ["", ""],
  ["Read: if ERP MIS ≈ D, the gap is GST + returns; ≈ C, GST only; ≈ E, the listing price differs from the selling price (offers/discounts).", ""],
];
console.log(lines.map((l) => l.join("  ")).join("\n"));
