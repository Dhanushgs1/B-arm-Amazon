# FC Forecast — replication of the manual FC forecast sheet (for review)

Reference: `FC_forecast_sheet_on 18.11.2026.xlsx` (client workbook, 17 sheets). Branch `claude/zen-goldberg-x65bec`.
Nothing here has been merged, deployed or applied to a database.

## What the website now does

`src/lib/fcEngine.ts` is the one calculation engine. The page, the xlsx download and both reconciliation scripts all use it. It runs the HOW TO DO steps in order:

| HOW TO DO | Workbook | Engine |
|---|---|---|
| 1, 4 | five 3-month tabs and five 30-day tabs | self-ship sales lines per channel (`fc_sales_lines()`) |
| 2, 5 | ALL IN ONE / ALL IN ONE(30days), stacked in the workbook's channel order, `=VLOOKUP(D2,'SKUID,NAME'!A:B,2,0)` | same order, same labels (Merchant, NON_FBF, MEESHO, B Arm, Amazon); VLOOKUP replica |
| 3 | PIVOT 3 MONTHS: rows = NAME, columns = calendar month, sum of quantity; G = `MAX(C:E)` | same |
| 6 | PIVOT 30 days: rows = Name, sum of quantity | same |
| 7–8 | FORECAST SHEET B = `VLOOKUP(A,'PIVOT 3 MONTHS'!A:G,7,0)`, C = `IFNA(VLOOKUP(A,'PIVOT 30 days'!A:B,2,FALSE),0)`, D = `MAX(B,C)`, E = `MAX(ROUND(D*1.5,0),5)` | same, including #N/A when a product is not in the pivot |

The VLOOKUP replica was checked on all 35,988 ALL IN ONE rows, and its NAME equals the workbook's on every row. It is case-insensitive and takes the first matching row. Spaces, line breaks and hidden characters count, as they do in Excel.

Date windows:
- **Historical check:** the workbook's own dates. The 3 months are Aug, Sep and Oct; "last 30 days" is 1–31 Oct, as the team pasted it.
- **Live page:** the last 3 complete calendar months up to the as-of date, and a rolling 30 days (as-of − 29 … as-of).

The two lookups are shown side by side and are never mixed:
- **"As the Excel sheet"** is the default and gives exactly what the manual sheet gives.
- **"Cleaned"** is the same after removing hidden characters and leading/trailing spaces. It also applies step 7, which adds sold products that are missing from the list.

The page names every product whose minimum stock changes between the two. The download lists them on its EXCEL VS CLEANED sheet.

## Results

| Check | Result |
|---|---|
| Engine vs workbook, every stage (`FC_reconciliation_report.*`) | **59 / 59 stage checks PASS; 186 / 186 products identical on Aug, Sep, Oct, Peak, Last 30 days, Max and Minimum stock** |
| Raw sales per channel, both windows (lines and units) | identical |
| ALL IN ONE and ALL IN ONE(30days), row by row in order (Date, channel, SKU, quantity, NAME) | 26,849 / 26,849 and 9,139 / 9,139 identical |
| SKU-wise and product-wise totals | identical |
| PIVOT 3 MONTHS (every month, Grand Total, MAX) and PIVOT 30 days | identical |
| Product list | 186 / 186, same names (trailing space kept) and same order; no duplicates |
| Website end to end (browser) | Workbook sales served through the page's own data path, with the **production** SKU map and product list (`supabase/seed`). As of 31 Oct, Excel lookup: Peak, Max and Min stock 186 / 186. Last 30 days 126 / 186, because the live window is 2–31 Oct and the workbook's is 1–31 Oct. Download: all 17 sheets plus UNMAPPED SKUS, CHECKS and EXCEL VS CLEANED; its FORECAST SHEET equals the page for 186 / 186 |
| Tests | 805 / 805 app tests pass, including the reference-workbook acceptance test (`FC_REFERENCE_XLSX=… node --experimental-strip-types --test src/lib/fcEngine.test.ts`) |
| Type-check, lint, build | 0 type errors. Lint: no new problems (repo-wide count unchanged at 1,096; every changed file is clean). `next build` passes |

### The two products from the first comparison

