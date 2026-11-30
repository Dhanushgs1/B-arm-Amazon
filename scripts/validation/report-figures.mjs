// READ-ONLY. Prints the weekly and monthly figures every report computes, for Oct and Nov 2026, from
// the REAL database — run it once on the old code and once on the new code and diff the two CSVs, then
// put them next to the client's ERP MIS. Every request that is not a read (POST/PATCH/PUT/DELETE) is
// refused before it leaves the machine, so this script cannot change any record.
//
//   # new code (this checkout)
//   NEXT_PUBLIC_SUPABASE_URL=… NEXT_PUBLIC_SUPABASE_ANON_KEY=… APP_ROOT=$PWD \
//     node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/report-figures.mjs > after.csv
//   # old code: git worktree add ../before <old-commit> && ln -s $PWD/node_modules ../before/
//   … APP_ROOT=$PWD/../before node … scripts/validation/report-figures.mjs > before.csv
//
// Optional: FROM=2026-09-28 TO=2026-11-29 (weeks are Monday–Sunday, as the weekly email uses).
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const method = String(init.method || (typeof input === "object" && input.method) || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") throw new Error(`report-figures.mjs is read-only — refused ${method} ${String(input.url || input)}`);
  return realFetch(input, init);
};
if (!process.env.NEXT_PUBLIC_SUPABASE_URL) throw new Error("Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY (the dashboard's own Supabase project).");
const ROOT = process.env.APP_ROOT || process.cwd();
const L = (p) => import(`${ROOT}/src/lib/${p}.ts`);
const FROM = process.env.FROM || "2026-09-28", TO = process.env.TO || "2026-11-29";
const day = (d, n) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const periods = [];
for (let s = FROM; day(s, 6) <= TO; s = day(s, 7)) periods.push({ kind: "week", label: `W ${s}`, start: s, end: day(s, 6) });
periods.push({ kind: "month", label: "Oct 2026", start: "2026-10-01", end: "2026-10-31" });
periods.push({ kind: "month", label: "Nov 2026", start: "2026-11-01", end: TO < "2026-11-30" ? TO : "2026-11-30" });

const r0 = (n) => (n == null ? "" : Math.round(n * 100) / 100);
const rows = [["platform", "period", "start", "end", "units", "distinct_orders", "all_returns", "net_units", "sales", "sales_basis", "notes"]];
const push = (...r) => rows.push(r.map((v) => (v == null ? "" : String(v).replace(/[\n,]/g, " "))));

const { loadAmazonSkuPeriodData } = await L("amazonSkuPeriodData");
const cs = await L("channelSummary");
for (const p of periods) {
  const one = [{ label: p.label, start: p.start, end: p.end }];
  const a = await loadAmazonSkuPeriodData({ periods: one, includeAds: false });
  const t = a.periodTotals[0];
  const ids = new Set(); a.visibleRows.forEach((r) => a.orderIdsBySkuPeriod.get(`${r.sku}|${p.label}`)?.forEach((i) => ids.add(i)));
  push("Amazon", p.label, p.start, p.end, t.orders, ids.size, t.allReturns, t.totalOrders, r0(t.totalSales), "net of returns (Total Sales)", a.returnCoverageWarnings.filter((w) => /MIS|ERP|only reach/.test(w)).join(" | "));
  const fk = await cs.fetchFlipkartOrderSummary(p.start, p.end);
  push("Flipkart", p.label, p.start, p.end, fk.current.units, fk.current.orders, fk.current.allReturns, fk.current.netOrders, r0(fk.current.sales), "listing price x units (gross)", "");
  const ms = await cs.fetchMeeshoSummary(p.start, p.end);
  push("Meesho", p.label, p.start, p.end, ms.current.units, ms.current.orders, ms.current.allReturns, ms.current.netOrders, r0(ms.current.sales), "qty x listed price (gross)", "");
  const web = await cs.fetchBarmSummary(p.start, p.end);
  push("Website", p.label, p.start, p.end, web.current.units, web.current.orders, "", web.current.netOrders, r0(web.current.sales), "Shopify Total sales / Woo Order Total", "");
}
console.log(rows.map((r) => r.join(",")).join("\n"));
