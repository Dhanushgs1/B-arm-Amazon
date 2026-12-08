import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { buildLookup, compareModes, excelRound, minStockOf, NA, runFcEngine, type FcEngineInput, type FcLine } from "./fcEngine.ts";

const months: FcEngineInput["months"] = [["2026-08-01", "2026-08-31"], ["2026-09-01", "2026-09-30"], ["2026-10-01", "2026-10-31"]];
const L = (date: string, channel: FcLine["channel"], sku: string, qty = 1): FcLine => ({ date, channel, sku, title: null, qty });
const base = (over: Partial<FcEngineInput> = {}): FcEngineInput => ({
  lines: [], map: [], products: [], months, last30: ["2026-10-01", "2026-10-31"], mode: "excel", addMissingProducts: false, ...over,
});

test("VLOOKUP replica: case-insensitive, first row wins, no trimming, hidden characters do not match", () => {
  const look = buildLookup([
    { sku: "B-ABC", product: "First" }, { sku: "b-abc", product: "Second" },
    { sku: "B-SPACE ", product: "Spaced" }, { sku: "B-EMPTY", product: null },
  ], "excel");
  assert.equal(look("b-ABC"), "First");
  assert.equal(look("B-SPACE"), NA);           // the map key has a trailing space
  assert.equal(look("‎B-ABC"), NA);       // hidden U+200E in the sold SKU
  assert.equal(look("B-ABC\r\n"), NA);         // line break pasted with the SKU
  assert.equal(look("B-EMPTY"), "0");          // VLOOKUP returns 0 for an empty product cell
  assert.equal(look(null), NA);
});

test("cleaned lookup strips hidden characters and edge spaces on both sides", () => {
  const look = buildLookup([{ sku: "B-SPACE ", product: " Spaced " }, { sku: "B-ABC", product: "First" }], "cleaned");
  assert.equal(look("B-SPACE"), "Spaced");
  assert.equal(look("‎B-ABC"), "First");
  assert.equal(look("B-ABC\r\n"), "First");
});

test("Excel ROUND halves away from zero; minimum stock floor is 5", () => {
  assert.equal(excelRound(2.5), 3);
  assert.equal(excelRound(1636.5), 1637);
  assert.equal(minStockOf(0), 5);
  assert.equal(minStockOf(3), 5);
  assert.equal(minStockOf(833), 1250);
  assert.equal(minStockOf(11), 17);
});

test("pivots, VLOOKUP into the pivots, MAX and minimum stock follow the FORECAST SHEET formulas", () => {
  const r = runFcEngine(base({
    lines: [
      L("2026-08-05", "amazon", "A", 4), L("2026-09-10", "flipkart", "A", 7), L("2026-10-02", "meesho", "A", 2),
      L("2026-10-03", "website", "B", 9), L("2026-10-04", "sellerflex", "X", 1),
    ],
    map: [{ sku: "A", product: "Alpha" }, { sku: "B", product: "Beta" }],
    products: ["Alpha", "beta", "Gamma"],
  }));
  const [a, b, g] = r.forecast;
  assert.deepEqual([a.months, a.peak, a.last30, a.max, a.minStock], [[4, 7, 2], 7, 2, 7, 11]);
  assert.deepEqual([b.product, b.peak, b.last30, b.max, b.minStock], ["beta", 9, 9, 9, 14]); // case-insensitive match
  assert.deepEqual([g.peak, g.last30, g.max, g.minStock], [NA, 0, NA, NA]); // not in the pivot: B is #N/A, C is IFNA → 0
  assert.equal(r.pivot3.find((p) => p.label === NA)?.total, 1);
  assert.deepEqual(r.unmapped, [{ sku: "X", channel: "sellerflex", lines: 1, qty: 1, title: null }]);
  assert.deepEqual(a.channels, { amazon: 0, flipkart: 0, meesho: 2, website: 0, sellerflex: 0 });
});

test("ALL IN ONE stacks the channels in the workbook's order and keeps pasted order within a channel", () => {
  const lines = [L("2026-10-31", "sellerflex", "S1"), L("2026-10-01", "sellerflex", "S2"), L("2026-10-05", "flipkart", "F"), L("2026-10-05", "amazon", "M")];
  const r = runFcEngine(base({ lines, map: [] }));
  assert.deepEqual(r.allInOne3m.map((x) => x.sku), ["M", "F", "S1", "S2"]);   // Merchant, NON_FBF, …, Amazon (Seller Flex)
  assert.deepEqual(r.allInOne30.map((x) => x.sku), ["F", "M", "S1", "S2"]);   // the 30-day sheet starts with Flipkart
  assert.deepEqual(r.allInOne3m.map((x) => x.label), ["Merchant", "NON_FBF", "Amazon", "Amazon"]);
});

test("each window reads only its own dates; a line in both windows is not counted twice", () => {
  const r = runFcEngine(base({
    lines: [L("2026-07-31", "amazon", "A"), L("2026-10-15", "amazon", "A"), L("2026-11-03", "amazon", "A")],
    map: [{ sku: "A", product: "Alpha" }], products: ["Alpha"], last30: ["2026-10-08", "2026-11-06"],
  }));
  assert.equal(r.allInOne3m.length, 1);          // 31 Jul and 3 Nov are outside Aug–Oct
  assert.equal(r.allInOne30.length, 2);          // 15 Oct and 3 Nov
  assert.deepEqual([r.forecast[0].peak, r.forecast[0].last30, r.forecast[0].minStock], [1, 2, 5]);
});

