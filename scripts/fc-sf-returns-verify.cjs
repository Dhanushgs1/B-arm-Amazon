// Verifies the Seller Flex (amazon_seller_flex_return) design against the approved results in
// supabase/proposed/fc_sellerflex_returns/expected_results.json. Read-only.
//   node scripts/fc-sf-returns-verify.cjs [--simulate]
// Default: reads fc_sales_lines from the database (run AFTER the migration). --simulate: builds the Seller Flex lines
// client-side with the same dedupe function as the page, so the numbers can be checked BEFORE the migration.
const path = require("path"), fs = require("fs");
const root = path.join(__dirname, "..");
fs.readFileSync(path.join(root, ".env.local"), "utf8").split(/\r?\n/).forEach((l) => { const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, ""); });
const jiti = require(path.join(root, "node_modules/jiti"))(root + "/x.js", { alias: { "@": path.join(root, "src") }, fsCache: false, interopDefault: true });
const A = jiti(path.join(root, "src/lib/amazonReportUpload.ts"));
const D = jiti(path.join(root, "src/lib/fcForecastData.ts")), R = jiti(path.join(root, "src/lib/fcForecastRun.ts")), RD = jiti(path.join(root, "src/lib/fcReturnsDates.ts"));
const exp = JSON.parse(fs.readFileSync(path.join(root, "supabase/proposed/fc_sellerflex_returns/expected_results.json"), "utf8"));
(async () => {
  const simulate = process.argv.includes("--simulate");
  const [map, products] = await Promise.all([D.fetchFcMap(), D.fetchFcProductList()]);
  let lines;
  if (simulate) {
    // fetchFcLines refuses while the database still reports the old source: read the RPC directly instead.
    const raw = await A.supabasePublic.rpc("fc_sales_lines_json", { p_from: "2026-08-01", p_to: exp.asOf }, { get: true });
    const cur = (raw.data || []).map((r) => ({ date: String(r.day).slice(0, 10), channel: r.channel, sku: r.sku, title: r.title, qty: Number(r.units || 0) }));
    const rows = [];
    for (let f = 0; ; f += 1000) { const r = await A.supabasePublic.from("amazon_seller_flex_return").select('"Shipment ID","mSKU","Units","Pick -up date"').range(f, f + 999); if (r.error) throw r.error; rows.push(...r.data); if (r.data.length < 1000) break; }
    const d = RD.dedupeSellerFlexReturns(rows.map((x) => ({ shipmentId: x["Shipment ID"], msku: x["mSKU"], units: x["Units"], pickup: x["Pick -up date"] })));
    lines = [...cur.filter((l) => l.channel !== "sellerflex"), ...d.lines.map((l) => ({ date: l.date, channel: "sellerflex", sku: l.sku, title: null, qty: l.units }))];
  } else {
    lines = await D.fetchFcLines("2026-08-01", exp.asOf);
  }
  const run = R.runFcForecast({ asOf: exp.asOf, lines, map, products }), w = run.windows;
  const sf30 = lines.filter((l) => l.channel === "sellerflex" && l.date >= w.last30[0] && l.date <= w.last30[1]).reduce((a, l) => a + l.qty, 0);
  const total = run.excel.forecast.reduce((a, x) => a + (x.minStock === "#N/A" ? 0 : x.minStock), 0);
  const got = new Map(run.excel.forecast.map((x) => [x.product, x.minStock]));
  const bad = exp.changedProducts.filter((c) => got.get(c.product) !== c.after);
  const checks = [
    ["Seller Flex last 30 days = " + exp.sellerFlexLast30After, sf30 === exp.sellerFlexLast30After, sf30],
    ["Total minimum stock = " + exp.totalMinStockAfter, total === exp.totalMinStockAfter, total],
    ["23 changed products match expected after-values", bad.length === 0 && exp.changedProducts.length === 23, bad.length ? JSON.stringify(bad.slice(0, 3)) : "all 23 match"],
  ];
  for (const [n, ok, v] of checks) console.log(ok ? "PASS" : "FAIL", n, "->", v);
  process.exit(checks.every((c) => c[1]) ? 0 : 1);
})().catch((e) => { console.log("FAIL", e.message); process.exit(1); });
