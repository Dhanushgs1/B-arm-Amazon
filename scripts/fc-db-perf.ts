/* eslint-disable @typescript-eslint/no-explicit-any -- read-only diagnostic script over loosely typed API rows */
// Scratch (not shipped): the FC page's current request pattern against the live API, timed.
import { readFileSync } from "node:fs";
const env = Object.fromEntries(readFileSync(process.argv[2], "utf8").split(/\n/).filter((l) => l.includes("=")).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).trim()]));
const U = env.NEXT_PUBLIC_SUPABASE_URL, H = { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY, "Accept-Encoding": "gzip" };
const add = (s: string, n: number) => new Date(Date.parse(s + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
let calls = 0, bytes = 0;
const get = async (path: string) => { calls++; const r = await fetch(U + path, { headers: H }); const t = await r.text(); bytes += t.length; if (!r.ok) throw new Error(t); return JSON.parse(t); };
const from = "2026-09-01", to = "2026-12-07";
for (let run = 1; run <= 3; run++) {
  calls = 0; bytes = 0;
  const t0 = performance.now();
  const chunks: [string, string][] = []; for (let d = from; d <= to; d = add(d, 2)) chunks.push([d, add(d, 1) > to ? to : add(d, 1)]);
  let next = 0, lines = 0;
  const worker = async () => { while (next < chunks.length) { const [a, b] = chunks[next++]; lines += (await get(`/rest/v1/rpc/fc_sales_lines?p_from=${a}&p_to=${b}`)).length; } };
  const side = (async () => {
    for (let o = 0; ; o += 1000) { const r = await get(`/rest/v1/fc_sku_product_map?select=sku,product&order=sku&offset=${o}&limit=1000`); if (r.length < 1000) break; }
    await get(`/rest/v1/fc_products?select=product&active=eq.true&order=product`);
    await get(`/rest/v1/rpc/fc_source_dates`);
    await get(`/rest/v1/fc_products?select=product`);
    for (let o = 0; ; o += 1000) { const r = await get(`/rest/v1/fc_sku_product_map?select=product&order=sku&offset=${o}&limit=1000`); if (r.length < 1000) break; }
  })();
  await Promise.all([...Array.from({ length: 6 }, worker), side]);
  console.log(`run ${run}: ${calls} requests, ${lines} lines, ${(bytes / 1e6).toFixed(1)} MB, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}
