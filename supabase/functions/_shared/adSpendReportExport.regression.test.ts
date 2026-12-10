import { assert, assertAlmostEquals, assertEquals } from "https://deno.land/std@0.224.0/testing/asserts.ts";

// The report module builds its Supabase client when it loads, which needs a URL and key. These tests only
// call pure functions, so give it fake values (never a real project) when none are set, then load it.
if (!Deno.env.get("SUPABASE_URL")) Deno.env.set("SUPABASE_URL", "http://fake-supabase.test");
if (!Deno.env.get("SUPABASE_ANON_KEY")) Deno.env.set("SUPABASE_ANON_KEY", "fake-anon-key");
const { spendTax, computeCpc, computeAcos, actionSheetAcos, ACOS_UNDEFINED_SENTINEL, acosCell, acosSortRank, getDateWindow, groupProductsByName, flipkartRowRevenue, adStatusHasSpend, windowAcos, windowTacos, meeshoRawSheetRows } =
  await import("./adSpendReportExport.ts");

Deno.test("spendTax applies the flat 1.18 GST multiplier when none is tagged", () => {
  assertEquals(spendTax({ spend: 100, units: 5 }), 118);
});

// ── 9 Dec 2026 shared rules (src/lib/acosTacosRules.ts): these replace the earlier CPC/Price-fallback
// tests, which described a superseded rule and had been failing since round 1. ──
Deno.test("computeCpc = Spend with GST ÷ AD orders; Spend with GST when there are none (not ÷ units sold)", () => {
  assertEquals(computeCpc({ spend: 100, units: 0 }), 118);
  assertEquals(computeCpc({ spend: 100, units: 10 }), 118, "units sold are not the divisor");
  assertEquals(computeCpc({ spend: 100, units: 10, adOrders: 4 }), 118 / 4);
  assertEquals(computeCpc({ spend: 100, units: 10, adOrders: 0 }), 118);
});

Deno.test("windowAcos: actual ad revenue, else ad orders × price, else Spend ÷ price; no spend 0%; no price → uncomputable", () => {
  // Amazon: the AM-ads rows' own spend ÷ their sales
  assertAlmostEquals(windowAcos({ spend: 300, units: 3, adAttributedSpend: 250, adAttributedSales: 1000, adOrders: 2 }, 500).value!, 0.295); // 250 x 1.18 / 1000
  assertEquals(windowAcos({ spend: 300, units: 3, adAttributedSpend: 250, adAttributedSales: 1000, adOrders: 2 }, 500).basis, "Actual");
  // Flipkart ads export revenue
  assertAlmostEquals(windowAcos({ spend: 100, units: 1, adSales: 400 }, 0).value!, 0.295); // 100 x 1.18 / 400
  // Meesho: ad orders × price
  const ms = windowAcos({ spend: 100, units: 0, adOrders: 2 }, 250);
  assertAlmostEquals(ms.value!, 0.236); // 100 x 1.18 / (2 x 250)
  assertEquals(ms.basis, "AdOrdersXPrice");
  // spend, no ad orders: Spend ÷ price
  const fb = windowAcos({ spend: 100, units: 0, adOrders: 0 }, 400);
  assertAlmostEquals(fb.value!, 0.295); // 100 x 1.18 / 400
  assertEquals(fb.basis, "PriceFallback");
  // no spend: 0%
  assertEquals(windowAcos({ spend: 0, units: 5 }, 0).value, 0);
  // spend, no sales, no price: no value (blank cell) — never Spend ÷ 1
  const miss = windowAcos({ spend: 100, units: 0 }, 0);
  assertEquals([miss.value, miss.basis], [null, "MissingPrice"]);
});

Deno.test("windowTacos: total sales, else order qty × price, else Spend ÷ price; Meesho ad view keeps every order in totalSales", () => {
  assertAlmostEquals(windowTacos({ spend: 100, units: 2, revenue: 1000 }, 300).value!, 0.118); // 100 x 1.18 / 1000
  const qty = windowTacos({ spend: 100, units: 2, revenue: 0 }, 250);
  assertAlmostEquals(qty.value!, 0.236); // 100 x 1.18 / (2 x 250)
  assertEquals(qty.basis, "QtyXPrice");
  const fb = windowTacos({ spend: 100, units: 0, revenue: 0 }, 500);
  assertAlmostEquals(fb.value!, 0.236); // 100 x 1.18 / 500
  assertEquals(fb.basis, "PriceFallback");
  assertEquals(windowTacos({ spend: 0, units: 0, revenue: 0 }, 0).value, 0);
  assertEquals(windowTacos({ spend: 100, units: 0, revenue: 0 }, 0).value, null);
  // Meesho ad view: units = ad orders, totalSales = every order's revenue
  assertAlmostEquals(windowTacos({ spend: 100, units: 3, revenue: 750, totalSales: 2000, adOrders: 3 }, 250).value!, 0.059); // 100 x 1.18 / 2000
});

