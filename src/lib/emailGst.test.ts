// Final business rule (15 Dec 2026): Daily Digest and High ACOS emails show ad spend INCLUDING 18% GST, applied exactly once.
import test from "node:test";
import assert from "node:assert/strict";
import { buildDigest } from "./uploadDigestRules.ts";
import { buildAcosTrend, acosTrendCsv } from "./highAcosTrend.ts";
import { judgeCampaign, campaignStatsFromRows, platformMetrics } from "./overallRules.ts";
import { spendWithTax } from "./acosTacosRules.ts";

const G = 1.18;
const near = (a: number | null, b: number, eps = 1e-9) => assert.ok(a !== null && Math.abs(a - b) < eps, `${a} vs ${b}`);

const summary = (sales: number, orders: number) => ({ current: { sales, orders }, previous: { sales: sales * 0.9, orders } }) as never;
const day = "2026-12-13";
const digest = () => buildDigest({
  day,
  markets: [
    { key: "amazon", label: "Amazon", day, ordersIn: true, summary: summary(100000, 200), ads: [{ date: day, id: "c1", name: "C1", spend: 1000, sales: 10000, orders: 10 }, { date: day, id: "c2", name: "C2", spend: 500, sales: 400, orders: 1 }] },
    { key: "flipkart", label: "Flipkart", day, ordersIn: true, summary: summary(50000, 90), ads: [{ date: day, id: "f1", name: "F1", spend: 400, sales: 4000, orders: 4 }] },
    { key: "meesho", label: "Meesho", day, ordersIn: true, summary: summary(10000, 30), ads: [{ date: day, id: "m1", name: "M1", spend: 100, sales: 1000, orders: 3 }] },
  ],
  shopify: summary(20000, 25),
  paid: [],
} as never);

test("digest: every channel row, the total and ROAS/ACOS/TACOS use spend × 1.18 exactly once", () => {
  const d = digest();
  for (const key of ["amazon", "flipkart", "meesho"]) {
    const r = d.rows.find((x) => x.key === key)!;
    near(r.adSpendGst, r.adSpend! * G);                       // never ×1.18 twice
    near(r.roas, r.adSales! / r.adSpendGst!);
    near(r.acos, (r.adSpendGst! / r.adSales!) * 100);
    near(r.tacos, (r.adSpendGst! / r.sales!) * 100);
  }
  const am = d.rows.find((x) => x.key === "amazon")!;
  assert.equal(am.adSpend, 1500); near(am.adSpendGst, 1770);
  // total row = sum of the channel rows, and the cards / table use the same numbers
  const sum = d.rows.filter((r) => r.adSpendGst !== null).reduce((a, r) => a + (r.adSpendGst ?? 0), 0);
  near(d.total.adSpendGst, sum);
  near(d.total.roas, d.total.adSales / d.total.adSpendGst);
  near(d.total.acos, (d.total.adSpendGst / d.total.adSales) * 100);
  near(d.total.tacos, (d.total.adSpendGst / d.total.sales) * 100);
  near(d.total.adSpendGst / d.total.adSpend, G);
});

test("digest: campaign verdicts and ACOS use GST-inclusive spend (12% before GST is 14.2% after: no longer 'best')", () => {
  assert.equal(judgeCampaign(1200, 10000, 200, false), "best"); // old basis, 12%
  assert.equal(judgeCampaign(1200, 10000, 200, true), "ok");    // 14.16% incl. GST
  assert.equal(judgeCampaign(3500, 10000, 200, false), "ok");   // 35%
  assert.equal(judgeCampaign(3500, 10000, 200, true), "losing"); // 41.3%
  const [c] = campaignStatsFromRows([{ date: day, id: "x", name: "X", spend: 1000, sales: 5000, orders: 5 }], day, day, 200, true);
  near(c.spendGst, 1180); near(c.acos, 23.6); near(c.roas, 5000 / 1180); assert.equal(c.spend, 1000); // raw spend untouched
  const [o] = campaignStatsFromRows([{ date: day, id: "x", name: "X", spend: 1000, sales: 5000, orders: 5 }], day, day, 200); // Overall page unchanged
  near(o.acos, 20); near(o.roas, 5);
  near(platformMetrics({ key: "a", label: "A", sales: 1, salesPrev: 1, orders: 1, adSpend: 1000, adSpendPrev: 1, adSales: 5000, rangeEnd: day }, true).roas!, 5000 / 1180);
});

test("High ACOS: spend shown is raw × 1.18 once; ACOS, trend and the CSV agree", () => {
  const dates = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"];
  const perDay = dates.map((date) => ({ date, rows: [{ campaignId: "A", campaignName: "Camp A", spend: 300, sales: 1000, orders: 2 }] }));
  const [a] = buildAcosTrend(perDay, 14, 200);
  assert.equal(a.spend, 2100); near(a.spendWithTax, 2100 * G);
  near(a.acos, Math.round((2100 * G / 7000) * 10_000) / 100); // 35.4%, one ×1.18
  for (const d of a.days) near(d.spendWithTax, spendWithTax(d.spend));
  const csv = acosTrendCsv([a], dates);
  const [head, line] = csv.replace(/^﻿/, "").split("\r\n");
  assert.match(head, /7-day spend incl\. 18% GST/);
  assert.match(head, /7-day spend before GST/);
  assert.match(head, /ACOS % 2026-12-07 \(incl\. 18% GST\)/);
  const cells = line.split('","').map((x) => x.replace(/"/g, ""));
  assert.equal(cells.at(-7), (2100 * G).toFixed(2)); // spend incl. GST
  assert.equal(cells.at(-6), "2100.00");              // raw
});
