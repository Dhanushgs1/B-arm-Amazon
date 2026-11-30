// Self-test of the Weekly / Monthly Sales Report (/api/channel-sales-report) for all four marketplaces
// on SYNTHETIC data in the in-memory fake database. Calls the real route handler. Every mail it tries
// to send is CAPTURED here and never leaves the machine; nothing is written anywhere real.
//
//   APP_ROOT=$PWD node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/report-selftest.mjs
process.env.NEXT_PUBLIC_SUPABASE_URL ||= "http://fake.supabase.local";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= "anon";
process.env.INTERNAL_API_SECRET = "selftest-secret";
process.env.APP_INTERNAL_ORIGIN = "http://app.selftest.local";
delete process.env.EMAIL_SENDING_PAUSED;
const { installFakeDb } = await import("./fake-db.mjs");
const { tables } = await import("./selftest-fixtures.mjs");
tables.email_settings = [{ id: 1, key_slot: "B", settings: { notifEmail: "team-lead@example.com", ccEmail: "team2@example.com" } }];
tables.email_log = [];
installFakeDb(tables);
const dbFetch = globalThis.fetch;
const sent = [];
globalThis.fetch = async (input, init = {}) => {
  const url = String(typeof input === "string" ? input : input.url);
  if (url.startsWith("http://app.selftest.local/api/send-email")) {
    const body = JSON.parse(init.body);
    sent.push(body);
    // what /api/send-email itself logs after a successful send
    tables.email_log.push({ id: tables.email_log.length + 1, subject: body.subject, to_addr: body.to, cc_addr: body.cc || "", status: "sent", created_at: new Date().toISOString() });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (!url.startsWith("http://fake.supabase.local")) throw new Error(`selftest blocked an outside request: ${url}`);
  return dbFetch(input, init);
};

const ROOT = process.env.APP_ROOT || process.cwd();
const { default: handler } = await import(`${ROOT}/src/pages/api/channel-sales-report.ts`);
const { createRequire } = await import("node:module");
const XLSX = createRequire(`${ROOT}/package.json`)("xlsx-js-style");

async function call(body) {
  let status = 200, json;
  const res = { status(s) { status = s; return this; }, json(j) { json = j; return this; } };
  await handler({ method: "POST", headers: { "x-m360-internal": "selftest-secret" }, body }, res);
  return { status, ...json };
}
const sheet = (b64, name) => XLSX.utils.sheet_to_json(XLSX.read(Buffer.from(b64, "base64"), { type: "buffer" }).Sheets[name], { header: 1 });

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { if (ok) pass++; else fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`); };
// Weekly = Friday–Thursday: any end date snaps to its Thursday, so 29 Nov → Fri 20 – Thu 26 Nov.
const W = { period: "weekly", endDate: "2026-11-29" };

// 1. Report figures — the planted right answers (same as selftest.mjs).
const expect = {
  amazon: { units: 15, netSales: 6500, allReturns: 2 },
  flipkart: { units: 15, grossSales: 6000, orders: 8, allReturns: 2 }, // the 27 Nov return falls in the next Fri–Thu week
  meesho: { units: 5, grossSales: 1750 },
};
for (const [ch, want] of Object.entries(expect)) {
  const r = await call({ channel: ch, ...W, action: "download" });
  check(`${ch} weekly download returns a workbook`, r.status === 200 && !!r.content, JSON.stringify(r).slice(0, 200));
  for (const [k, v] of Object.entries(want)) check(`${ch} weekly ${k} = ${v}`, Math.round(r.current[k]) === v, `got ${r.current[k]}`);
  if (ch === "flipkart") {
    check("flipkart: no invoice figures (Sales = listing price × units)", r.current.invoice === undefined, JSON.stringify(r.current.invoice));
    const sm = sheet(r.content, "Executive Dashboard");
    check("flipkart Executive Dashboard: Gross sales ₹6,000 and no invoice lines", sm.some((row) => row[0] === "Gross sales (before returns)" && row[2] === 6000) && !sm.some((row) => /invoice/i.test(String(row[0]))));
  }
  // the Executive Dashboard and the Sales sheet's TOTAL row agree with the figures returned
  const label = { amazon: "Amazon", flipkart: "Flipkart", meesho: "Meesho", website: "Website" }[ch];
  const s = sheet(r.content, "Executive Dashboard");
  const net = s.find((row) => String(row[0]).startsWith("Net sales (after returns)"));
  check(`${ch} Executive Dashboard net sales = returned figure`, net && Math.round(net[2]) === Math.round(r.current.netSales), JSON.stringify(net));
  const k = sheet(r.content, `${label} Sales`);
  const ni = k[0].indexOf("Net sales");
  const total = k.find((row) => row[0] === "TOTAL");
  const sumNet = k.slice(1).filter((row) => row[0] !== "TOTAL").reduce((a, row) => a + (Number(row[ni]) || 0), 0);
  check(`${ch} ${label} Sales TOTAL = sum of SKU rows = returned net sales (±₹1 rounding)`, total && Math.abs(total[ni] - Math.round(r.current.netSales)) <= 1 && Math.abs(sumNet - r.current.netSales) <= k.length, `${total?.[ni]} vs ${sumNet} vs ${r.current.netSales}`);
  check(`${ch} six sheets in order`, JSON.stringify(XLSX.read(Buffer.from(r.content, "base64"), { type: "buffer" }).SheetNames) === JSON.stringify(["Executive Dashboard", "CEO Decision Center", "Growth Summary", "Category Breakdown", `${label} Sales`, "Notes"]));
  // every product named on the CEO Decision Center is a real row on the Sales sheet
  const names = new Set(k.slice(1).flatMap((row) => [row[1], `${row[1]} (${row[0]})`]));
  const ceo = sheet(r.content, "CEO Decision Center").filter((row) => ["High", "Medium", "Low"].includes(row[0]));
  check(`${ch} CEO Decision Center items are real products (${ceo.length} item(s))`, ceo.every((row) => names.has(row[1])), JSON.stringify(ceo.map((row) => row[1])));
}
const web = await call({ channel: "website", period: "monthly", month: "2026-10", action: "download" });
check("website monthly Oct 2026 gross sales = ₹37,786 (Shopify live 23–29 Oct only; WooCommerce excluded)", Math.round(web.current.grossSales) === 37786, `got ${web.current.grossSales}`);
check("website monthly Oct 2026 units = 14", web.current.units === 14, `got ${web.current.units}`);
check("monthly report compares with the previous month (Sep 2026)", web.windows.previous.label === "Sep 2026");
check("website monthly Oct orders = 7 Shopify orders and AOV is a number", web.current.orders === 7 && Math.round(web.current.aov) === Math.round(37786 / 7), JSON.stringify([web.current.orders, web.current.aov]));

// 2. Preview sends nothing; the only recipient is Dhanush.
const pv = await call({ channel: "flipkart", ...W, action: "preview" });
check("preview sends no mail", sent.length === 0);
check("test recipient = dhanush@stratai.io only", JSON.stringify(pv.to) === '["dhanush@stratai.io"]' && pv.cc.length === 0, JSON.stringify(pv.to));
check("test subject is marked [TEST]", pv.subject === "[TEST] B-ARM Flipkart Weekly Sales Report — 20.11.2026 to 26.11.2026", pv.subject);
check("mail body carries the TEST banner and the figures", pv.html.includes("TEST MAIL") && pv.html.includes("₹6,000") && pv.html.includes("20.11.2026"));
const bodyTo = await call({ channel: "flipkart", ...W, action: "preview", to: "attacker@example.com" });
check("a recipient passed in the request is ignored", !JSON.stringify(bodyTo.to).includes("attacker"));

// 3. Completeness: the sample week has days with no Flipkart data, so a plain send is REFUSED and nothing
//    goes out; preview says so. Only an explicit "send anyway with incomplete data" sends.
check("preview reports the data as incomplete, with the missing days", pv.completeness?.complete === false && /fk_orders has no Flipkart orders/.test(pv.completeness.reasons.join()), JSON.stringify(pv.completeness));
const s0 = await call({ channel: "flipkart", ...W, action: "send" });
check("send with incomplete data is HELD (409): the report is not sent", s0.status === 409 && s0.incomplete === true && s0.held === true && !sent.some((m) => m.subject === s0.subject), `${s0.status} ${sent.length}`);
check("…and ONE hold notice goes to Dhanush only, naming the report and the missing data", sent.length === 1 && sent[0].to === "dhanush@stratai.io" && !sent[0].cc && sent[0].subject === "HELD — B-ARM Flipkart Weekly Sales Report — 20.11.2026 to 26.11.2026 (data incomplete)" && /NOT sent/.test(sent[0].data.html) && /fk_orders has no Flipkart orders/.test(sent[0].data.html), JSON.stringify(sent.map((m) => m.subject)));
const s0b = await call({ channel: "flipkart", ...W, action: "send" });
check("a second held attempt the same day sends no second notice", s0b.status === 409 && sent.length === 1, `${sent.length}`);
sent.length = 0; // the checks below count report mails only
const s1 = await call({ channel: "flipkart", ...W, action: "send", sendIncomplete: true });
const dl = await call({ channel: "flipkart", ...W, action: "download" });
check("send mails exactly once", s1.status === 200 && s1.emailed && sent.length === 1, JSON.stringify(s1).slice(0, 200));
check("mail goes to Dhanush only", sent[0]?.to === "dhanush@stratai.io" && !sent[0]?.cc, sent[0]?.to);
check("attachment file name", sent[0]?.attachments?.[0]?.filename === "Flipkart_Weekly_Sales_Report_2026-11-20_to_2026-11-26.xlsx");
check("attachment = the downloaded workbook (every sheet identical)", XLSX.read(Buffer.from(dl.content, "base64"), { type: "buffer" }).SheetNames.every((n) => {
  const a = sheet(sent[0].attachments[0].content, n), b = sheet(dl.content, n);
  return JSON.stringify(a.filter((r) => !String(r[0]).startsWith("Data through"))) === JSON.stringify(b.filter((r) => !String(r[0]).startsWith("Data through")));
}));
check("mail carries the channel badge 'flipkart'", sent[0]?.data?.channel === "flipkart");

// 4. Duplicate prevention.
const s2 = await call({ channel: "flipkart", ...W, action: "send", sendIncomplete: true });
check("second send of the same report is refused (409) and nothing is sent", s2.status === 409 && s2.duplicate && sent.length === 1, `${s2.status} ${sent.length}`);
const s3 = await call({ channel: "flipkart", ...W, action: "send", resend: true, sendIncomplete: true });
check("an explicit 'send again' goes through once", s3.status === 200 && sent.length === 2);
const s4 = await call({ channel: "meesho", ...W, action: "send", sendIncomplete: true });
check("a different marketplace's report is not a duplicate", s4.status === 200 && sent.length === 3);

// 5. Team recipients come from saved Settings, not the request.
const team = await call({ channel: "amazon", ...W, action: "preview", recipients: "team" });
check("final (non-test) weekly/monthly mail = Dhanush only, NOT the saved Settings list (daily emails keep that), no [TEST] mark", team.to.join() === "dhanush@stratai.io" && team.cc.length === 0 && !team.subject.startsWith("[TEST]"), JSON.stringify([team.to, team.cc]));

// 6. Paused switch respected.
process.env.EMAIL_SENDING_PAUSED = "true";
const p = await call({ channel: "website", ...W, action: "send", sendIncomplete: true });
check("EMAIL_SENDING_PAUSED stops the send", p.status === 503 && sent.length === 3);
delete process.env.EMAIL_SENDING_PAUSED;

// 7. Monthly email: incomplete data is never sent — it waits, then is HELD with one notice to Dhanush.
{
  const { default: monthly } = await import(`${ROOT}/src/pages/api/monthly-sales-report.ts`);
  const callM = async (body) => { let status = 200, json; const res = { status(x) { status = x; return this; }, json(j) { json = j; return this; } };
    await monthly({ method: "POST", headers: { "x-m360-internal": "selftest-secret" }, body }, res); return { status, ...json }; };
  const before = sent.length;
  const wait = await callM({ to: "someone@example.com", today: "2026-12-05" });
  check("monthly: incomplete before the 10th → waits, nothing sent", wait.emailed === false && wait.decision?.action === "wait" && sent.length === before, JSON.stringify(wait).slice(0, 160));
  const hold = await callM({ to: "someone@example.com", today: "2026-12-10" });
  check("monthly: still incomplete on the 10th → HELD, report not sent, one notice to Dhanush", hold.held === true && hold.emailed === false && sent.length === before + 1 && sent[sent.length - 1].to === "dhanush@stratai.io" && sent[sent.length - 1].subject === "HELD — B-ARM Monthly Sales Report — Nov 2026 (data incomplete)", JSON.stringify(hold).slice(0, 200));
  const hold2 = await callM({ to: "someone@example.com", today: "2026-12-11" });
  check("monthly: next day → still held, no second notice", hold2.held === true && sent.length === before + 1);
}

// Amazon: returns one day behind with orders complete → PROVISIONAL (sendable), clearly labelled.
{
  const { buildChannelSalesWorkbook, channelReportMailHtml } = await import(`${ROOT}/src/lib/channelSalesReportExport.ts`);
  const { reportWindows } = await import(`${ROOT}/src/lib/channelSalesReportRules.ts`);
  const XLSX = (await import("xlsx-js-style")).default;
  const w = reportWindows("weekly", { today: "2026-11-30" });
  const p = (orders, ret) => ({ orders, allReturns: ret, returns: ret, totalOrders: orders - ret, price: 500, totalSales: 500 * (orders - ret), grossSales: 500 * orders });
  const data = { dataPulledAt: "2026-11-30", dataThrough: "2026-11-26", catBySku: new Map([["A1", "Cat"]]), orderIdsBySkuPeriod: new Map(),
    returnCoverageWarnings: ["⚠ READ THIS FIRST — AM returns (amazon_returns) only reaches 25.11.2026, but this report runs to 26.11.2026."],
    visibleRows: [{ sku: "A1", name: "Alpha", periods: { [w.previous.key]: p(10, 1), [w.current.key]: p(12, 2) } }] };
  const built = buildChannelSalesWorkbook({ channel: "amazon", windows: w, data, accountName: "B-ARM" });
  const dash = XLSX.utils.sheet_to_json(built.wb.Sheets["Executive Dashboard"], { header: 1 }).map((r) => r.join(" | ")).join("\n");
  check("amazon provisional: cutoff 25.11.2026 recorded", built.provisionalReturnsThrough === "2026-11-25");
  check("amazon provisional: dashboard states the returns cutoff date", /PROVISIONAL — returns data cutoff 25\.11\.2026/.test(dash), dash.slice(0, 400));
  check("amazon provisional: net sales and return metrics labelled PROVISIONAL", /Net sales \(after returns\) — PROVISIONAL/.test(dash) && /Returns \(units\) — PROVISIONAL/.test(dash) && /Return rate — PROVISIONAL/.test(dash));
  check("amazon provisional: units / gross not marked provisional", !/Units ordered — PROVISIONAL|Gross sales[^\n]*PROVISIONAL/.test(dash));
  const html = channelReportMailHtml({ channel: "amazon", windows: w, built, warnings: data.returnCoverageWarnings, accountName: "B-ARM", test: false });
  check("amazon provisional: email banner with cutoff + provisional rows", html.includes("PROVISIONAL:") && html.includes("25.11.2026") && html.includes("Net sales (provisional)") && html.includes("All returns (provisional)"));
  const full = buildChannelSalesWorkbook({ channel: "amazon", windows: w, data: { ...data, returnCoverageWarnings: [] }, accountName: "B-ARM" });
  check("amazon complete returns: no PROVISIONAL marking", full.provisionalReturnsThrough === null && !JSON.stringify(XLSX.utils.sheet_to_json(full.wb.Sheets["Executive Dashboard"], { header: 1 })).includes("PROVISIONAL"));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
