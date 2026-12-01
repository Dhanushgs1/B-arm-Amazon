import test from "node:test";
import assert from "node:assert/strict";
import { parseFkReturnDate, dedupeFkReturns, fkReturnKey } from "./flipkartReturnRules.ts";

test("every date format seen in fk_returns reads to the same day", () => {
  const same = [
    "08-May-26", "8-May-26", "08-May-2026", "08 May 2026", "08-may-2026", "May 08, 2026", "May 8 2026",
    "2026-05-08", "2026-05-08 10:15:22", "2026-05-08T10:15:22",
    "08/05/2026", "08-05-2026", "08.05.2026", "08/05/26", "8/5/2026", "08/05/2026 10:15",
    46150, "46150",
  ];
  for (const v of same) assert.equal(parseFkReturnDate(v), "2026-05-08", String(v));
});

test("an explicit UTC time moves to its IST calendar day", () => {
  assert.equal(parseFkReturnDate("2026-05-08T20:00:00Z"), "2026-05-09");
  assert.equal(parseFkReturnDate("2026-05-08T10:00:00+05:30"), "2026-05-08");
});

test("a month-first date is read only when it cannot be day-first", () => {
  assert.equal(parseFkReturnDate("05/28/2026"), "2026-05-28");
  assert.equal(parseFkReturnDate("28/05/2026"), "2026-05-28");
});

test("impossible or blank dates are null, never a wrong day", () => {
  for (const v of ["", null, undefined, "31-Feb-26", "2026-13-01", "hello", "45/45/2026", 12]) {
    assert.equal(parseFkReturnDate(v), null, String(v));
  }
});

test("the same return loaded twice counts once — the latest load wins", () => {
  const rows = [
    { return_id: "R1", order_item_id: "OI1", sku: "S", quantity: 1, return_status: "requested", raw: { created_at: "2026-10-02" } },
    { return_id: "R1", order_item_id: "OI1", sku: "S", quantity: 1, return_status: "completed", completed_date: "10-Oct-26", raw: { created_at: "2026-10-12" } },
    { return_id: "R2", order_item_id: "OI2", sku: "S", quantity: 2, raw: { created_at: "2026-10-02" } },
  ];
  const { rows: out, duplicates } = dedupeFkReturns(rows);
  assert.equal(duplicates, 1);
  assert.equal(out.reduce((s, r) => s + r.quantity, 0), 3);
  assert.equal(out.find((r) => r.return_id === "R1")!.return_status, "completed");
});

test("without load stamps the copy furthest along wins", () => {
  const { rows: out } = dedupeFkReturns([
    { return_id: "R1", order_item_id: "OI1", quantity: 1 },
    { return_id: "R1", order_item_id: "OI1", quantity: 1, return_approval_date: "03-Oct-26", completed_date: "09-Oct-26" },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].completed_date, "09-Oct-26");
});

test("two different returns are never merged", () => {
  assert.notEqual(fkReturnKey({ return_id: "R1", order_item_id: "OI1" }), fkReturnKey({ return_id: "R2", order_item_id: "OI1" }));
  assert.notEqual(
    fkReturnKey({ order_id: "OD1", sku: "A", return_requested_date: "2026-10-01" }),
    fkReturnKey({ order_id: "OD1", sku: "B", return_requested_date: "2026-10-01" })
  );
  const { rows: out } = dedupeFkReturns([
    { return_id: "R1", order_item_id: "OI1", quantity: 1 },
    { return_id: "R2", order_item_id: "OI2", quantity: 1 },
  ]);
  assert.equal(out.length, 2);
});

test("the '26 November, 2026' format found in production fk_returns is read", () => {
  assert.equal(parseFkReturnDate("26 November, 2026"), "2026-11-26");
  assert.equal(parseFkReturnDate("1 September, 2026"), "2026-09-01");
});

test("Excel-rounded IDs: different orders stay separate, a rounded and a full copy of one return match", async () => {
  const { excelId } = await import("./flipkartReturnRules.ts");
  assert.equal(excelId("1.03352E+24"), excelId("1033522500188845621682176"));
  assert.equal(excelId("RI:1033522500188845621682176"), "1.03352e+24");
  assert.equal(excelId("1.0376E+25"), excelId("10376046620189184128987136"));
  // Two different returns that Excel rounded to the same IDs (seen in the 21 Nov 2026 load).
  const a = { return_id: "1.03352E+24", order_item_id: "3.39053E+17", order_id: "OD339053125882321100", sku: "B-SENBR", quantity: 1 };
  const b = { return_id: "1.03352E+24", order_item_id: "3.39053E+17", order_id: "OD339053467950179100", sku: "GLUCO-STRIPS-PK50", quantity: 1 };
  assert.notEqual(fkReturnKey(a), fkReturnKey(b));
  assert.equal(dedupeFkReturns([a, b]).rows.length, 2);
  // The same return in a later load with full IDs is one return, not two.
  const full = { ...a, return_id: "1033522500188845621682176", order_item_id: "339053125882321100" };
  assert.equal(fkReturnKey(a), fkReturnKey(full));
  assert.equal(dedupeFkReturns([a, full]).rows.length, 1);
});