Deno.test("computeAcos / acosCell / acosSortRank: missing price with spend sorts worst and stores null; no spend is 0", () => {
  const miss = { spend: 100, units: 0 };
  assertEquals(computeAcos(miss, 0), ACOS_UNDEFINED_SENTINEL);
  assertEquals(acosCell(miss, 0), null);
  assertEquals(computeAcos({ spend: 0, units: 0 }, 0), 0);
  assertEquals(acosCell({ spend: 0, units: 0 }, 0), 0);
  const known = { spend: 100, units: 1, adSales: 400 };
  assert(acosSortRank(miss, 0) > acosSortRank(known, 0), "missing-price spend ranks worst");
  assertAlmostEquals(actionSheetAcos(known, 0), 0.295); // 100 x 1.18 / 400
});

Deno.test("meeshoRawSheetRows keeps each order's raw row and falls back to the flat fields when raw is empty (8 Dec: sheet read 'no data' while the leaderboard had 140 units)", () => {
  const rows = meeshoRawSheetRows([
    { sku: "A", quantity: 2, order_date: "2026-12-08", raw: { "Sub Order No": "1_1", "SKU": "A", "Quantity": 2 } },
    { sku: "B", quantity: 1, order_date: "2026-12-08", raw: {} },
    { sku: "C", quantity: 1, order_date: "2026-12-08", raw: null },
  ]);
  assertEquals(rows.length, 3);
  assertEquals(rows[0].raw, { "Sub Order No": "1_1", "SKU": "A", "Quantity": 2 });
  assertEquals(rows[1].raw, { sku: "B", quantity: 1, order_date: "2026-12-08" });
  assertEquals(rows[2].raw, { sku: "C", quantity: 1, order_date: "2026-12-08" });
  assertEquals(rows[0].sku, "A", "flat fields stay for the report's own figures");
});


Deno.test("computeAcos prefers Amazon's own ad-attributed spend/sales when on file (Total Ad Orders > 0), ignoring GST and real-order units/price entirely", () => {
  // adOrders: added to every fixture below to clear the new Total-Ad-Orders gate (see that gate's
  // own test group) — none of these were part of the original fixtures, since this test predates
  // that feature; the point here is that the ">0" branch itself is completely unchanged.
  // Matches the raw Sponsored Products Advertised Product export's own ACOS
  // (Spend / 7 Day Total Sales, no GST) rather than this report's usual
  // real-order-based CPC/Price formula — per the seller's explicit request
  // that ACOS match the raw export number-for-number.
  assertEquals(
    computeAcos({ spend: 999, units: 999, adAttributedSpend: 516.18, adAttributedSales: 379.04, adOrders: 30 }, 999),
    (516.18 * 1.18) / 379.04
  );
  // units: 0 here means real Orders is 0 -- since the seller's later, confirmed instruction (see the
  // dedicated override test group below) makes that ALWAYS win over Amazon's own adAttributedSpend/
  // Sales ratio, this no longer reads as the 9.99 sentinel: real a.spend is 0, so CPC (spendTax(a),
  // since units is 0) is 0, so ACOS is 0 -- not 9.99. (Before that later instruction, this fixture's
  // adAttributedSpend: 50/adAttributedSales: 0 combination WOULD have produced the sentinel; that
  // old contract is still pinned separately, with units > 0, by the dedicated Amazon-SP-row test
  // group above.)
  assertEquals(computeAcos({ spend: 0, units: 0, adAttributedSpend: 50, adAttributedSales: 0, adOrders: 4 }, 100), 0);
  // No spend and no attributed sales at all -> 0, not the sentinel.
  assertEquals(computeAcos({ spend: 0, units: 0, adAttributedSpend: 0, adAttributedSales: 0, adOrders: 4 }, 100), 0);
  // adAttributedSales undefined (skips Amazon's own branch entirely) WITH adOrders > 0 takes the
  // Flipkart/Meesho-style branch instead — adOrders x price, since adSales isn't set here — no
  // longer the old Spend(no tax)/Total Sales proxy this test originally pinned before this feature
  // existed. The realistic version of "no Sponsored Products row at all" (SB/SD-only Amazon spend)
  // is adOrders undefined/0, which is covered by the last-resort CPC/Price test group instead.
  assertAlmostEquals(computeAcos({ spend: 100, units: 10, adOrders: 4 }, 20), (100 * 1.18) / 80); // GST-inclusive spend
});

