# FC Forecast — real Supabase verification and weekly automation (8 Dec 2026)

B-ARM only. Branch `claude/zen-goldberg-x65bec`. **Not merged or deployed. No migration applied. Nothing written to the production database.**
Data: the B-ARM Supabase project `zslujuqitousvywjzqwc` ("B ARM"), read with the public anon key (REST) and read-only SQL.

## Summary

| # | Item | Result |
|---|---|---|
| 1 | Connect to B-ARM Supabase | **PASS** — project `zslujuqitousvywjzqwc`: 1,515 SKU map rows, 186 active products, all `fc_*` functions present. (The host tried first, `glvnq…`, is not the B-ARM project.) |
| 2 | Run the database reconciliation script | **PASS (ran)** — `scripts/fc-reconcile-db.ts`, 24,329 database lines vs 26,849 workbook lines (Aug–Oct). Output: `FC_source_reconciliation.xlsx/.md` |
| 3 | Five sources vs the manual workbook | **FAIL — 8 / 20 channel-month checks identical; 71 / 186 products give the identical forecast.** Amazon Merchant matches exactly; the rest differ for the 4 source reasons below |
| 4 | Missing August Flipkart and Meesho | **Root cause found** — the database has no Flipkart rows before 12 Aug (order report) / 13 Aug (daily), and no Meesho rows before 13 Aug. The tables start there: 2,175 Flipkart and 300 Meesho lines (1–11 and 1–12 Aug) were never loaded. Two single-line date differences: one Flipkart order dated 28 Aug in the database and 29 Aug in the sheet; one Meesho line on 29 Oct is missing from the database |
| 5 | Shopify vs the accounts invoice data | **FAIL — does not match.** Units Aug / Sep / Oct: invoices 82 / 73 / 86, database 84 / 65 / 74; 42 of 123 product-months differ |
| 6 | Manual Seller Flex cancellation handling | **Confirmed — the manual sheet counts cancelled shipments.** All 25 cancelled shipments (Aug 8, Sep 7, Oct 10) are in the SELLER FLEX tab, plus 1 line not in the database (3 Sep, `NASCOOL-SUCSYS-7`, 1 unit). With cancelled included, the database equals the sheet line for line except that one |
| 7 | 31 conflicting SKU mappings, read-only | **PASS** — the live map equals the 18 Nov seed (1,515 / 1,515, 0 changes since). For all 31 conflicting SKUs production holds the workbook's first match. Two (`srk01`, `srk02`) differ only by a trailing space, with 0 units. `FC_sku_conflicts_live_audit.xlsx` |
| 8 | Unmapped SKU UI with approved saves | **PASS (built, tested read-only on live data)** — choose → Review (the engine re-run shows the min-stock effect) → Approve and save writes all mappings in one insert. Existing SKUs are never overwritten and blank SKUs are blocked. The final save was not clicked against production |
| 9 | ~60 calls per page load | **PARTIAL** — measured 56 requests, 5.9–7.3 s (6.1 MB) today. Code now asks for one month per call (about 8 requests per load) with the same rows and the same engine, but it needs migration `20261208130000` (not applied). Until then the page falls back to today's path automatically |
| 10 | Weekly Monday generation, snapshot, Excel, mail after validation | **PASS (built and tested)** — 7 automated tests plus 2 live-data dry runs. Storing snapshots needs the same migration |
| 11 | Reuse existing infrastructure | **PASS** — the existing daily Vercel cron (`/api/cron/scheduled-reports`), `/api/send-email` (Resend), `emailSendingPaused`, the B-ARM Settings recipients, the `fba-forecast-reports` storage bucket, and the FC tables and functions. One new table: `fc_forecast_snapshots` (see below for why not `report_generation_jobs`) |
| 12 | One engine for the website, Excel and weekly job | **PASS** — all three call `runFcForecast` (`src/lib/fcForecastRun.ts`) → `runFcEngine`. On live data the weekly job's workbook reads back identical to the page: 191 / 191 products as of 6 Dec, 190 / 190 as of 15 Nov |
| — | Tests, type-check, lint, build | **PASS** — 807 / 807 app tests (reference-workbook acceptance included); 0 type errors; changed files lint-clean (scheduled-reports.ts keeps its 6 earlier `any` errors); `next build` passes |

## 3. Five sources vs the workbook (Aug–Oct, the workbook's own dates)

