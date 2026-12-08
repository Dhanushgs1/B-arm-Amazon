# FC Forecast reconciliation — website engine vs manual workbook

Workbook: `sheet.xlsx` · 3 months: 2026-08-01 – 2026-10-31 (Aug, Sep, Oct) · last 30 days: 2026-10-01 – 2026-10-31

**Products matching on all 7 values (Excel lookup): 186 / 186** · stage checks passed: 59 / 59 · result: **PASS**

## Stage checks

| Stage | Check | Manual Excel | Website | Status |
|---|---|---:|---:|---|
| 1. Raw sales (3 months) | NON-FBA SALES order lines | 7459 | 7459 | PASS |
| 1. Raw sales (3 months) | NON-FBA SALES units | 8020 | 8020 | PASS |
| 1. Raw sales (3 months) | FLIPKART SALES order lines | 15779 | 15779 | PASS |
| 1. Raw sales (3 months) | FLIPKART SALES units | 16184 | 16184 | PASS |
| 1. Raw sales (3 months) | MEESHO SALES order lines | 2051 | 2051 | PASS |
| 1. Raw sales (3 months) | MEESHO SALES units | 2052 | 2052 | PASS |
| 1. Raw sales (3 months) | B Arm sales order lines | 232 | 232 | PASS |
| 1. Raw sales (3 months) | B Arm sales units | 241 | 241 | PASS |
| 1. Raw sales (3 months) | SELLER FLEX order lines | 1328 | 1328 | PASS |
| 1. Raw sales (3 months) | SELLER FLEX units | 1443 | 1443 | PASS |
| 1. Raw sales (30 days) | NON-FBF(30days) order lines | 5144 | 5144 | PASS |
| 1. Raw sales (30 days) | NON-FBF(30days) units | 5267 | 5267 | PASS |
| 1. Raw sales (30 days) | NON-FBA(30days) order lines | 2891 | 2891 | PASS |
| 1. Raw sales (30 days) | NON-FBA(30days) units | 3130 | 3130 | PASS |
| 1. Raw sales (30 days) | MEESHO (30days) order lines | 458 | 458 | PASS |
| 1. Raw sales (30 days) | MEESHO (30days) units | 458 | 458 | PASS |
| 1. Raw sales (30 days) | B - Arm(30days) order lines | 81 | 81 | PASS |
| 1. Raw sales (30 days) | B - Arm(30days) units | 86 | 86 | PASS |
| 1. Raw sales (30 days) | SELLER FLEX 30 DAYS order lines | 565 | 565 | PASS |
| 1. Raw sales (30 days) | SELLER FLEX 30 DAYS units | 617 | 617 | PASS |
| 2. ALL IN ONE | rows | 26849 | 26849 | PASS |
| 2. ALL IN ONE | units | 27940 | 27940 | PASS |
| 2. ALL IN ONE | rows identical in order (Date, channel, sku, quantity, NAME) | 26849 | 26849 | PASS |
| 2. ALL IN ONE | #N/A rows | 5 | 5 | PASS |
| 2. ALL IN ONE | #N/A units | 5 | 5 | PASS |
| 2. ALL IN ONE(30days) | rows | 9139 | 9139 | PASS |
| 2. ALL IN ONE(30days) | units | 9558 | 9558 | PASS |
| 2. ALL IN ONE(30days) | rows identical in order (Date, channel, sku, quantity, NAME) | 9139 | 9139 | PASS |
| 2. ALL IN ONE(30days) | #N/A rows | 2 | 2 | PASS |
| 2. ALL IN ONE(30days) | #N/A units | 2 | 2 | PASS |
| 3. SKU-wise sales (3 months) | distinct channel+SKU | 722 | 722 | PASS |
| 3. SKU-wise sales (3 months) | channel+SKU with a different quantity | 0 | 0 | PASS |
| 3. Product-wise sales (3 months) | distinct NAME values | 187 | 187 | PASS |
| 3. Product-wise sales (3 months) | NAME values with a different quantity | 0 | 0 | PASS |
| 3. SKU-wise sales (30 days) | distinct channel+SKU | 537 | 537 | PASS |
| 3. SKU-wise sales (30 days) | channel+SKU with a different quantity | 0 | 0 | PASS |
| 3. Product-wise sales (30 days) | distinct NAME values | 172 | 172 | PASS |
| 3. Product-wise sales (30 days) | NAME values with a different quantity | 0 | 0 | PASS |
| 4. PIVOT 3 MONTHS | month columns | Aug, Sep, Oct | Aug, Sep, Oct | PASS |
| 4. PIVOT 3 MONTHS | row items (incl. #N/A, excl. (blank)) | 187 | 187 | PASS |
| 4. PIVOT 3 MONTHS | items with every month, Grand Total and MAX equal | 187 | 187 | PASS |
| 4. PIVOT 3 MONTHS | Aug total | 9043 | 9043 | PASS |
| 4. PIVOT 3 MONTHS | Sep total | 9339 | 9339 | PASS |
| 4. PIVOT 3 MONTHS | Oct total | 9558 | 9558 | PASS |
| 5. PIVOT 30 days | row items (incl. #N/A, excl. (blank)) | 172 | 172 | PASS |
| 5. PIVOT 30 days | items with an equal quantity | 172 | 172 | PASS |
| 5. PIVOT 30 days | total units | 9558 | 9558 | PASS |
| 6. FORECAST SHEET | products | 186 | 186 | PASS |
| 6. FORECAST SHEET | product names identical, same order | 186 | 186 | PASS |
| 6. FORECAST SHEET | products matching on all 7 values | 186 | 186 | PASS |
| 6. FORECAST SHEET | Aug equal | 186 | 186 | PASS |
| 6. FORECAST SHEET | Sep equal | 186 | 186 | PASS |
| 6. FORECAST SHEET | Oct equal | 186 | 186 | PASS |
| 6. FORECAST SHEET | Peak (B) equal | 186 | 186 | PASS |
| 6. FORECAST SHEET | Last 30 days (C) equal | 186 | 186 | PASS |
| 6. FORECAST SHEET | Max (D) equal | 186 | 186 | PASS |
| 6. FORECAST SHEET | Minimum stock (E) equal | 186 | 186 | PASS |
| 7. Product list | products in the workbook missing on the website | 0 | 0 | PASS |
| 7. Product list | duplicate products on the website | 0 | 0 | PASS |

## The two products from the first comparison

### Soft and Plastic VD combo

- SKUID,NAME rows naming it: row 1349 "B-VD-PLAS-TPE" → "Soft and Plastic VD combo"; row 1350 "B-VD-PLAS-TPE" → "Soft and Plastic VD combo"; row 1351 "B-VD-PLAS-TPE-1" → "Soft and Plastic VD combo"; row 1352 "B-VD-PLAS-TPE" → "Soft and Plastic VD combo"
- ALL IN ONE: Merchant\|"B-VD-PLAS-TPE" — 8 lines, 8 units {"Aug":4,"Sep":2,"Oct":2}; Excel VLOOKUP → "Soft and Plastic VD combo"; cleaned → "Soft and Plastic VD combo"
- ALL IN ONE: Merchant\|"B-VD-PLAS-TPE-1" — 3 lines, 3 units {"Aug":1,"Sep":2}; Excel VLOOKUP → "Soft and Plastic VD combo"; cleaned → "Soft and Plastic VD combo"
- ALL IN ONE: NON_FBF\|"B-VD-PLAS-TPE" — 21 lines, 21 units {"Aug":6,"Sep":7,"Oct":8}; Excel VLOOKUP → "Soft and Plastic VD combo"; cleaned → "Soft and Plastic VD combo"
- ALL IN ONE: B Arm\|"‎B-VD-PLAS-TPE" — 2 lines, 2 units {"Sep":2}; Excel VLOOKUP → "#N/A"; cleaned → "Soft and Plastic VD combo"
- ALL IN ONE(30days): NON_FBF\|"B-VD-PLAS-TPE" — 8 lines, 8 units {"Oct":8}; Excel VLOOKUP → "Soft and Plastic VD combo"; cleaned → "Soft and Plastic VD combo"
- ALL IN ONE(30days): Merchant\|"B-VD-PLAS-TPE" — 2 lines, 2 units {"Oct":2}; Excel VLOOKUP → "Soft and Plastic VD combo"; cleaned → "Soft and Plastic VD combo"
- FORECAST SHEET manual: {"product":"Soft and Plastic VD combo","peak":11,"last30":10,"max":11,"minStock":17}
- Website, Excel lookup: {"product":"Soft and Plastic VD combo","months":[11,11,10],"peak":11,"last30":10,"max":11,"minStock":17}
- Website, cleaned lookup: {"product":"Soft and Plastic VD combo","months":[11,13,10],"peak":13,"last30":10,"max":13,"minStock":20}

### Menopause test Cassette pack of 3

- SKUID,NAME rows naming it: row 1652 "B-MENO-CASSETTE-PK3" → "Menopause test Cassette pack of 3 "; row 1653 "B-MENO-CASSETTE-PK3-1" → "Menopause test Cassette pack of 3 "; row 1654 "B-MENO-CASSETTE-PK3" → "Menopause test Cassette pack of 3 "
- ALL IN ONE: Merchant\|"B-MENO-CASSETTE-PK3" — 1 lines, 1 units {"Oct":1}; Excel VLOOKUP → "Menopause test Cassette pack of 3 "; cleaned → "Menopause test Cassette pack of 3"
- ALL IN ONE: Merchant\|"B-MENO-CASSETTE-PK3-1" — 2 lines, 2 units {"Oct":2}; Excel VLOOKUP → "Menopause test Cassette pack of 3 "; cleaned → "Menopause test Cassette pack of 3"
- ALL IN ONE: B Arm\|"B-MENO-CASSETTE-PK3" — 1 lines, 1 units {"Oct":1}; Excel VLOOKUP → "Menopause test Cassette pack of 3 "; cleaned → "Menopause test Cassette pack of 3"
- ALL IN ONE(30days): Merchant\|"B-MENO-CASSETTE-PK3" — 1 lines, 1 units {"Oct":1}; Excel VLOOKUP → "Menopause test Cassette pack of 3 "; cleaned → "Menopause test Cassette pack of 3"
- ALL IN ONE(30days): Merchant\|"B-MENO-CASSETTE-PK3-1" — 2 lines, 2 units {"Oct":2}; Excel VLOOKUP → "Menopause test Cassette pack of 3 "; cleaned → "Menopause test Cassette pack of 3"
- ALL IN ONE(30days): B Arm\|"B-MENO-CASSETTE-PK3" — 1 lines, 1 units {"Oct":1}; Excel VLOOKUP → "Menopause test Cassette pack of 3 "; cleaned → "Menopause test Cassette pack of 3"
- FORECAST SHEET manual: {"product":"Menopause test Cassette pack of 3 ","peak":4,"last30":4,"max":4,"minStock":6}
- Website, Excel lookup: {"product":"Menopause test Cassette pack of 3 ","months":[0,0,4],"peak":4,"last30":4,"max":4,"minStock":6}
- Website, cleaned lookup: {"product":"Menopause test Cassette pack of 3","months":[0,0,4],"peak":4,"last30":4,"max":4,"minStock":6}

## Cleaned lookup (hidden characters and edge spaces removed, step 7 applied) — not used for the historical match

| Product | Min stock — Excel | Min stock — Cleaned | Change | Reason |
|---|---:|---:|---:|---|
| Menopause test Cassette pack of 3 | 6 | 6 | 0 | Product name has a trailing space in the workbook (no number changes) |
| Soft and Plastic VD combo | 17 | 20 | 3 | SKU "‎B-VD-PLAS-TPE" (B Arm) is #N/A in Excel (hidden character / edge space), matched after cleaning |
| Anti- cellulite massager | not listed | 5 | n/a | SKU "B-ANTI-C-MASS\r\n" (B Arm) is #N/A in Excel (hidden character / edge space), matched after cleaning; Sold in the 3 months but not in FORECAST SHEET column A (HOW TO DO step 7 not done) |

## SKUID,NAME audit (recommendations only — nothing changed)

- 2370 rows; 1515 distinct SKU keys (Excel equivalence: case-insensitive, untrimmed).
- 444 keys appear more than once; 31 of them point to different products (VLOOKUP always takes the first row).
- 4 sold SKU(s) give #N/A; 1 product name(s) in FORECAST SHEET carry an edge space.
- Production seed (`supabase/seed/fc_sku_product_map_2026-11-18.json`): 0 row(s) differ from the workbook's first match; 0 FORECAST SHEET name(s) are not in the product seed exactly as trimmed.

Conflicting duplicates (those with sales in the window first):

| SKU | Rows | VLOOKUP returns | Other product(s) | Units 3m | Units 30d |
|---|---|---|---|---:|---:|
| B-CT-G | 455, 456, 466 | Chewy tube MW (Green) | Chewy tube (Green - Spiral model) | 233 | 70 |
| B-CT-G-1 | 445, 446, 454, 459, 460 | Chewy tube MW (Green) | Chewy tube (Green - Spiral model) | 159 | 37 |
| B-CT-Y | 475, 477, 480, 487 | Chewy tube (Yellow) | Chewy tube (Yellow) - Spiral model | 136 | 17 |
| B-CT-B-1 | 489, 490, 498, 499, 502 | Chewy tube (Blue) | Chewy tube (Blue) - Spiral model | 103 | 17 |
| B-CT-Y-1 | 468, 469, 478, 482 | Chewy tube (Yellow) | Chewy tube (Yellow) - Spiral model | 75 | 24 |
| B-CT-R-1 | 504, 505, 514, 515, 516, 521 | Chewy tube (Red) | Chewy tube (Red) - Spiral model | 43 | 13 |
| B-CT-G-9 | 453, 465 | Chewy tube MW (Green) | Chewy tube (Green - Spiral model) | 39 | 11 |
| B-CT-G-8 | 452, 464 | Chewy tube MW (Green) | Chewy tube (Green - Spiral model) | 34 | 9 |
| BMN132 | 152, 154, 160, 1867, 1868, 1869 | Mesh Nebulizer MY135B (Grey) | Mesh Nebulizer my132 | 22 | 5 |
| SC-LACTO-STR-PK50 | 135, 136, 138, 2294 | Lactospark Strips (Pack of 50) | Lactospark Lactatemeter 50 strips | 16 | 8 |
| B-CT-G-2 | 447, 461 | Chewy tube MW (Green) | Chewy tube (Green - Spiral model) | 15 | 4 |
| B-CT-Y-6 | 474, 484 | Chewy tube (Yellow) | Chewy tube (Yellow) - Spiral model | 11 | 3 |
| B-CT-Y-3 | 471, 483 | Chewy tube (Yellow) | Chewy tube (Yellow) - Spiral model | 7 | 0 |
| B-CT-R-6 | 510, 519 | Chewy tube (Red) | Chewy tube (Red) - Spiral model | 5 | 2 |
| B-CT-B-3 | 491, 500 | Chewy tube (Blue) | Chewy tube (Blue) - Spiral model | 4 | 0 |
| B-CT-G-3 | 448, 462 | Chewy tube MW (Green) | Chewy tube (Green - Spiral model) | 3 | 0 |
| B-CT-B-6 | 495, 501 | Chewy tube (Blue) | Chewy tube (Blue) - Spiral model | 3 | 0 |
| B-CT-R-7 | 511, 520 | Chewy tube (Red) | Chewy tube (Red) - Spiral model | 2 | 1 |
| B-CT-G-6 | 450, 463 | Chewy tube MW (Green) | Chewy tube (Green - Spiral model) | 1 | 0 |
| Nil | 116, 668, 669, 670, 711 | Pack of 100 lancets | Cradle cap scrub / Cradle cap brush / Cradle cap comb - double sided / Postpartum Underwears | 0 | 0 |
| MP04 | 178, 2021 | Neck traction pillow (Blue) | Neck traction Pillow(Blue) | 0 | 0 |
| SC6-1 | 292, 308, 316 | Hemospark STD without strips | Hemospark 25 strips and 25 lancets | 0 | 0 |
| NASCOOL-ANTICHOK-1 | 333, 341, 1916, 1917, 1918 | Sonmol Anti Choking Device | Nascool Anti Choking Device | 0 | 0 |
| B-CT-Y-4 | 472, 481 | Chewy tube (Yellow) | Chewy tube (Yellow) - Spiral model | 0 | 0 |
| B-CT-R-2 | 506, 517 | Chewy tube (Red) | Chewy tube (Red) - Spiral model | 0 | 0 |
| B-CT-R-4 | 508, 518 | Chewy tube (Red) | Chewy tube (Red) - Spiral model | 0 | 0 |
| NoSKU | 834, 835, 1171, 1172, 1224 | Silicone Tip | Syringes for nasal aspirator / IUI Catheter and Syringes
(Insemination kit) / Collection Cup (Insemination kit) / Hydrogel nipple pad  | 0 | 0 |
| HMDDDS | 1789, 1973 | hmd Dispovan Disposable 2.5ml24x1 injection syringe with needle(Pack of 100)-(B-Arm) Medical Needle | Dispovan needle 31G 1ml 0.25x60(Pack of 100 Needles) | 0 | 0 |
| MMS | 1997, 2004, 2202, 2203, 2205 | mammies M Latex Surgical Gloves(Pack of 100) | mammies L Latex Surgical Gloves(Pack of 100) / mammies S Latex Surgical Gloves(Pack of 100) | 0 | 0 |
| SRK01 | 2009, 2089, 2156, 2158, 2159 | Suraksha S Latex Safety Gloves(pack of 100)  | Suraksha L Latex Safety Gloves(pack of 100)  / Suraksha M Latex Safety Gloves(pack of 100) | 0 | 0 |
| SRK02 | 2010, 2085, 2087, 2088, 2160 | Suraksha S Latex Safety Gloves(pack of 100)  | Suraksha L Latex Safety Gloves(pack of 100)  / Suraksha M Latex Safety Gloves(pack of 100) | 0 | 0 |

Full lists: `FC_reconciliation_report.xlsx`, sheets PRODUCT RECONCILIATION, CLEANED COMPARISON, TRACE, SKU MAP AUDIT.