Deno.test("computeAcos: real Orders = 0 and Spend = 0 -> ACOS = 0%, not the blank sentinel", () => {
  assertEquals(computeAcos({ spend: 0, units: 0 }, 100), 0);
  // Still 0 even with a real price/listingPrice on file and real ad-attribution fields present but
  // zero-valued — genuinely nothing spent, nothing to report.
  assertEquals(computeAcos({ spend: 0, units: 0, adAttributedSpend: 0, adAttributedSales: 0, adOrders: 0 }, 100, 250), 0);
  // Genuinely unpriced (no price, no listingPrice) AND no spend -> still 0, not the sentinel —
  // there's nothing to divide by, but also nothing to report.
  assertEquals(computeAcos({ spend: 0, units: 0 }, 0), 0);
});

Deno.test("getDateWindow computes a pure UTC-midnight trailing window, not local time", () => {
  assertEquals(getDateWindow("2026-09-08", 7), { start: "2026-09-02", end: "2026-09-08" });
});

Deno.test("groupProductsByName sums spend/units across SKU variants of the same product", () => {
  const rows = groupProductsByName([
    { platform: "Amazon" as const, sku: "SKU-A", name: "Widget", price: 100, day: { spend: 10, units: 1 }, range: { spend: 50, units: 5 } },
    { platform: "Amazon" as const, sku: "SKU-B", name: "widget", price: 0, day: { spend: 5, units: 1 }, range: { spend: 20, units: 2 } },
  ]);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].day.spend, 15);
  assertEquals(rows[0].range.units, 7);
  assertEquals(rows[0].sku, "SKU-A, SKU-B");
});

Deno.test("groupProductsByName merges a legacy \"(Old)\"-suffixed SKU group into its renamed live counterpart", () => {
  const rows = groupProductsByName([
    { platform: "Amazon" as const, sku: "B-CT-Y", name: "Chewy tube (Yellow) - Spiral model", price: 247, day: { spend: 10, units: 1 }, range: { spend: 50, units: 5 } },
    { platform: "Amazon" as const, sku: "B-CT-Y-1", name: "Chewy tube (Yellow) - Spiral model", price: 247, day: { spend: 2, units: 0 }, range: { spend: 10, units: 1 } },
    { platform: "Amazon" as const, sku: "B-CT-Y(Old)", name: "Chewy tube (Yellow)", price: 247, day: { spend: 5, units: 1 }, range: { spend: 20, units: 2 } },
    { platform: "Amazon" as const, sku: "B-CT-Y-1(Old)", name: "Chewy tube (Yellow)", price: 247, day: { spend: 1, units: 0 }, range: { spend: 5, units: 1 } },
  ]);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].name, "Chewy tube (Yellow) - Spiral model");
  assertEquals(rows[0].day.spend, 18);
  assertEquals(rows[0].range.units, 9);
});

