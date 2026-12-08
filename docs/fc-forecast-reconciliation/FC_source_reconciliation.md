# FC Forecast — database sales vs the workbook's raw tabs

Window 2026-08-01 – 2026-10-31; database lines 24329; workbook lines 26849.

| Channel | Month | Lines wb | Lines db | Units wb | Units db | Status |
|---|---|---:|---:|---:|---:|---|
| Merchant | Aug | 2190 | 2190 | 2344 | 2344 | PASS |
| Merchant | Sept | 2378 | 2378 | 2546 | 2546 | PASS |
| Merchant | Oct | 2891 | 2891 | 3130 | 3130 | PASS |
| NON_FBF | Aug | 5366 | 3191 | 5506 | 3260 | DIFF |
| NON_FBF | Sept | 5269 | 5269 | 5411 | 5411 | PASS |
| NON_FBF | Oct | 5144 | 5144 | 5267 | 5267 | PASS |
| MEESHO | Aug | 745 | 445 | 746 | 445 | DIFF |
| MEESHO | Sept | 848 | 848 | 848 | 848 | PASS |
| MEESHO | Oct | 458 | 457 | 458 | 457 | DIFF |
| B Arm | Aug | 79 | 81 | 82 | 84 | DIFF |
| B Arm | Sept | 72 | 64 | 73 | 65 | DIFF |
| B Arm | Oct | 81 | 69 | 86 | 74 | DIFF |
| Amazon | Aug | 331 | 323 | 365 | 357 | DIFF |
| Amazon | Sept | 432 | 424 | 461 | 453 | DIFF |
| Amazon | Oct | 565 | 555 | 617 | 607 | DIFF |
| Merchant | 30 days 2026-10-01–2026-10-31 | 2891 | 2891 | 3130 | 3130 | PASS |
| NON_FBF | 30 days 2026-10-01–2026-10-31 | 5144 | 5144 | 5267 | 5267 | PASS |
| MEESHO | 30 days 2026-10-01–2026-10-31 | 458 | 457 | 458 | 457 | DIFF |
| B Arm | 30 days 2026-10-01–2026-10-31 | 81 | 69 | 86 | 74 | DIFF |
| Amazon | 30 days 2026-10-01–2026-10-31 | 565 | 555 | 617 | 607 | DIFF |

SKU-month rows with a different quantity: 229. Products with an identical forecast: 71 / 186.

Details: FC_source_reconciliation.xlsx (CHANNEL MONTHS, SKU DIFFERENCES, PRODUCT FORECAST).