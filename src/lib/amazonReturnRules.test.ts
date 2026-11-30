import test from "node:test";
import assert from "node:assert/strict";
import { returnsOnlyPrice, returnUnitValue, periodFigures } from "./amazonReturnRules.ts";

test("a product with orders keeps its own price and figures (unchanged)", () => {
  assert.deepEqual(periodFigures({ orders: 4, allReturns: 1, totalSales: 1200 }, 999), { totalOrders: 3, price: 300, totalSales: 900 });
});

test("returns with no orders in the period now reduce Total Sales", () => {
  // Before: price 0 → Total Sales 0 while Total Orders was -2.
  const f = periodFigures({ orders: 0, allReturns: 2, totalSales: 0 }, 499);
  assert.equal(f.totalOrders, -2);
  assert.equal(f.price, 499);
  assert.equal(f.totalSales, -998);
});

test("no orders and no returns stays zero", () => {
  assert.deepEqual(periodFigures({ orders: 0, allReturns: 0, totalSales: 0 }, 499), { totalOrders: 0, price: 0, totalSales: 0 });
});

test("price preference: other period, then the return's own value, then listing", () => {
  assert.equal(returnsOnlyPrice({ otherPeriodPrice: 300, returnUnitValue: 350, listingPrice: 400 }), 300);
  assert.equal(returnsOnlyPrice({ otherPeriodPrice: 0, returnUnitValue: 350, listingPrice: 400 }), 350);
  assert.equal(returnsOnlyPrice({ listingPrice: 400 }), 400);
  assert.equal(returnsOnlyPrice({}), 0);
});

test("return unit value = Order Amount ÷ Order quantity over valid rows", () => {
  assert.equal(returnUnitValue([{ order_amount: 798, order_quantity: 2 }, { order_amount: 0, order_quantity: 1 }, { order_amount: 401, order_quantity: 1 }]), 1199 / 3);
  assert.equal(returnUnitValue([]), 0);
});