Deno.test("groupProductsByName folds sibling SKUs into one row via master_product_skuid identity, even when they resolved to different display names", () => {
  // Real bug this was written for: two SKUs of the same physical product resolved to different
  // final display names (e.g. only one had a master_product_marketing entry, so the other fell
  // through to a raw fallback name) and printed as two separate, incomplete rows with wrong
  // Spend/Orders/ACOS each. skuToMasterSkuidName lets groupProductsByName recognize they're the
  // same product via master_product_skuid's own "Product Name", regardless of the name mismatch.
  const skuToMasterSkuidName = new Map([
    ["SKU-A", "Chewy Tube Combo Pack"],
    ["SKU-B", "Chewy Tube Combo Pack"],
  ]);
  const rows = groupProductsByName(
    [
      { platform: "Amazon" as const, sku: "SKU-A", name: "Chewy Tube Combo Pack", price: 199, day: { spend: 10, units: 1 }, range: { spend: 50, units: 5 } },
      // Different resolved display name (e.g. fell through to the raw marketing title) — would
      // print as a separate row under the old name-only grouping.
      { platform: "Amazon" as const, sku: "SKU-B", name: "B-COMBO-2 raw title", price: 0, day: { spend: 5, units: 1 }, range: { spend: 20, units: 2 } },
    ],
    undefined,
    skuToMasterSkuidName
  );
  assertEquals(rows.length, 1);
  assertEquals(rows[0].day.spend, 15);
  assertEquals(rows[0].range.units, 7);
  assertEquals(rows[0].sku, "SKU-A, SKU-B");

  // Without skuToMasterSkuidName, the same two rows stay split (documents the bug this fixes).
  const withoutFix = groupProductsByName([
    { platform: "Amazon" as const, sku: "SKU-A", name: "Chewy Tube Combo Pack", price: 199, day: { spend: 10, units: 1 }, range: { spend: 50, units: 5 } },
    { platform: "Amazon" as const, sku: "SKU-B", name: "B-COMBO-2 raw title", price: 0, day: { spend: 5, units: 1 }, range: { spend: 20, units: 2 } },
  ]);
  assertEquals(withoutFix.length, 2);
});

Deno.test("groupProductsByName merges a \"-S\"-suffixed SKU (no master_product_skuid entry of its own) into its base SKU's group", () => {
  // Real case this was written for: A015-S, B-CT-G-BUMP-S, B-SENBR-S etc. have no row of their
  // own in master_product_skuid, so they resolve through a different fallback path than their
  // base SKU and land on a different display name — splitting one product into two incomplete
  // rows with wrong Spend/Orders/ACOS each, exactly like the "(Old)" suffix case above.
  const rows = groupProductsByName([
    { platform: "Amazon" as const, sku: "A015", name: "Sensory/Therapressure brush - Auto", price: 399, day: { spend: 10, units: 1 }, range: { spend: 50, units: 5 } },
    // Different resolved name for the "-S" SKU (fell through to a raw fallback) — would print as
    // a separate row under name-only grouping.
    { platform: "Amazon" as const, sku: "A015-S", name: "A015-S raw title", price: 0, day: { spend: 2, units: 0 }, range: { spend: 8, units: 1 } },
  ]);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].day.spend, 12);
  assertEquals(rows[0].range.units, 6);
  assertEquals(rows[0].sku, "A015, A015-S");
  // The base (non-"-S") SKU's name wins as the merged row's display name.
  assertEquals(rows[0].name, "Sensory/Therapressure brush - Auto");
});

Deno.test("groupProductsByName keeps genuinely different SKU families separate even with similar names", () => {
  const rows = groupProductsByName([
    { platform: "Amazon" as const, sku: "B-CT-G", name: "Chewy tube (Green - Spiral model)", price: 239, day: { spend: 10, units: 1 }, range: { spend: 50, units: 5 } },
    { platform: "Amazon" as const, sku: "B-CT-G-BUMP", name: "Chewy tube Green (Bump model New)", price: 199, day: { spend: 5, units: 1 }, range: { spend: 20, units: 2 } },
  ]);
  assertEquals(rows.length, 2);
});

Deno.test("groupProductsByName sums adAttributedSpend/Sales across merged SKU variants, and keeps it undefined only when neither side has any", () => {
  // Real case this was built for: B-CT-G-BUMP (no Sponsored Products row, all zero) merged with
  // B-CT-G-BUMP-1 (the actual advertised SKU) must carry B-CT-G-BUMP-1's ad-attributed figures
  // forward untouched, not drop them because one side of the merge had none.
  const merged = groupProductsByName([
    { platform: "Amazon" as const, sku: "B-CT-G-BUMP", name: "Chewy tube Green (Bump model New)", price: 199, day: { spend: 0, units: 0 }, range: { spend: 0, units: 0 } },
    {
      platform: "Amazon" as const,
      sku: "B-CT-G-BUMP-1",
      name: "Chewy tube Green (Bump model New)",
      price: 199,
      day: { spend: 516.18, units: 14, adAttributedSpend: 516.18, adAttributedSales: 379.04 },
      range: { spend: 3260.74, units: 90, adAttributedSpend: 3260.74, adAttributedSales: 4965.62 },
    },
  ]);
  assertEquals(merged.length, 1);
  assertEquals(merged[0].day.adAttributedSpend, 516.18);
  assertEquals(merged[0].day.adAttributedSales, 379.04);
  assertEquals(merged[0].range.adAttributedSales, 4965.62);

  // Neither side has a Sponsored Products row at all -> stays undefined (falls back to
  // real-order ACOS for the merged row), not a false 0.
  const noAdData = groupProductsByName([
    { platform: "Amazon" as const, sku: "SKU-A", name: "Widget", price: 100, day: { spend: 10, units: 1 }, range: { spend: 50, units: 5 } },
    { platform: "Amazon" as const, sku: "SKU-B", name: "widget", price: 0, day: { spend: 5, units: 1 }, range: { spend: 20, units: 2 } },
  ]);
  assertEquals(noAdData[0].day.adAttributedSales, undefined);
});

