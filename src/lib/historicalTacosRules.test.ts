import test from "node:test";
import assert from "node:assert/strict";
import { cpcFormula, cpcPerNetOrder, hasWindowActivity, NOT_APPLICABLE, skuTacos, tacosSheetRowIncluded } from "./historicalTacosRules.ts";
import { ratioCell } from "./acosTacosRules.ts";

const w = (spendTax: number, orderUnits: number, returns: number) => ({ spendTax, orderUnits, returns });

// ── Row selection ──────────────────────────────────────────────────────────

test("a SKU with spend but no orders or returns is kept (spend-only)", () => {
  assert.equal(tacosSheetRowIncluded(w(1143.99, 0, 0), false), true);
});

test("a SKU with orders but no spend is kept", () => {
  assert.equal(tacosSheetRowIncluded(w(0, 4, 0), false), true);
});

test("a SKU with returns only is kept (return-only SKUs stay listed)", () => {
  assert.equal(tacosSheetRowIncluded(w(0, 0, 1), false), true);
});

test("a zero-spend, zero-order, zero-return catalogue SKU is left out", () => {
  assert.equal(tacosSheetRowIncluded(w(0, 0, 0), false), false);
});

test("the UNMAPPED placeholder is never a TACOS row, even with spend", () => {
  assert.equal(tacosSheetRowIncluded(w(500, 3, 1), true), false);
});

test("hasWindowActivity is true for any one of spend, orders or returns", () => {
  assert.equal(hasWindowActivity(w(0.01, 0, 0)), true);
  assert.equal(hasWindowActivity(w(0, 1, 0)), true);
  assert.equal(hasWindowActivity(w(0, 0, 1)), true);
  assert.equal(hasWindowActivity(w(0, 0, 0)), false);
});

// ── CPC (display) ─────────────────────────────────────────────────────────

test("spend with zero or negative net orders: CPC is N/A, never zero", () => {
  assert.equal(cpcPerNetOrder(1143.99, 0), NOT_APPLICABLE);
  assert.equal(cpcPerNetOrder(500, -2), NOT_APPLICABLE);
  assert.equal(cpcPerNetOrder(300, 3), 100);
});

test("CPC formula returns N/A when Final orders is zero or negative", () => {
  assert.equal(cpcFormula("C5", "F5"), 'IF(F5>0,C5/F5,"N/A")');
});

// ── TACOS = pre-tax spend ÷ actual total sales ─────────────────────────────

test("actual TACOS from real revenue", () => {
  assert.deepEqual(skuTacos(250, 1000), { value: 0.25, basis: "Actual" });
  assert.equal(ratioCell(skuTacos(250, 1000)), 0.25);
});

test("zero orders (no revenue): TACOS is N/A, never zero and never Spend ÷ 1", () => {
  assert.deepEqual(skuTacos(1143.99, 0), { value: null, basis: "N/A" });
  assert.equal(ratioCell(skuTacos(1143.99, 0)), "N/A");
});

test("no spend with revenue: TACOS is a real 0%", () => {
  assert.deepEqual(skuTacos(0, 4000), { value: 0, basis: "Actual" });
});

test("TACOS does not depend on price (zero-price SKU with sales still has a TACOS)", () => {
  // The old rule was (Spend+Tax ÷ Final) ÷ Price, N/A at price 0. Revenue-based TACOS needs no price.
  assert.deepEqual(skuTacos(300, 1500), { value: 0.2, basis: "Actual" });
});
