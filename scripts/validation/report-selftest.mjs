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
const W = { period: "weekly", endDate: "2026-11-29" };

// 1. Report figures — the planted right answers (same as selftest.mjs).
const expect = {
  amazon: { units: 15, netSales: 6500, allReturns: 2 },
  flipkart: { units: 20, grossSales: 8000, orders: 10, allReturns: 3 },
  meesho: { units: 5, grossSales: 1750 },
};
for (const [ch, want] of Object.entries(expect)) {
  const r = await call({ channel: ch, ...W, action: "download" });
  check(`${ch} weekly download returns a workbook`, r.status === 200 && !!r.content, JSON.stringify(r).slice(0, 200));
  for (const [k, v] of Object.entries(want)) check(`${ch} weekly ${k} = ${v}`, Math.round(r.current[k]) === v, `got ${r.current[k]}`);
  if (ch === "flipkart") {
    check("flipkart invoiced sales = ₹3,640; 7 units without invoice (₹2,800 at listing) flagged", r.current.invoice?.sales === 3640 && r.current.invoice?.missingUnits === 7 && r.current.invoice?.missingValue === 2800, JSON.stringify(r.current.invoice));
    const sm = sheet(r.content, "Summary");
    check("flipkart Summary sheet has the invoiced revenue line and the listing line", sm.some((row) => row[0] === "Invoiced sales (₹) — revenue" && row[2] === 3640) && sm.some((row) => row[0] === "Order value at listing price (₹)" && row[2] === 8000));
  }
  // the workbook's own Summary and TOTAL row agree with the figures returned
  const s = sheet(r.content, "Summary");
  const net = s.find((row) => row[0] === "Net sales (₹)");
  check(`${ch} Summary sheet net sales = returned figure`, net && Math.round(net[2]) === Math.round(r.current.netSales), JSON.stringify(net));
  const k = sheet(r.content, "SKU-wise");
  const total = k.find((row) => row[0] === "TOTAL");
  const sumNet = k.slice(1).filter((row) => row[0] !== "TOTAL").reduce((a, row) => a + (Number(row[11]) || 0), 0);
  check(`${ch} SKU-wise TOTAL = sum of SKU rows`, total && Math.abs(total[11] - sumNet) < 0.01 && Math.abs(total[11] - r.current.netSales) < 0.01, `${total?.[11]} vs ${sumNet}`);
  check(`${ch} sheets: Summary, SKU-wise, Department, Notes`, JSON.stringify(XLSX.read(Buffer.from(r.content, "base64"), { type: "buffer" }).SheetNames) === '["Summary","SKU-wise","Department","Notes"]');
}
const web = await call({ channel: "website", period: "monthly", month: "2026-10", action: "download" });
check("website monthly Oct 2026 gross sales = ₹37,786 (Shopify live 23–29 Oct only; WooCommerce excluded)", Math.round(web.current.grossSales) === 37786, `got ${web.current.grossSales}`);
check("website monthly Oct 2026 units = 14", web.current.units === 14, `got ${web.current.units}`);
check("monthly report compares with the previous month (Sep 2026)", web.windows.previous.label === "Sep 2026");
check("website monthly Oct orders = 7 Shopify orders and AOV is a number", web.current.orders === 7 && Math.round(web.current.aov) === Math.round(37786 / 7), JSON.stringify([web.current.orders, web.current.aov]));

// 2. Preview sends nothing; recipients are the two test addresses only.
const pv = await call({ channel: "flipkart", ...W, action: "preview" });
check("preview sends no mail", sent.length === 0);
check("test recipients = kaviyapriyabarm@gmail.com, akshaya.v@b-arm.com only", JSON.stringify(pv.to) === '["kaviyapriyabarm@gmail.com","akshaya.v@b-arm.com"]' && pv.cc.length === 0, JSON.stringify(pv.to));
check("test subject is marked [TEST]", pv.subject === "[TEST] B-ARM Flipkart Weekly Sales Report — 23.11.2026 to 29.11.2026", pv.subject);
check("mail body carries the TEST banner and the figures", pv.html.includes("TEST MAIL") && pv.html.includes("₹8,000") && pv.html.includes("23.11.2026"));
const bodyTo = await call({ channel: "flipkart", ...W, action: "preview", to: "attacker@example.com" });
check("a recipient passed in the request is ignored", !JSON.stringify(bodyTo.to).includes("attacker"));

// 3. Send: one mail, the same workbook as the download, to the test addresses.
const s1 = await call({ channel: "flipkart", ...W, action: "send" });
const dl = await call({ channel: "flipkart", ...W, action: "download" });
check("send mails exactly once", s1.status === 200 && s1.emailed && sent.length === 1, JSON.stringify(s1).slice(0, 200));
check("mail goes to the two test addresses", sent[0]?.to === "kaviyapriyabarm@gmail.com,akshaya.v@b-arm.com" && !sent[0]?.cc, sent[0]?.to);
check("attachment file name", sent[0]?.attachments?.[0]?.filename === "Flipkart_Weekly_Sales_Report_2026-11-23_to_2026-11-29.xlsx");
check("attachment = the downloaded workbook (every sheet identical)", ["Summary", "SKU-wise", "Department", "Notes"].every((n) => {
  const a = sheet(sent[0].attachments[0].content, n), b = sheet(dl.content, n);
  return JSON.stringify(a.filter((r) => !String(r[0]).startsWith("Data through"))) === JSON.stringify(b.filter((r) => !String(r[0]).startsWith("Data through")));
}));
check("mail carries the channel badge 'flipkart'", sent[0]?.data?.channel === "flipkart");

// 4. Duplicate prevention.
const s2 = await call({ channel: "flipkart", ...W, action: "send" });
check("second send of the same report is refused (409) and nothing is sent", s2.status === 409 && s2.duplicate && sent.length === 1, `${s2.status} ${sent.length}`);
const s3 = await call({ channel: "flipkart", ...W, action: "send", resend: true });
check("an explicit 'send again' goes through once", s3.status === 200 && sent.length === 2);
const s4 = await call({ channel: "meesho", ...W, action: "send" });
check("a different marketplace's report is not a duplicate", s4.status === 200 && sent.length === 3);

// 5. Team recipients come from saved Settings, not the request.
const team = await call({ channel: "amazon", ...W, action: "preview", recipients: "team" });
check("team recipients = saved Settings (to + cc), no [TEST] mark", team.to.join() === "team-lead@example.com" && team.cc.join() === "team2@example.com" && !team.subject.startsWith("[TEST]"), JSON.stringify([team.to, team.cc, team.subject]));

// 6. Paused switch respected.
process.env.EMAIL_SENDING_PAUSED = "true";
const p = await call({ channel: "website", ...W, action: "send" });
check("EMAIL_SENDING_PAUSED stops the send", p.status === 503 && sent.length === 3);
delete process.env.EMAIL_SENDING_PAUSED;

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
