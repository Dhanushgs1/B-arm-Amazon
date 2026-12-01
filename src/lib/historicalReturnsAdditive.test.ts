import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { dedupeReturns, countReturnedUnits, type ReturnRecord } from "./amazonSalesRules.ts";

const SRC_POSIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/\\/g, "/");
const jiti = createJiti(import.meta.url, { alias: { "@/": `${SRC_POSIX}/` } });
const { computeGrandTotals } = await jiti.import(`${SRC_POSIX}/lib/historicalTotalsRules.ts`) as typeof import("./historicalTotalsRules.ts");

const r = (source: ReturnRecord["source"], sku: string, qty: number, extra: Partial<ReturnRecord> = {}): ReturnRecord =>
  ({ source, sku, qty, orderId: `${source}-${sku}-${qty}-${extra.shipmentId ?? extra.lpn ?? extra.rmaId ?? ""}`, day: "2026-11-21", customer: true, ...extra });

function bySku(records: ReturnRecord[]): Map<string, number> {
  const { kept } = dedupeReturns(records);
  const { counted } = countReturnedUnits(kept, new Map());
  const m = new Map<string, number>();
  kept.forEach((rec, i) => m.set(rec.sku, (m.get(rec.sku) || 0) + counted[i]));
  return m;
}

test("Historical returns: a SKU with AM returns ALSO counts its FBA and SellerFlex returns (no AM-first rule)", () => {
  // The 20-26 Nov audit case B-OT-DT12-3: AM 2 + SellerFlex 3 = 5 (the AM-first rule gave 2).
  const m = bySku([r("AM", "X", 1, { rmaId: "a" }), r("AM", "X", 1, { rmaId: "b" }), r("SF", "X", 1, { shipmentId: "s1" }), r("SF", "X", 1, { shipmentId: "s2" }), r("SF", "X", 1, { shipmentId: "s3" })]);
  assert.equal(m.get("X"), 5);
});

test("Final is Orders minus Returns, subtracted once, with all three sources inside Returns", () => {
  const m = bySku([r("AM", "E", 2, { rmaId: "a" }), r("SF", "E", 5, { shipmentId: "s" }), r("FBA", "F", 1, { lpn: "L1" }), r("SF", "F", 1, { shipmentId: "t" })]);
  const totals = computeGrandTotals(
    [{ sku: "E", price: 100, spendTax: 0, advUnits: 0 }, { sku: "F", price: 100, spendTax: 0, advUnits: 0 }],
    [
      { sku: "E", price: 100, totalUnits: 0, orderUnits: 10, returns: m.get("E") || 0 },
      { sku: "F", price: 100, totalUnits: 0, orderUnits: 4, returns: m.get("F") || 0 },
    ],
  );
  assert.equal(totals.returns, 9, "E 2 AM + 5 SellerFlex, F 1 FBA + 1 SellerFlex");
  assert.equal(totals.final, 14 - 9);
});

test("the ordered-quantity cap still applies", () => {
  const rows = dedupeReturns([r("AM", "D", 3, { orderId: "O9", rmaId: "a" })]).kept;
  const { counted, capped } = countReturnedUnits(rows, new Map([["O9|D", 1]]));
  assert.deepEqual(counted, [1]);
  assert.equal(capped.length, 1);
});
