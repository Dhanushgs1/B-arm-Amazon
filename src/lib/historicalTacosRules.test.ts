import test from "node:test";
import assert from "node:assert/strict";
import { cpcFormula, cpcPerAdOrder, hasWindowActivity, skuTacos, tacosSheetRowIncluded } from "./historicalTacosRules.ts";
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

// ── CPC (approved B-ARM rule) ───────────────────────────────────────────────

test("CPC = spend incl GST ÷ ad orders; spend incl GST when ad orders is 0 — never N/A", () => {
  assert.equal(cpcPerAdOrder(1143.99, 0), 1143.99);
  assert.equal(cpcPerAdOrder(300, 3), 100);
  assert.equal(cpcFormula("C5", "F5"), "IF(F5>0,C5/F5,C5)");
});

// ── TACOS ──────────────────────────────────────────────────────────────────

test("TACOS: actual revenue, else qty × price, else price; never N/A", () => {
  assert.equal(ratioCell(skuTacos(250, 1000)), 0.295);
  assert.equal(skuTacos(100, 0, 2, 250).value, 0.236);
  assert.equal(skuTacos(100, 0, 0, 400).value, 0.295);
  assert.equal(ratioCell(skuTacos(100, 0, 0, 0)), "");
  assert.equal(skuTacos(0, 0).value, 0);
});
