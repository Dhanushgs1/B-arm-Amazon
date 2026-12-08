// Usage: start the app locally (DASHBOARD_PASSWORD=<local test password> next start -p 3123), then DASHBOARD_PASSWORD=<same> node scripts/fc-e2e-live.cjs <out dir>
// Read-only browser check of the FC Forecast page against the live B-ARM Supabase (no Approve, no Upload clicks).
const { chromium } = require('playwright');
(async () => {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const browser = await chromium.launch({ proxy: proxy ? { server: proxy, bypass: 'localhost,127.0.0.1' } : undefined });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1500, height: 1000 } });
  await ctx.addInitScript(() => { localStorage.setItem('ppcUser', 'Barm'); localStorage.setItem('ppcKeySlot', 'B'); });
  const page = await ctx.newPage();
  const sb = [];
  const writes = [];
  page.on('request', (r) => { if (r.url().includes('supabase.co')) { sb.push(r.url().replace(/^https:\/\/[^/]+/, '').slice(0, 70)); if (!['GET', 'HEAD'].includes(r.method())) writes.push(r.method() + ' ' + r.url()); } });
  const login = await page.request.post('http://localhost:3123/api/auth/login', { data: { username: 'Barm', password: process.env.DASHBOARD_PASSWORD || '' } });
  console.log('login', login.status());
  for (let run = 1; run <= 2; run++) {
    sb.length = 0;
    const t0 = Date.now();
    await page.goto('http://localhost:3123/dashboard/inventory/fc-forecast', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#fc-forecast-table tbody tr', { timeout: 120000 });
    const ms = Date.now() - t0;
    const rows = await page.locator('#fc-forecast-table tbody tr').count();
    const fc = sb.filter((u) => /fc_|rpc/.test(u));
    console.log(`load ${run}: table ready in ${(ms / 1000).toFixed(1)} s; ${rows} products; ${sb.length} Supabase requests (${fc.filter((u) => u.includes('fc_sales_lines')).length} sales-line reads, ${fc.filter((u) => u.includes('fc_sales_lines_json')).length} bulk)`);
  }
  console.log('kinds:', [...new Set(sb.map((u) => u.split('?')[0]))].join(' | '));
  await page.waitForTimeout(3000);
  const kpis = await page.locator('.grid >> text=/Products|Total minimum stock|Last 30 days sold|#N\\/A SKUs/').count();
  const head = (await page.locator('#fc-forecast-table thead').textContent()).replace(/\s+/g, ' ');
  console.log('header:', head.slice(0, 160));
  const first = (await page.locator('#fc-forecast-table tbody tr').first().innerText()).replace(/\s+/g, ' | ');
  console.log('first row (sorted by min stock):', first);
  await page.screenshot({ path: process.argv[2] + '/fc-real-top.png' });
  // Approval flow: fill one product, Review — do NOT approve
  const inputs = page.locator('#fc-unmapped input[list="fc-product-names"]');
  console.log('unmapped rows with an input:', await inputs.count());
  if (await inputs.count()) {
    await inputs.first().fill('Alpha test product (not saved)');
    await page.click('#fc-review-mappings');
    await page.waitForSelector('#fc-mapping-review');
    console.log('review panel:', (await page.locator('#fc-mapping-review').innerText()).replace(/\s+/g, ' ').slice(0, 300));
    await page.locator('#fc-mapping-review').screenshot({ path: process.argv[2] + '/fc-real-review.png' });
    await page.click('text=Back');
  }
  await page.waitForSelector('#fc-weekly');
  console.log('weekly panel:', (await page.locator('#fc-weekly').innerText()).replace(/\s+/g, ' ').slice(0, 300));
  await page.locator('#fc-weekly').screenshot({ path: process.argv[2] + '/fc-real-weekly.png' });
  // Download and compare to the table
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('text=Download xlsx')]);
  await dl.saveAs(process.argv[2] + '/fc-real-download.xlsx');
  console.log('download:', dl.suggestedFilename());
  console.log('non-GET Supabase requests during the whole check:', writes.length ? writes : 'none');
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