| Channel | Aug lines / units, wb → db | Sep | Oct | Last 30 (1–31 Oct) | Reason |
|---|---|---|---|---|---|
| Amazon Merchant | 2,190/2,344 → **same** | **same** | **same** | **same** | — |
| Flipkart (NON_FBF) | 5,366/5,506 → 3,191/3,260 | **same** | **same** | **same** | No database rows 1–11 Aug; one order dated a day apart (28/29 Aug) |
| Meesho | 745/746 → 445/445 | **same** | 458/458 → 457/457 | 457 | No database rows 1–12 Aug; one line missing on 29 Oct |
| Website (B Arm) | 79/82 → 81/84 | 72/73 → 64/65 | 81/86 → 69/74 | 69/74 | Sheet uses accounts invoices; the database has WooCommerce + Shopify orders (item 5) |
| Seller Flex (Amazon) | 331/365 → 323/357 | 432/461 → 424/453 | 565/617 → 555/607 | 555/607 | The database leaves out cancelled shipments; the sheet keeps them (item 6) |

Product forecast with database sales (workbook SKU map, Excel lookup): **71 / 186 identical**. Every difference traces back to these four sources. There is no engine difference: on the workbook's own sales the engine gives 186 / 186 (`FC_reconciliation_report.md`).

## 5. Website: Shopify vs the accounts invoice list

- **Database sources:** WooCommerce (`barm_online_orders`) up to about 21 Sep, then Shopify (`barm_shopify_orders_summary()`) from 17 Sep.
- **The Shopify gap:** Shopify has **no orders 29 Sep – 11 Oct**. The invoice list has 30 lines then.
- **WooCommerce status:** WooCommerce rows after 21 Sep have a blank "Order Status", so the current rule ('received' only) leaves them out.
- **SKU spellings:** invoice SKUs carry tax-rate suffixes (`A001-5`, `B-SUTPRAC-KIT-GL-18%`, `B-OT-DT12-1-18`), while order SKUs don't. Both spellings are in SKUID,NAME, so most of this disappears at product level. 42 of 123 product-months still differ.
- **Database-only lines:** the database also has lines with a blank SKU (4 units in Sep) and `B-DUMMY` (2 units in Oct).
- **Accounts copy in the database:** `barm_online_orders_mis` (invoice numbers, from MIS) covers Jun – 21 Sep only, so it can't replace the invoice list for Oct.

**Decision needed:** keep orders (with the Shopify gap fixed at the source), or load the accounts invoice list each week.

## 6. Seller Flex

- **What the forecast reads:** Seller Flex sales come from the shipments CSV, uploaded on the FC Forecast page into `barm_sellerflex_shipments`. There has been **one upload: Fri 20 Nov 09:58 IST, data 1 Aug – 17 Nov**. Nothing came in on 26/27 Nov or 3/4 Dec.
- **The Upload page card is returns:** "SellerFlex (SF) Returns, data 15 Apr – 3 Dec, synced live from MIS" is **returns**. A CSV dropped there is saved to `barm_amazon_sf_return`; the caption and reports read the MIS table `amazon_seller_flex_return` (Return Type, RMA ID, Pick-up date…). It holds no sales.
- **Possible live source:** the Seller Flex SKUs also appear in the MIS-synced `amazon_orders` (to 3 Dec). Their units are close to, but not the same as, the shipments data:

| Month | Shipments, excl. cancelled | Shipments, incl. cancelled (manual sheet) | `amazon_orders` on Seller Flex SKUs |
|---|---:|---:|---:|
| Aug | 357 | 365 | 364 |
| Sep | 453 | 460 | 454 |
| Oct | 607 | 617 | 607 |
| Nov | 261 (to 17 Nov) | 264 | 509 |

**Decisions needed:**
- (a) Count cancelled Seller Flex shipments as the manual sheet does, or leave them out as now.
- (b) Keep the weekly shipments upload (Thursdays), or switch Seller Flex to `amazon_orders`.

Nothing has been changed.

## 9. Performance (live data, as of 7 Dec: Sep 1 – Dec 7)