test("step 7 adds pivot products missing from the list only when asked; cleaned and excel runs are compared", () => {
  const input = base({
    lines: [L("2026-09-01", "website", "‎V"), L("2026-09-02", "amazon", "V"), L("2026-09-03", "amazon", "N")],
    map: [{ sku: "V", product: "Combo" }, { sku: "N", product: "New thing" }],
    products: ["Combo"],
  });
  const ex = runFcEngine(input);
  const cl = runFcEngine({ ...input, mode: "cleaned", addMissingProducts: true });
  assert.equal(ex.forecast.length, 1);
  assert.equal(ex.forecast[0].peak, 1);
  assert.equal(cl.forecast[0].peak, 2);
  assert.deepEqual(cl.forecast.map((r) => [r.product, r.added]), [["Combo", false], ["New thing", true]]);
  const d = compareModes(ex, cl);
  assert.ok(d.some((x) => x.product === "Combo" && x.field === "peak" && x.excel === 1 && x.cleaned === 2));
  assert.ok(d.some((x) => x.product === "New thing" && x.field === "missing"));
});

test("download workbook: client's 17 sheets, formulas and cached values, and it reads back to the same forecast", async () => {
  const XLSX = await import("xlsx");
  const { buildFcWorkbook, readFcWorkbook, SHEET_ORDER } = await import("./fcWorkbook.ts");
  const input = base({
    lines: [L("2026-08-05", "amazon", "A", 4), L("2026-09-10", "flipkart", "A", 7), L("2026-10-02", "meesho", "A", 2), L("2026-10-04", "website", "Q", 1), L("2026-10-04", "sellerflex", "A", 1)],
    map: [{ sku: "A", product: "Alpha" }], products: ["Alpha", "Gamma"],
  });
  const r = runFcEngine(input);
  const wb = buildFcWorkbook({ result: r, map: input.map, asOf: "2026-10-31" });
  assert.deepEqual(wb.SheetNames.slice(0, 17), [...SHEET_ORDER]);
  const fc = wb.Sheets["FORECAST SHEET"];
  assert.equal(fc.B2.f, "VLOOKUP(A2,'PIVOT 3 MONTHS'!A:G,7,0)");
  assert.equal(fc.C2.f, "_xlfn.IFNA(VLOOKUP(A2,'PIVOT 30 days'!A:B,2,FALSE),0)");
  assert.equal(fc.E2.f, "MAX(ROUND(D2*1.5,0),5)");
  assert.deepEqual([fc.B2.v, fc.E2.v, fc.B3.t], [7, 11, "e"]);
  assert.equal(wb.Sheets["ALL IN ONE"].F2.f, "VLOOKUP(D2,'SKUID,NAME'!A:B,2,0)");
  const back = readFcWorkbook(XLSX.read(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), { type: "buffer" }));
  const again = runFcEngine({ ...input, lines: back.lines3m, lines30: back.lines30, map: back.map, products: back.products });
  assert.deepEqual(again.forecast, r.forecast);
  assert.deepEqual(back.cached.forecast.map((f) => f.minStock), ["11", NA].map((x) => (x === NA ? NA : Number(x))));
  assert.equal(back.cached.pivot3.get("Alpha")?.max, 7);
});

// Acceptance test against the client's manual workbook (not in the repo). Run with
//   FC_REFERENCE_XLSX="…/FC_forecast_sheet_on 18.11.2026.xlsx" node --experimental-strip-types --test src/lib/fcEngine.test.ts
const ref = process.env.FC_REFERENCE_XLSX;
test("reference workbook: 186/186 products identical at every stage (Excel lookup)", { skip: !ref || !existsSync(ref) ? "FC_REFERENCE_XLSX not set" : false }, async () => {
  const XLSX = await import("xlsx");
  const { readFileSync } = await import("node:fs");
  const { readFcWorkbook } = await import("./fcWorkbook.ts");
  const d = readFcWorkbook(XLSX.read(readFileSync(ref!), { type: "buffer" }));
  const r = runFcEngine({ lines: d.lines3m, lines30: d.lines30, map: d.map, products: d.products, months: d.months, last30: d.last30, mode: "excel", addMissingProducts: false });
  assert.deepEqual(r.allInOne3m.map((x) => x.name), d.cached.allInOne3m.map((x) => x.name));
  assert.deepEqual(r.allInOne30.map((x) => x.name), d.cached.allInOne30.map((x) => x.name));
  for (const p of r.pivot3) assert.deepEqual([p.months.map((v) => v ?? null), p.max], [d.cached.pivot3.get(p.label)?.months, d.cached.pivot3.get(p.label)?.max], p.label);
  for (const p of r.pivot30) assert.equal(p.qty, d.cached.pivot30.get(p.label), p.label);
  assert.deepEqual(r.forecast.map((f) => [f.product, f.peak, f.last30, f.max, f.minStock]), d.cached.forecast.map((f) => [f.product, f.peak, f.last30, f.max, f.minStock]));
});