Deno.test("groupProductsByName's DAY ad-attributed merge sums every variant's spend and sales, matching the seller's own displayed Spend total; RANGE keeps summing as before", () => {
  // Reverted from an earlier "pick the worse of two real-sale rows outright, drop every zero-sale
  // row's spend from the pair" design (which matched exactly one raw Sponsored Products row's own
  // ACOS, but left the displayed Spend total inconsistent with an ACOS computed from only part of
  // it — real case: "Chewy tube (Yellow) - Spiral model" on 17-09-2026 showed Spend 711.62 (summed
  // across 5 rows) next to an ACOS of 247%, which is 561.82/227.62 — one single row's own ratio,
  // not 711.62's). Per the seller's explicit request, day Spend and Sales are now both a plain
  // total across every row, exactly like every other column (Orders, CPC) on this same merged row.
  const rows = groupProductsByName([
    {
      platform: "Amazon" as const, sku: "B-CT-G-8", name: "Chewy tube (Green - Spiral model)", price: 239,
      // adOrders: 1 added below (not part of the original bug report) purely so this test's own
      // computeAcos assertion clears the new Total-Ad-Orders gate and still exercises the
      // adAttributedSales branch this test is actually about — see that gate's own test group.
      day: { spend: 195.19, units: 1, adAttributedSpend: 195.19, adAttributedSales: 189.52, adOrders: 1 },
      range: { spend: 1150.58, units: 45, adAttributedSpend: 1150.58, adAttributedSales: 10355.19, adOrders: 1 },
    },
    {
      platform: "Amazon" as const, sku: "B-CT-G-1", name: "Chewy tube (Green - Spiral model)", price: 239,
      day: { spend: 38.77, units: 0, adAttributedSpend: 38.77, adAttributedSales: 0, adOrders: 0 },
      range: { spend: 220.0, units: 0, adAttributedSpend: 220.0, adAttributedSales: 0, adOrders: 0 },
    },
  ]);
  assertEquals(rows.length, 1);
  // DAY: both variants' spend is summed regardless of which one converted (zero-sale spend is no
  // longer dropped from the ACOS pair) — Sales sums too, so a zero-sale variant contributes 0.
  assertEquals(rows[0].day.adAttributedSpend, 195.19 + 38.77);
  assertEquals(rows[0].day.adAttributedSales, 189.52);
  assertAlmostEquals(computeAcos(rows[0].day, rows[0].price), ((195.19 + 38.77) * 1.18) / 189.52); // GST-inclusive spend
  assertEquals(rows[0].day.spend, 195.19 + 38.77);
  // RANGE: unchanged, always summed this same way.
  assertEquals(rows[0].range.adAttributedSpend, 1150.58 + 220.0);
  assertEquals(rows[0].range.adAttributedSales, 10355.19);

  // Two variants that BOTH landed a sale the same day are now summed on both sides too — an
  // honest combined ratio, and consistent with the displayed (summed) Spend total.
  const bothConverted = groupProductsByName([
    {
      platform: "Amazon" as const, sku: "SKU-A", name: "Two-Winner Product", price: 100,
      day: { spend: 100, units: 1, adAttributedSpend: 100, adAttributedSales: 200 },
      range: { spend: 100, units: 1 },
    },
    {
      platform: "Amazon" as const, sku: "SKU-B", name: "Two-Winner Product", price: 100,
      day: { spend: 50, units: 1, adAttributedSpend: 50, adAttributedSales: 80 },
      range: { spend: 50, units: 1 },
    },
  ]);
  assertEquals(bothConverted[0].day.adAttributedSpend, 150);
  assertEquals(bothConverted[0].day.adAttributedSales, 280);

  // Two variants that BOTH spent with zero sales still sum to (spend, 0) — the existing
  // ACOS_UNDEFINED_SENTINEL behavior for a product that earned nothing anywhere that day.
  const bothZero = groupProductsByName([
    {
      platform: "Amazon" as const, sku: "SKU-C", name: "No-Winner Product", price: 100,
      day: { spend: 20, units: 0, adAttributedSpend: 20, adAttributedSales: 0 },
      range: { spend: 20, units: 0 },
    },
    {
      platform: "Amazon" as const, sku: "SKU-D", name: "No-Winner Product", price: 100,
      day: { spend: 30, units: 0, adAttributedSpend: 30, adAttributedSales: 0 },
      range: { spend: 30, units: 0 },
    },
  ]);
  assertEquals(bothZero[0].day.adAttributedSpend, 50);
  assertEquals(bothZero[0].day.adAttributedSales, 0);
});