| | Requests | Time | Data |
|---|---:|---:|---:|
| Today's request pattern (3 runs, script) | 56 | 7.3 / 5.9 / 6.4 s | 6.1 MB |
| Page in the browser, today (2 loads, includes the dashboard layout's own calls) | 75–76 | table ready in 14.1 / 13.4 s | — |
| After migration `20261208130000` | ~8 (5 month reads, 1 map, product list, sources, names) | each month is ~0.15 s on the server (SQL timing: Aug 6,230 lines, Sep 8,983, Oct 9,116, Nov 7,673); far under the 10 s anon limit | — |

Also changed: the product-name picker no longer reads the map a second time. The bulk read only wraps `fc_sales_lines()` with the same rows and order, and the engine is unchanged. The browser timing after the migration can only be measured once it is applied.

## 10. Weekly automation — test results

**How it runs:**
1. The daily cron (9:00 AM IST) calls `/api/fc-forecast-weekly` for B-ARM.
2. On Monday it builds the forecast as of Sunday, using the same windows as the page.
3. It runs the data checks:
   - every channel reaches the as-of date; Seller Flex may trail by up to 6 days, for the Thursday upload, and the gap is reported;
   - sales in each of the 3 months and in the last 30 days for all 5 channels;
   - no Amazon, Flipkart or Meesho gap of 5 days or more;
   - map and product list loaded;
   - #N/A SKUs are reported but don't block.
4. If all blocking checks pass: it builds the complete workbook (17 manual sheets plus UNMAPPED SKUS, CHECKS and EXCEL VS CLEANED), stores it in `fba-forecast-reports/fc-forecast/<date>/`, writes an `fc_forecast_snapshots` row, and mails it to the B-ARM Settings recipients with week-on-week min-stock changes.
5. If a check fails: it writes a "waiting" row with the reason, and the next daily runs retry that week. A week is mailed once.

The FC page lists the snapshots, offers their workbooks for download, and has "Generate this week's snapshot (no mail)".

| Test | Result |
|---|---|
| Unit: complete data → snapshot, upload, one mail; the attachment reads back to the page's forecast | PASS |
| Unit: Meesho gap → waiting, no upload, no mail; Tuesday retry sends; Wednesday after sending skips; a Tuesday with no waiting run doesn't start one | PASS |
| Unit: mail paused, send failure, read failure, manual no-mail run, no recipient | PASS |
| Unit: stale Seller Flex (17 Nov) blocks; Thursday upload 6 days behind passes with the gap reported; stale Flipkart blocks | PASS |
| **Live dry run, week of 6 Dec** (53 reads, 9.4 s) | **waiting** — "Seller Flex (data to 2026-11-17) — upload the Seller Flex shipments CSV"; the other blocking checks PASS; 16 #N/A SKUs (28 units) reported. Workbook 7.4 MB, 20 sheets, identical to the page for 191 / 191 products |
| **Live dry run, week of 15 Nov** (58 reads, 9.7 s) | **waiting** — "Flipkart 11 days from 2026-08-01; Meesho 12 days from 2026-08-01" (item 4); workbook identical to the page for 190 / 190 |
| Browser, live data, read-only | Page loads 192 products; mapping review shows `b-b-nasal-aspirator-(m&l)` → test name, "not listed → 5"; Back without saving; Download gives "FC forecast sheet on 07-12-2026.xlsx"; the weekly panel says snapshots need the migration. No write calls from the FC page |

The live mail itself was not sent: that needs the migration and deployment.

## Needs your approval

1. **Migration** `supabase/migrations/20261208130000_fc_forecast_bulk_reads_and_weekly.sql`:
   - `fc_sales_lines_json`, `fc_sku_product_map_json`: read-only wrappers;
   - table `fc_forecast_snapshots`. `report_generation_jobs` isn't reused because its email trigger would log every FC mail as an ad spend mail.
2. **Merge and deploy** (the cron call to `/api/fc-forecast-weekly` goes live with it).
3. **Source decisions:**
   - Flipkart and Meesho 1–12 Aug: backfill from the original reports, or accept;
   - Website: orders vs invoices, and the Shopify gap 29 Sep – 11 Oct;
   - Seller Flex: cancelled in or out, and shipments upload vs `amazon_orders`.
4. **Thursday upload:** the Seller Flex shipments CSV needs to be uploaded on the FC Forecast page every Thursday, or the Monday mail waits.

## Reproduce (read-only)

```bash
NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/fc-reconcile-db.ts "FC_forecast_sheet_on 18.11.2026.xlsx" .env.local
NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/fc-weekly-dryrun.ts .env.local out/
NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/fc-db-perf.ts .env.local
NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/fc-db-mapaudit.ts "FC_forecast_sheet_on 18.11.2026.xlsx" .env.local out/map_audit.xlsx
```

`fc-db-drill.ts`, `fc-db-drill2.ts` and `fc-db-drill3.ts` give the per-day, Seller Flex and website breakdowns above.