| Product | Manual Excel | Website (Excel lookup) | Status | Cause, traced from the raw rows |
|---|---|---|---|---|
| Soft and Plastic VD combo | Aug 11, Sep 11, Oct 10 → peak 11, last 30 = 10, max 11, min 17 | the same | PASS | Two B Arm (website) sales in Sep carry the SKU `‎B-VD-PLAS-TPE` with an invisible U+200E in front. Excel's VLOOKUP gives #N/A, so they are left out. With the cleaned lookup: Sep 13 → peak 13 → **min 20 (+3)**. |
| Menopause test Cassette pack of 3 | peak 4, last 30 = 4, max 4, min 6 | the same | PASS | The name ends in a space everywhere: SKUID,NAME rows 1652–1654, both pivots and FORECAST SHEET A. My first comparison trimmed it on one side only. The numbers are the same in both lookups. |

The first comparison found only 184/186 because it used a trimming, hidden-character-stripping lookup and the website's trimmed names. Replicating Excel's own lookup removes both differences.

### Corrected data (cleaned lookup) — impact of the manual sheet's errors

| Product | Min stock, manual | Min stock, cleaned | Reason |
|---|---:|---:|---|
| Soft and Plastic VD combo | 17 | 20 | Hidden U+200E before the SKU (2 units in Sep) |
| Anti- cellulite massager | not listed | 5 | SKU `B-ANTI-C-MASS` pasted with a line break (`\r\n`), so it is #N/A; the product is also missing from column A (step 7) |
| Menopause test Cassette pack of 3 | 6 | 6 | Trailing space in the name only |

The other #N/A sales (`B-CSECTION-(GREEN BELT)15PCS-1`, `B-B-NASAL-ASPIRATOR-(M&L)`, 1 unit each) are not in SKUID,NAME at all. They stay #N/A in both lookups.

## SKUID,NAME audit — recommendations only (nothing changed)

Details are on the `SKU MAP AUDIT` sheet.
- 2,370 rows; 1,515 distinct SKUs. 444 SKUs appear more than once.
- **31 point to different products.** VLOOKUP uses the first row:
  - **Chewy tubes (largest effect):** `B-CT-G` (233 units in 3 months), `B-CT-G-1` (159), `B-CT-Y` (136), `B-CT-B-1` (103) and others. All of their sales go to "Chewy tube MW (Green)", "Chewy tube (Yellow)" and so on, and none to the "… Spiral model" products listed in the later rows.
  - **Mesh nebulizer:** `BMN132` gives "Mesh Nebulizer MY135B (Grey)", not "Mesh Nebulizer my132".
  - **Lactospark:** `SC-LACTO-STR-PK50` gives "Lactospark Strips (Pack of 50)", not "Lactospark Lactatemeter 50 strips".
  - **Placeholder SKUs:** "Nil" and "NoSKU" each point to 4–5 products, and so do the glove codes `MMS`, `SRK01` and `SRK02` (S, M and L under one SKU).
- Suspicious but consistent: `B-UTI-3PARA-PK3` (UTI strips) maps to "Menopause Test Strips (Pack of 4)" in every row. Worth checking.
- The production seed (`supabase/seed/fc_sku_product_map_2026-11-18.json`) holds the same first match as the workbook for every SKU. So the website reproduces these choices, and fixing them means editing the map once it is approved.

## Not verified yet (needs the B-Arm database)

The engine is proven on the workbook's own raw tabs. I have not compared the sales that Supabase returns with those raw tabs, because this session cannot reach the B-Arm project. To run that comparison (read-only, anon key):

```bash
node --experimental-strip-types scripts/fc-reconcile-db.ts "FC_forecast_sheet_on 18.11.2026.xlsx" .env.local
```

It writes `FC_source_reconciliation.xlsx` / `.md`, which compares channel × month, SKU × month and the product forecast. The November build notes already list these source differences:
- Flipkart and Meesho daily data start on 12 and 13 Aug, so August is short.
- Website: the sheet used the accounts invoice list; the database has orders.
- Seller Flex: the sheet appears to count cancelled shipments; `fc_sales_lines()` leaves them out.

Each of these needs a decision before production.

## How to reproduce

```bash
node --experimental-strip-types scripts/fc-reconcile.ts "FC_forecast_sheet_on 18.11.2026.xlsx" docs/fc-forecast-reconciliation
```

It exits non-zero on any difference.