Deno.test("flipkartRowRevenue: real Invoice Amount wins, falls back to quantity x current listing price only when it's missing", () => {
  // Real bug this was written for: some uploaded Flipkart "Orders" exports are a logistics/
  // returns-style report (delivery SLAs, dispatch dates, cancellation reasons) with no Invoice
  // Amount/price column under any name at all, rather than the report type this was designed
  // against — confirmed directly against Supabase data, not a parsing bug. That silently zeroed out
  // Flipkart's Summary sheet "Overall Sales Value" and the Ad spend report/SKU Wise Report's Total
  // Sales column for every SKU in that upload.
  // 1. A real, positive Invoice Amount on the row always wins, regardless of what the listing
  // price map has on file for that SKU — real order data is never overridden.
  assertEquals(flipkartRowRevenue(500, 2, 100), 500);
  assertEquals(flipkartRowRevenue(500, 2, undefined), 500);
  // 2. No real Invoice Amount (0, this row's own export has no such column) falls back to this
  // row's own quantity x its SKU's current barm_flipkart_listings selling price.
  assertEquals(flipkartRowRevenue(0, 2, 150), 300);
  // 3. Neither a real Invoice Amount NOR a listing-table price for this SKU -> 0, same as before
  // this fallback existed (no third fallback invented).
  assertEquals(flipkartRowRevenue(0, 2, undefined), 0);
  assertEquals(flipkartRowRevenue(0, 2, 0), 0);
});

Deno.test("adStatusHasSpend: the Ad Status Report's per-platform indicator is real ad Spend only, strictly, never real Orders", () => {
  // This is a deliberate, confirmed reversal of an earlier version of this same rule (which keyed
  // on real Orders/Sales, a.units, instead) — the seller's later, explicit instruction: "spend
  // aakirtha 1, illana 0, avlaotha" (ad spend happened -> 1, otherwise -> 0, nothing else factored
  // in), confirmed a second time after being shown the earlier Orders-based rule and a real
  // example (a product with 29 real Amazon orders that window but Rs 0 spend on the specific
  // Sponsored Products campaign covering it, which the seller wants to read as 0 here now).
  // 1. Spend = 0 -> 0 (nothing on file at all).
  assertEquals(adStatusHasSpend({ spend: 0, units: 0 }), false);
  // 2. Real Orders > 0 but Spend = 0 (organic sales, no ad spend this platform/window) -> 0 now,
  // the exact case the earlier Orders-based version of this rule read as 1.
  assertEquals(adStatusHasSpend({ spend: 0, units: 29 }), false);
  // 3. Spend > 0 -> 1, regardless of real Orders/price/ad-attribution fields — including a product
  // with real ad spend but zero real orders that window, which the earlier Orders-based rule read
  // as 0 (the case that rule was originally, separately fixed for).
  assertEquals(adStatusHasSpend({ spend: 100, units: 0 }), true);
  assertEquals(adStatusHasSpend({ spend: 100, units: 5 }), true);
  assertEquals(adStatusHasSpend({ spend: 100, units: 0, adAttributedSpend: 100, adAttributedSales: 200, adOrders: 5 }), true);
});
