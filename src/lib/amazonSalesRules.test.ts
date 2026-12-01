import test from "node:test";
import assert from "node:assert/strict";
import {
  parseDDMonYear, lineRevenue, averageUnitPriceBySku, orderUnitPriceMap, dedupeReturns, countReturnedUnits, valueReturn, estimatePrice, netSales,
  type ReturnRecord,
} from "./amazonSalesRules.ts";

const rec = (o: Partial<ReturnRecord>): ReturnRecord => ({ source: "AM", orderId: "O1", sku: "S", qty: 1, day: "2026-11-21", customer: true, ...o });

test("date parser accepts two- and four-digit years", () => {
  assert.equal(parseDDMonYear("26-Nov-26"), "2026-11-26");
  assert.equal(parseDDMonYear("26-Nov-2026"), "2026-11-26");
  assert.equal(parseDDMonYear("6-Nov-2026"), "2026-11-06");
  assert.equal(parseDDMonYear(" 08-May-26 "), "2026-05-08");
  assert.equal(parseDDMonYear("26 November, 2026"), null);
  assert.equal(parseDDMonYear(""), null);
  assert.equal(parseDDMonYear("31-Xyz-26"), null);
});

test("line revenue: actual item-price is the line total, never × quantity", () => {
  assert.deepEqual(lineRevenue(2, 798, 999), { actual: 798, estimated: 0, estimatedUnits: 0 });
});

test("line revenue: a counted line with no price is an estimate, kept separate", () => {
  assert.deepEqual(lineRevenue(2, 0, 599), { actual: 0, estimated: 1198, estimatedUnits: 2 });
  assert.deepEqual(lineRevenue(1, 0, 0), { actual: 0, estimated: 0, estimatedUnits: 1 });
  assert.deepEqual(lineRevenue(0, 0, 599), { actual: 0, estimated: 0, estimatedUnits: 0 });
});

test("average unit price uses priced lines only", () => {
  const m = averageUnitPriceBySku([
    { sku: "A", quantity: 2, itemPrice: 798 },
    { sku: "A", quantity: 1, itemPrice: 0 },
    { sku: "A", quantity: 1, itemPrice: 399 },
  ]);
  assert.equal(m.get("A"), 399);
});

test("order unit price per order line", () => {
  const m = orderUnitPriceMap([{ orderId: "O", sku: "S", quantity: 2, itemPrice: 798 }, { orderId: "O", sku: "T", quantity: 1, itemPrice: 0 }]);
  assert.equal(m.get("O|S"), 399);
  assert.equal(m.has("O|T"), false);
});

test("AM: a blank-RMA row mirroring a filled one is removed, two different RMAs both stay", () => {
  const a = rec({ rmaId: "RMA1", itemId: "71477636641522" });
  const mirror = rec({ rmaId: "", itemId: "1477636641522" });   // same item (last 6 digits), blank RMA
  const other = rec({ rmaId: "RMA2", itemId: "71477636641522" });
  const r = dedupeReturns([a, mirror, other]);
  assert.equal(r.kept.length, 2);
  assert.deepEqual(r.kept.map((x) => x.rmaId), ["RMA1", "RMA2"]);
  assert.equal(r.removed.length, 1);
});

test("AM: a blank-RMA row of a different quantity or day is not a duplicate", () => {
  const r = dedupeReturns([rec({ rmaId: "R1", qty: 2 }), rec({ rmaId: "", qty: 1 }), rec({ rmaId: "", qty: 1, day: "2026-11-22" })]);
  assert.equal(r.kept.length, 3);
});

test("AM: the same RMA id repeated counts once", () => {
  assert.equal(dedupeReturns([rec({ rmaId: "R1" }), rec({ rmaId: "R1" })]).kept.length, 1);
});

test("SellerFlex: re-upload copies of one return count once; a different shipment is another return", () => {
  const sf = (shipmentId: string) => rec({ source: "SF", shipmentId });
  const r = dedupeReturns([sf("T1"), sf("T1"), sf("T2")]);
  assert.equal(r.kept.length, 2);
});

test("FBA: each license plate is its own unit — three plates on one order all stay", () => {
  const f = (lpn: string) => rec({ source: "FBA", lpn, returnedAt: "2026-11-26T10:00:00Z" });
  assert.equal(dedupeReturns([f("L1"), f("L2"), f("L3")]).kept.length, 3);
  assert.equal(dedupeReturns([f("L1"), f("L1")]).kept.length, 1);
});

test("returns are additive across sources — no AM-first choice", () => {
  const rows = [rec({ source: "AM", orderId: "A" }), rec({ source: "FBA", orderId: "B", lpn: "L" }), rec({ source: "SF", orderId: "C", shipmentId: "T" })];
  const { counted } = countReturnedUnits(dedupeReturns(rows).kept, new Map());
  assert.equal(counted.reduce((t, n) => t + n, 0), 3);
});

test("cap: a line never returns more than was ordered; earlier days fill first", () => {
  const rows = [rec({ qty: 1, day: "2026-11-21", rmaId: "A" }), rec({ qty: 1, day: "2026-11-24", rmaId: "B" })];
  const r = countReturnedUnits(rows, new Map([["O1|S", 1]]));
  assert.deepEqual(r.counted, [1, 0]);
  assert.equal(r.capped.length, 1);
});

test("cap: unknown ordered quantity or no order id is not capped", () => {
  assert.deepEqual(countReturnedUnits([rec({ qty: 5 })], new Map()).counted, [5]);
  assert.deepEqual(countReturnedUnits([rec({ qty: 5, orderId: "" })], new Map([["|S", 1]])).counted, [5]);
});

test("return value: refund, then order price, then estimate", () => {
  const paid = (o: string) => (o === "FOUND" ? 400 : undefined);
  assert.deepEqual(valueReturn(rec({ refund: 350, qty: 1 }), 1, paid, 500), { value: 350, basis: "refund" });
  assert.deepEqual(valueReturn(rec({ orderId: "FOUND", qty: 2 }), 2, paid, 500), { value: 800, basis: "order_price" });
  assert.deepEqual(valueReturn(rec({ orderId: "X", orderAmount: 798, orderedQty: 2 }), 1, paid, 500), { value: 399, basis: "order_price" });
  assert.deepEqual(valueReturn(rec({ orderId: "X" }), 3, paid, 500), { value: 1500, basis: "estimated" });
  assert.deepEqual(valueReturn(rec({ orderId: "X" }), 0, paid, 500), { value: 0, basis: "estimated" });
});

test("a capped return is valued only for the counted units", () => {
  assert.equal(valueReturn(rec({ refund: 400, qty: 2 }), 1, () => undefined, 0).value, 200);
});

test("estimate price: other-period average, then listing, then 0", () => {
  assert.equal(estimatePrice({ averageActual: 300, listing: 400 }), 300);
  assert.equal(estimatePrice({ listing: 400 }), 400);
  assert.equal(estimatePrice({}), 0);
});

test("Net Sales = Gross Sales − Return Value", () => {
  assert.equal(netSales(1000, 250), 750);
});
