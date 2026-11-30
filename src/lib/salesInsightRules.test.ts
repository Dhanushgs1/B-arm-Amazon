import test from "node:test";
import assert from "node:assert/strict";
import { skuMoves, buildInsights, bar } from "./salesInsightRules.ts";

const s = (orders: number, price: number, allReturns = 0) => ({ orders, allReturns, returns: allReturns, totalOrders: orders - allReturns, price, totalSales: price * (orders - allReturns), grossSales: price * orders });
const rows = [
  // big seller that stopped selling
  { sku: "A", name: "Alpha", periods: { P: s(50, 400) } },
  // fewer units, same price: 100 → 60 units
  { sku: "B", name: "Bravo", periods: { P: s(100, 300), C: s(60, 300) } },
  // price cut 500 → 400 with units flat
  { sku: "C", name: "Charlie", periods: { P: s(40, 500), C: s(40, 400, 8) } },
  // growth 10 → 30 units
  { sku: "D", name: "Delta", periods: { P: s(10, 1000), C: s(30, 1000) } },
  // high returns, no drop
  { sku: "E", name: "Echo", periods: { P: s(20, 200, 6), C: s(20, 200, 6) } },
  // tiny product, ignored
  { sku: "F", name: "Fox", periods: { P: s(2, 100), C: s(1, 100) } },
];
const moves = skuMoves(rows, "P", "C", () => "Cat");

test("insights: stopped, drop by units, price cut, returns, growth — each from the data", () => {
  const { issues, opportunities } = buildInsights(moves, { returnsTracked: true, period: "week" });
  const byKind = Object.fromEntries(issues.map((i) => [i.sku, i]));
  assert.equal(byKind.A.kind, "stopped");
  assert.equal(byKind.A.impact, 20000);
  assert.equal(byKind.A.priority, "High");
  assert.match(byKind.B.issue, /units 100 → 60/);
  assert.match(byKind.C.issue, /price cut 20%/);
  assert.equal(byKind.E.kind, "returns");
  assert.ok(byKind.E.issue.startsWith("High returns: 6 of 20 units (30%; marketplace"));
  assert.equal(byKind.F, undefined); // below the material amount
  assert.deepEqual(opportunities.map((o) => o.sku), ["D"]);
  assert.equal(opportunities[0].impact, 20000);
  // ranked: High before Medium, then by impact
  assert.equal(issues[0].priority, "High");
});

test("insights: no return issues when the channel has no returns data (Website)", () => {
  const { issues } = buildInsights(moves, { returnsTracked: false, period: "month" });
  assert.equal(issues.some((i) => i.kind === "returns"), false);
  assert.match(issues.find((i) => i.sku === "A")!.issue, /No sales this month/);
});

test("insights: concentration risk when one product is ≥ 40% of sales", () => {
  const m = skuMoves([{ sku: "X", name: "X", periods: { C: s(10, 1000) } }, { sku: "Y", name: "Y", periods: { C: s(1, 1000) } }], "P", "C", () => "c");
  assert.equal(buildInsights(m, { returnsTracked: true, period: "week" }).risks[0].sku, "X");
});

test("bar: scaled text bar", () => {
  assert.equal(bar(10, 10, 5), "█████");
  assert.equal(bar(1, 10, 5), "█");
  assert.equal(bar(0, 10), "");
});

test("insights: an incomplete current period raises no drop or stopped-selling alerts", () => {
  const r = buildInsights(moves, { returnsTracked: true, period: "week", currentComplete: false });
  assert.equal(r.dropsSuppressed, true);
  assert.equal(r.issues.some((i) => i.kind === "drop" || i.kind === "stopped"), false);
  assert.deepEqual(r.opportunities.map((o) => o.sku), ["D"]);
});

test("insights: SKUs sharing a product name are labelled with their SKU", () => {
  const m = skuMoves([{ sku: "S1", name: "Brush", periods: {} }, { sku: "S2", name: "Brush", periods: {} }, { sku: "S3", name: "Solo", periods: {} }], "P", "C", () => "c");
  assert.deepEqual(m.map((x) => x.name), ["Brush (S1)", "Brush (S2)", "Solo"]);
});

test("insights: returns are high only when clearly above the marketplace's own rate", () => {
  // marketplace rate 19% → threshold 28.5%: a 21% product is normal, a 35% product is flagged
  const r = (sku: string, units: number, ret: number) => ({ sku, name: sku, periods: { P: s(units, 100, ret), C: s(units, 100, ret) } });
  const m = skuMoves([r("N", 100, 21), r("H", 20, 7), r("Z", 100, 15)], "P", "C", () => "c");
  const { issues } = buildInsights(m, { returnsTracked: true, period: "week" });
  assert.deepEqual(issues.filter((i) => i.kind === "returns").map((i) => i.sku), ["H"]);
});

test("insights: net sales wiped out by returns says so (not 'units fell')", () => {
  const m = skuMoves([{ sku: "O", name: "Ovu", periods: { P: s(16, 280), C: { orders: 7, allReturns: 9, returns: 9, totalOrders: 0, price: 280, totalSales: 0, grossSales: 1960 } } }], "P", "C", () => "c");
  const i = buildInsights(m, { returnsTracked: true, period: "week" }).issues[0];
  assert.match(i.issue, /9 returns vs 7 units ordered/);
  assert.match(i.action, /return reasons/);
});
