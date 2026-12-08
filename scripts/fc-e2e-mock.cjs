// Mocked-Supabase browser test from the historical phase (expects a mock data file and routes; see handover). DASHBOARD_PASSWORD=<local test password>.
const { chromium } = require('playwright');
const fs = require('fs');
const XLSX = require('/home/user/B-arm-Amazon/node_modules/xlsx');
const S = process.env.FC_MOCK_DIR || '.'; // folder holding mock.json (workbook lines + seed map; not committed: client data)
const mock = JSON.parse(fs.readFileSync(S + '/mock.json', 'utf8'));
(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1600, height: 1000 } });
  await ctx.addInitScript(() => { localStorage.setItem('ppcUser', 'Barm'); localStorage.setItem('ppcKeySlot', 'B'); });
  const page = await ctx.newPage();
  const calls = { lines: 0, rows: 0 };
  await page.route('https://fake-barm.supabase.co/**', async (route) => {
    const u = new URL(route.request().url());
    const json = (body, headers = {}) => route.fulfill({ status: 200, contentType: 'application/json', headers, body: JSON.stringify(body) });
    if (u.pathname.endsWith('/rpc/fc_sales_lines')) {
      const a = u.searchParams.get('p_from'), b = u.searchParams.get('p_to');
      const rows = mock.lines.filter((l) => l.day >= a && l.day <= b);
      calls.lines++; calls.rows += rows.length;
      return json(rows);
    }
    if (u.pathname.endsWith('/rpc/fc_source_dates')) return json([
      { channel: 'amazon', source: 'amazon_orders', max_day: '2026-10-31' }, { channel: 'flipkart', source: 'x', max_day: '2026-10-31' },
      { channel: 'meesho', source: 'x', max_day: '2026-10-31' }, { channel: 'website', source: 'x', max_day: '2026-10-31' }, { channel: 'sellerflex', source: 'x', max_day: '2026-10-31' }]);
    if (u.pathname.endsWith('/fc_sku_product_map')) {
      const off = Number(u.searchParams.get('offset') || 0), lim = Number(u.searchParams.get('limit') || 1000);
      let rows = mock.map;
      const rh = route.request().headers()['range'];
      if (rh) { const [x, y] = rh.split('-').map(Number); return json(rows.slice(x, y + 1)); }
      return json(rows.slice(off, off + lim));
    }
    if (u.pathname.endsWith('/fc_products')) {
      if (u.searchParams.get('select') === 'product' && !u.searchParams.get('active')) return json(mock.products.map((p) => ({ product: p })));
      return json([...mock.products].sort().map((p) => ({ product: p })));
    }
    return json([]);
  });
  await page.goto('http://localhost:3123/');
  const r = await page.request.post('http://localhost:3123/api/auth/login', { data: { username: 'Barm', password: process.env.DASHBOARD_PASSWORD || '' } });
  console.log('login', r.status());
  await page.goto('http://localhost:3123/dashboard/inventory/fc-forecast', { waitUntil: 'domcontentloaded', timeout: 180000 });
  await page.waitForSelector('#fc-as-of', { timeout: 180000 });
  await page.waitForSelector('#fc-forecast-table tbody tr td', { timeout: 180000 });
  await page.fill('#fc-as-of', '2026-10-31');
  page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text().slice(0, 300)); }); try { await page.waitForSelector('#fc-forecast-table tbody tr td', { timeout: 90000 }); } catch (e) { await page.screenshot({ path: S + '/fc-fail.png' }); console.log('BODY', (await page.innerText('main').catch(() => page.innerText('body'))).slice(0, 1500)); console.log('calls', calls); process.exit(1); }
  await page.waitForTimeout(1500);
  await page.waitForFunction(() => [...document.querySelectorAll('#fc-forecast-table thead th')].some((t) => (t.textContent || '').startsWith('Aug')), null, { timeout: 180000 }); await page.waitForSelector('#fc-forecast-table tbody tr td', { timeout: 180000 }); await page.waitForTimeout(1000);
  console.log('rpc calls', calls);
  const head = await page.$$eval('#fc-forecast-table thead th', (t) => t.map((x) => x.innerText.replace(/\s+/g, ' ')));
  console.log('headers', head.slice(0, 8).join(' | '));
  const read = () => page.$$eval('#fc-forecast-table tbody tr', (trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.innerText.trim())));
  const cmp = (rows, label) => {
    const by = new Map(rows.map((r) => [r[0].replace(/new$/, '').trim().toLowerCase(), r]));
    let ok = 0, okPeak = 0, okL30 = 0; const bad = [];
    for (const f of mock.forecast) {
      const r = by.get(f.product.trim().toLowerCase());
      if (!r) { bad.push(['missing', f.product]); continue; }
      const num = (s) => (s === '#N/A' ? '#N/A' : Number(s.replace(/,/g, '')));
      if (num(r[7]) === f.minStock && num(r[6]) === f.max) ok++; else bad.push([f.product, f.peak, f.max, f.minStock, r.slice(1, 8)]);
      if (num(r[4]) === f.peak) okPeak++;
      if (num(r[5]) === f.last30) okL30++;
    }
    console.log(label, 'rows on page', rows.length, '| max+min stock match', ok, '/', mock.forecast.length, '| peak match', okPeak, '| last30 match', okL30, bad.slice(0, 4));
    return by;
  };
  const excelRows = await read(); cmp(excelRows, 'EXCEL MODE');
  console.log('extra rows (step 7):', excelRows.filter((r) => /new$/.test(r[0])).map((r) => r[0]));
  console.log('stage panel:', (await page.innerText('#fc-stages summary')).replace(/\s+/g, ' '));
  console.log('mode diff box:', (await page.$('#fc-mode-diff')) ? (await page.innerText('#fc-mode-diff')).slice(0, 300) : 'none');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('text=Download xlsx')]);
  const path = S + '/download.xlsx'; await dl.saveAs(path);
  const wb = XLSX.read(fs.readFileSync(path));
  console.log('download', dl.suggestedFilename(), 'sheets:', wb.SheetNames.join(' / '));
  const fcs = XLSX.utils.sheet_to_json(wb.Sheets['FORECAST SHEET'], { header: 1 });
  const pageBy = new Map(excelRows.map((r) => [r[0].replace(/new$/, '').trim(), r]));
  let same = 0; for (const row of fcs.slice(1)) { const r = pageBy.get(String(row[0]).trim()); const v = (s) => (s === '#N/A' ? '#N/A' : Number(s.replace(/,/g, ''))); const e = (x) => (typeof x === 'number' ? x : '#N/A'); if (r && v(r[7]) === e(row[4]) && v(r[4]) === e(row[1])) same++; }
  console.log('download FORECAST SHEET rows', fcs.length - 1, 'equal to page', same, 'formula B2:', wb.Sheets['FORECAST SHEET'].B2.f);
  console.log('ALL IN ONE rows', XLSX.utils.sheet_to_json(wb.Sheets['ALL IN ONE'], { header: 1 }).length - 1, 'ALL IN ONE(30days)', XLSX.utils.sheet_to_json(wb.Sheets['ALL IN ONE(30days)'], { header: 1 }).length - 1);
  await page.click('#fc-lookup-mode >> text=Cleaned'); await page.waitForTimeout(800);
  const cl = await read(); cmp(cl, 'CLEANED MODE');
  await page.click('#fc-lookup-mode >> text=As the Excel sheet'); await page.waitForTimeout(3000); console.log('KPIs', (await page.innerText('.grid')).replace(/\s+/g, ' ').slice(0, 300));
  await page.screenshot({ path: S + '/fc-page.png', fullPage: false });
  await page.click('#fc-stages summary'); await page.locator('#fc-unmapped').scrollIntoViewIfNeeded();
  await page.screenshot({ path: S + '/fc-page-bottom.png', fullPage: false });
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
