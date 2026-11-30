// Browser test of the four Download pages' Weekly & Monthly Sales Report card, against a LOCAL dashboard
// (next dev) on the synthetic stand-in database (fake-postgrest-server.mjs), with EMAIL_SENDING_PAUSED=true.
//   BASE=http://localhost:3100 PASSWORD=localtest OUT=/tmp/shots node scripts/validation/browser-download-pages.mjs
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const XLSX = require("xlsx-js-style");
const BASE = process.env.BASE || "http://localhost:3100", OUT = process.env.OUT || "/tmp";
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`); };

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1400, height: 1000 } });
  const page = await ctx.newPage();
  const sentMail = [];
  page.on("request", (r) => { if (r.url().includes("/api/send-email")) sentMail.push(r.url()); });
  await page.goto(BASE + "/");
  await page.evaluate(() => { localStorage.setItem("ppc_startDate", "2026-11-23"); localStorage.setItem("ppc_endDate", "2026-11-29"); localStorage.setItem("ppc_dateLabel", "Custom"); });
  await page.fill('input[type="text"], input[name="username"]', "Barm").catch(() => {});
  const userInput = page.locator("input").first();
  await userInput.fill("Barm");
  await page.locator('input[type="password"]').fill(process.env.PASSWORD || "localtest");
  await page.keyboard.press("Enter");
  await page.waitForURL(/dashboard/, { timeout: 60000 });
  check("signed in as Barm", true);

  const pages = [
    { ch: "Amazon", path: "/dashboard/reports", weeklyUnits: 15 },
    { ch: "Flipkart", path: "/dashboard/flipkart/reports", weeklyUnits: 15 },
    { ch: "Meesho", path: "/dashboard/meesho/reports", weeklyUnits: 5 },
    { ch: "Website", path: "/dashboard/shopify/reports", month: "2026-10", monthlyGross: 37786 },
  ];
  for (const p of pages) {
    await page.goto(BASE + p.path, { waitUntil: "domcontentloaded" });
    const card = page.locator("div.glass", { hasText: `${p.ch} Weekly & Monthly Sales Report` }).first();
    await card.waitFor({ timeout: 90000 });
    check(`${p.ch}: card shown on its Download page`, await card.isVisible());
    const dated = await card.locator("text=/on or before 2026-11-29/").first().waitFor({ timeout: 30000 }).then(() => true, () => false);
    check(`${p.ch}: weekly = Friday–Thursday week up to the dashboard date 2026-11-29`, dated);
    await card.screenshot({ path: `${OUT}/${p.ch}-card.png` });

    // Weekly download
    const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 120000 }), card.getByRole("button", { name: /Download Weekly Report/ }).click()]);
    const file = `${OUT}/${dl.suggestedFilename()}`; await dl.saveAs(file);
    const wb = XLSX.read(fs.readFileSync(file));
    const sum = XLSX.utils.sheet_to_json(wb.Sheets["Executive Dashboard"], { header: 1 });
    const units = sum.find((r) => r[0] === "Units ordered");
    check(`${p.ch}: weekly file ${dl.suggestedFilename()} has the six sheets`, wb.SheetNames.length === 6 && wb.SheetNames[0] === "Executive Dashboard" && wb.SheetNames[5] === "Notes", wb.SheetNames.join());
    check(`${p.ch}: weekly file is the Friday–Thursday week 20.11.2026–26.11.2026`, JSON.stringify(sum.slice(0, 3)).includes("20.11.2026") && JSON.stringify(sum.slice(0, 3)).includes("26.11.2026"));
    if (p.weeklyUnits !== undefined) check(`${p.ch}: weekly units this week = ${p.weeklyUnits}`, units && units[2] === p.weeklyUnits, JSON.stringify(units));

    // Monthly download
    await card.getByRole("button", { name: "Monthly", exact: true }).click();
    if (p.month) await card.locator('input[type="month"]').fill(p.month);
    const [dl2] = await Promise.all([page.waitForEvent("download", { timeout: 120000 }), card.getByRole("button", { name: /Download Monthly Report/ }).click()]);
    const file2 = `${OUT}/${dl2.suggestedFilename()}`; await dl2.saveAs(file2);
    const sum2 = XLSX.utils.sheet_to_json(XLSX.read(fs.readFileSync(file2)).Sheets["Executive Dashboard"], { header: 1 });
    check(`${p.ch}: monthly file ${dl2.suggestedFilename()} is a calendar month`, /_Monthly_Sales_Report_\d{4}-\d{2}-01_to_\d{4}-\d{2}-(28|29|30|31)\.xlsx$/.test(dl2.suggestedFilename()));
    if (p.monthlyGross) { const g = sum2.find((r) => r[0] === "Gross sales (before returns)"); check(`${p.ch}: monthly Oct gross = ₹${p.monthlyGross}`, g && Math.round(g[2]) === p.monthlyGross, JSON.stringify(g)); }

    // Send: preview first, test recipients by default, then Send now -> paused (nothing sent)
    await card.getByRole("button", { name: /Send…/ }).click();
    const prev = card.locator("text=Subject:").first(); await prev.waitFor({ timeout: 120000 });
    const txt = await card.innerText();
    check(`${p.ch}: preview subject is [TEST] ${p.ch} Monthly`, txt.includes(`[TEST] B-ARM ${p.ch} Monthly Sales Report`), txt.slice(0, 300));
    check(`${p.ch}: preview To = Dhanush only`, txt.includes("To: dhanush@stratai.io"));
    check(`${p.ch}: preview names the attachment`, /Attachment: .*_Monthly_Sales_Report_/.test(txt));
    await card.screenshot({ path: `${OUT}/${p.ch}-preview.png` });
    await card.getByRole("button", { name: /Send now to test recipient/ }).click();
    await card.locator("text=/paused|nothing was sent/i").first().waitFor({ timeout: 120000 });
    // Incomplete data needs a second, explicit confirmation before anything is sent.
    if (/Data is not complete/i.test(await card.innerText())) {
      check(`${p.ch}: incomplete data -> send refused first, confirmation offered`, (await card.getByRole("button", { name: /Send anyway with incomplete data/ }).count()) === 1);
      await card.getByRole("button", { name: /Send anyway with incomplete data/ }).click();
      await card.locator("text=/paused/i").first().waitFor({ timeout: 120000 });
    }
    check(`${p.ch}: Send now with email paused -> refused, nothing sent`, (await card.innerText()).match(/paused/i) !== null);
  }
  check("no request reached /api/send-email from the browser", sentMail.length === 0, sentMail.join());
  await browser.close();
  const fails = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - fails} passed, ${fails} failed`);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
