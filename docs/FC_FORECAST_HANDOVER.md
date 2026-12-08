# FC Forecast — handover (B-ARM) — 8 Dec 2026

- **Repo:** `Dhanushgs1/B-arm-Amazon`
- **Branch:** `claude/zen-goldberg-x65bec`
- **App:** the Next.js dashboard, page `/dashboard/inventory/fc-forecast`. Live site: amazon-ppc-analytics-dashboard.vercel.app.
- **Read first:** `AGENTS.md`. This Next.js version differs from training data; read `node_modules/next/dist/docs/` before changing framework code.

**Hard rules from the user (still in force):**
- B-ARM only. Never touch LKN or AWT ERP.
- Do not merge, deploy, apply migrations, change production data or turn on production emails until the user approves.
- Never correct the production SKU master automatically. Recommend corrections for approval instead.
- Never change the manual business logic silently. Ask first.
- Never commit secrets or `.env.local`.

---

## 1. The manual process being replicated

**Reference file:** `FC_forecast_sheet_on 18.11.2026.xlsx`. It is the client's file and is **not in the repo**: ask the user for it, or use the copy they upload. It has 17 sheets, in this order:

| # | Sheet | Content |
|---|---|---|
| 1 | FORECAST SHEET | A product · B `=VLOOKUP(A2,'PIVOT 3 MONTHS'!A:G,7,0)` · C `=IFNA(VLOOKUP(A2,'PIVOT 30 days'!A:B,2,FALSE),0)` · D `=MAX(B2,C2)` · E `=MAX(ROUND(D2*1.5,0),5)` |
| 2 | HOW TO DO | 8 steps (below) |
| 3 | NON-FBA SALES | Amazon Merchant (self-ship), 3 months |
| 4 | FLIPKART SALES | Flipkart non-FBF, 3 months |
| 5 | MEESHO SALES | Meesho, 3 months |
| 6 | B Arm sales  (trailing space) | Website — **accounts invoice list** (Order Date, SKU, Item Name, Quantity), 3 months |
| 7 | SELLER FLEX | Amazon Seller Flex shipments, 3 months (**includes cancelled**) |
| 8 | ALL IN ONE | 5 channels stacked: Merchant, NON_FBF, MEESHO, B Arm, Amazon. F = `VLOOKUP(D2,'SKUID,NAME'!A:B,2,0)` |
| 9 | PIVOT 3 MONTHS | rows NAME, columns Months > Days > Date, sum of qty; G = `MAX(C:E)` |
| 10 | SKUID,NAME | 2,370 rows, 1,515 distinct SKUs, 31 SKUs mapped to different products |
| 11 | NON-FBF(30days) | Flipkart, last 30 days |
| 12 | NON-FBA(30days) | Amazon Merchant, last 30 days |
| 13 | MEESHO (30days) | Meesho, last 30 days |
| 14 | B - Arm(30days) | Website, last 30 days |
| 15 | PIVOT 30 days | rows Name, sum of qty |
| 16 | ALL IN ONE(30days) | stacked in a different order: flipkart, amazon, meesho, website, sellerflex |
| 17 | SELLER FLEX 30 DAYS  (trailing space) | Seller Flex, last 30 days |

**HOW TO DO:**
1. Paste 3 months of sales into the 5 channel tabs.
2. Stack them into ALL IN ONE and VLOOKUP each SKU against SKUID,NAME. For #N/A, add the SKU to the map.
3. Refresh PIVOT 3 MONTHS; G = MAX of the months.
4. Paste the last 30 days into the five 30-day tabs.
5. Stack them into ALL IN ONE(30days) with the same VLOOKUP.
6. Refresh PIVOT 30 days.
7. Make sure every pivot product is in FORECAST SHEET column A, adding new products.
8. Check for #N/A in column B, scan column E, save as "FC forecast sheet on DD-MM-YYYY" and mail it.

## 2. Business logic, exactly as replicated

All of this is in `src/lib/fcEngine.ts`, the single engine.

**Windows:**
- **Historical check:** the workbook's own dates (Aug, Sep and Oct; last 30 = 1–31 Oct).
- **Live:** the last 3 complete calendar months before the as-of date, plus a rolling 30 days (as-of − 29 … as-of). Built by `fcWindows(asOf)` in `src/lib/fcForecastRun.ts`.

**Stacking:**
- Order matches the workbook: STACK_3M amazon, flipkart, meesho, website, sellerflex; STACK_30 flipkart, amazon, meesho, website, sellerflex.
- Labels are Merchant, NON_FBF, MEESHO, B Arm, Amazon.
- Pasted order within a channel is kept.

**VLOOKUP replica, "excel" mode (the default):**
- Case-insensitive, first matching row wins.
- **No trimming:** hidden characters (U+200B–200F, 202A–202E, 2060, FEFF) and `\r\n` give #N/A.
- A blank product cell returns "0".

**"cleaned" mode:**
- Strips those characters and edge spaces.
- Shown side by side with "excel" mode, never mixed into it.
- `addMissingProducts` (step 7) adds sold products that are missing from the list.

**Pivots and formulas:**
- Pivot keys are case-insensitive.
- FORECAST SHEET: B = the pivot's MAX (#N/A if the product isn't in the pivot); C = IFNA(…, 0); D = MAX(B, C); E = MAX(ROUND(D × 1.5), 5).
- ROUND goes half away from zero.

## 3. Code: what exists and where

**New files (all on this branch):**
- `src/lib/fcEngine.ts`: the engine. `runFcEngine`, `buildLookup`, `compareModes`, `excelRound`, `minStockOf`, channel constants.
- `src/lib/fcWorkbook.ts`:
  - `readFcWorkbook(wb)` reads the client file.
  - `buildFcWorkbook({result, map, modeDiffs, asOf})` writes all 17 sheets with formulas plus cached values, and adds the sheets UNMAPPED SKUS, CHECKS and EXCEL VS CLEANED.
- `src/lib/fcForecastRun.ts`:
  - `fcWindows`, and `runFcForecast` (both lookups plus the diffs). The page, the download and the weekly job all call it.
  - `validateFcData` (completeness checks), `fcWeeklyAsOf`, `snapshotRows`, `weekChanges`.
- `src/lib/fcWeekly.ts`: the weekly job `runFcWeekly(deps, opts)` with I/O passed in, plus the mail subject and HTML, `fcSummary` and `fcSnapshotPath`.
- `src/pages/api/fc-forecast-weekly.ts`: the route that wires real I/O into `runFcWeekly`.
- `src/lib/fcEngine.test.ts`, `src/lib/fcWeekly.test.ts`.
- `supabase/migrations/20261208130000_fc_forecast_bulk_reads_and_weekly.sql`: **NOT APPLIED.**
- Scripts in `scripts/`:
  - `fc-reconcile.ts`: engine vs workbook.
  - `fc-reconcile-db.ts`: database vs workbook.
  - `fc-weekly-dryrun.ts`: weekly job on live data, nothing written.
  - `fc-db-perf.ts`: timings.
  - `fc-db-mapaudit.ts`: SKU conflicts vs the live map.
  - `fc-db-drill.ts`, `fc-db-drill2.ts`, `fc-db-drill3.ts`: per-day, Seller Flex and website drill-downs.
  - `fc-e2e-live.cjs`: read-only browser check on live data.
  - `fc-e2e-mock.cjs`: browser check with mocked Supabase; needs `FC_MOCK_DIR/mock.json`, not committed because it is client data.
- `docs/fc-forecast-reconciliation/`: all reports and evidence (section 12).

**Modified files:**
- `src/app/dashboard/inventory/fc-forecast/page.tsx`, rebuilt:
  - lookup-mode toggle and stage panel;
  - forecast table and xlsx download;
  - unmapped-SKU approval panel and weekly snapshots panel;
  - Seller Flex shipments CSV upload (kept).
- `src/lib/fcForecastData.ts`:
  - `fetchFcLines`: bulk month reads through `fc_sales_lines_json`, falling back automatically to two-day `fc_sales_lines` reads.
  - `fetchFcMap` (through `fc_sku_product_map_json`, with fallback), `fetchFcProductList`, `fetchFcSourceDates`.
  - `fetchFcProductNames(map)` no longer re-reads the map.
  - `saveSkuMappings` saves a batch, refuses any SKU that already exists, inserts only.
  - `fcReadStats` counts reads.
- `src/lib/fcForecastRules.ts` (+ its test): calendar months `blocks()`, `last30Range`, `monthLabel`, `staleChannels`, `fcFileName`, etc.
- `src/pages/api/cron/scheduled-reports.ts`: calls `/api/fc-forecast-weekly` for slot B every day, and adds it to the dry-run summary.
- `src/components/InventoryTabs.tsx`: comment only.
- `src/lib/consolidatedStock.test.ts`: one type fix for errors that were already there.

**Deleted:** `src/lib/fcForecastExport.ts`, replaced by `fcWorkbook.ts`.

## 4. Supabase

**Project:** B-ARM = `zslujuqitousvywjzqwc` ("B ARM", ap-south-1). Do NOT use `glvnqvjnglvnrgfyaypk`; it is not the B-ARM project.
- The Supabase MCP connector reaches this project; use read-only SQL only.
- The anon role has a 10 s statement timeout, and the API returns at most 1,000 rows per request.
- The app reads `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` (`src/lib/supabaseLazy.ts`). For local scripts, put them in an env file outside the repo. The public anon key is available from the Supabase MCP tool `get_publishable_keys`.
- Node's fetch needs `NODE_USE_ENV_PROXY=1` behind the session proxy. The cloud environment "B-arm-Amazon" allows `zslujuqitousvywjzqwc.supabase.co`.

**Existing objects used** (migrations `20261120120000`–`20261120150000`):
- `fc_sku_product_map(sku PK normalized, product, source, updated_at)`: 1,515 rows, all source `client_sheet`, equal to `supabase/seed/fc_sku_product_map_2026-11-18.json`.
- `fc_products(product, active)`: 186 active.
- `barm_sellerflex_shipments`: Seller Flex shipments CSV.
- Functions: `fc_sales_lines(p_from, p_to)` returns day, channel, sku, title, units; also `fc_source_dates()`, `fc_norm_sku`, `fc_mapped_lines`, `fc_forecast`, `fc_unmapped_skus`.

**Channel sources inside `fc_sales_lines`:**

| Channel | Source tables | Filter |
|---|---|---|
| amazon (Merchant) | `amazon_orders` (MIS, fulfillment-channel = Merchant), then `barm_daily_am_orders` after its last date | not cancelled |
| flipkart (non-FBF) | `barm_flipkart_order_report`, then `barm_daily_fk_orders` | not cancelled |
| meesho | `barm_daily_ms_barm_orders` | not cancelled |
| website | `barm_shopify_orders_summary()` (from 17 Sep 2026, qty − refunded, not cancelled) + WooCommerce `barm_online_orders` (Order Status = 'received', not cancelled or returned) | |
| sellerflex | `barm_sellerflex_shipments` | **status not cancelled**; the manual sheet keeps cancelled |

**Other relevant tables:**
- `amazon_seller_flex_return`: MIS **returns**. This is what the Upload page's "SellerFlex (SF) Returns" card shows (15 Apr – 3 Dec). A CSV dropped on that card goes to `barm_amazon_sf_return`. Neither holds sales.
- `barm_online_orders_mis`: invoice-numbered website orders from MIS, Jun – 21 Sep only.
- `report_generation_jobs`: not reused, because its trigger `email_log_from_ad_spend_job` would log every FC mail as an ad spend mail.
- Storage bucket `fba-forecast-reports` (anon write policy) is reused under the folder `fc-forecast/`.

## 5. Results

**Historical (workbook only), `docs/fc-forecast-reconciliation/FC_reconciliation_report.md`:**
- 59/59 stage checks pass; **186/186 products identical**.
- ALL IN ONE 26,849/26,849 rows and ALL IN ONE(30days) 9,139/9,139 rows identical, row by row.
- Corrected comparison (cleaned lookup):
  - Soft and Plastic VD combo goes from 17 to 20 (SKU with a hidden U+200E).
  - Anti- cellulite massager goes from not listed to 5 (SKU pasted with `\r\n`).

**Real database, `FC_source_reconciliation.md` + `FC_supabase_verification_report.md`:**
- 24,329 database lines vs 26,849 workbook lines.
- **8/20 channel-month checks; 71/186 products identical.**
- Amazon Merchant matches exactly. Flipkart and Meesho match for Sep and Oct, apart from the single lines below.

**Discrepancies found:**
- **Flipkart:** no database rows 1–11 Aug (2,175 lines; the tables start 12/13 Aug). One order is dated 28 Aug in the database and 29 Aug in the sheet.
- **Meesho:** no database rows 1–12 Aug (300 lines). One line is missing on 29 Oct.
- **Website:**
  - Invoices 82/73/86 units vs database 84/65/74 (Aug/Sep/Oct); 42/123 product-months differ.
  - **Shopify has no orders 29 Sep – 11 Oct.**
  - WooCommerce rows after 21 Sep have a blank Order Status, so they are dropped.
  - Invoice SKUs carry tax suffixes (`-5`, `-18%`, `-18`, `-0`); both spellings are in the map.
  - Blank-SKU lines (4 units in Sep) and `B-DUMMY` (2 units in Oct) are in the database.
- **Seller Flex:**
  - The sheet = the database **including cancelled** (all 25 cancelled shipments), plus 1 extra line (3 Sep, `NASCOOL-SUCSYS-7`, 1 unit).
  - Only one shipments upload exists: Fri 20 Nov 09:58 IST, data 1 Aug – 17 Nov. The user says uploads happen on **Thursdays**; 26 Nov and 3 Dec are missing.
  - Possible live source: `amazon_orders` (fulfillment-channel Amazon) on Seller Flex SKUs (to 3 Dec). It has no Seller Flex marker. Units by month, Aug/Sep/Oct/Nov:
    - `amazon_orders`: 364 / 454 / 607 / 509;
    - shipments excluding cancelled: 357 / 453 / 607 / 261 (Nov only to 17 Nov);
    - shipments including cancelled: 365 / 460 / 617 / 264.
- **SKU map:** the live map equals the seed. For all 31 conflicting SKUs production = the workbook's first match. `srk01` and `srk02` differ only by a trailing space, with 0 units. Notable conflicts:
  - Chewy tubes `B-CT-*`: e.g. `B-CT-G` (233 units) goes to the MW model, not the Spiral model;
  - `BMN132`; `SC-LACTO-STR-PK50`;
  - placeholder SKUs Nil, NoSKU, MMS, SRK01, SRK02;
  - `B-UTI-3PARA-PK3` maps to Menopause strips.

  Details: `FC_sku_conflicts_live_audit.xlsx` and the SKU MAP AUDIT sheet of `FC_reconciliation_report.xlsx`.

**Performance (live, Sep 1 – Dec 7):**
- Today: 56 requests, 5.9–7.3 s, 6.1 MB (script); in the browser 75–76 requests including the layout, table ready in 13–14 s.
- After the migration: about 8 requests. SQL time per month is about 0.15 s.

## 6. SKU mapping approval workflow (built)

On the FC page, the "#N/A — SKUs not in SKUID,NAME" panel works like this:
1. Pick or type a product per SKU. A new name is flagged "new product".
2. **Review** shows each SKU → product and the min-stock effect. The engine is re-run with the proposals, Excel lookup.
3. **Approve and save** calls `saveSkuMappings`: one insert into `fc_sku_product_map` with source `'dashboard'`.

**Safety:**
- It refuses if any SKU already exists, so existing rows are never changed.
- Blank SKUs can't be mapped.
- SKUs with hidden characters show the "matches X with the cleaned lookup" hint and can't be saved.

It was tested on live data up to Review, then Back. **Approve was never clicked against production.**

## 7. Weekly automation (built, not live)

1. Vercel cron `/api/cron/scheduled-reports` (`vercel.json`, 03:30 UTC = 9:00 IST) calls `/api/fc-forecast-weekly` for slot B every day.
2. `runFcWeekly`:
   - as-of = the latest Sunday on or before yesterday (IST);
   - a new week starts only on Monday; Tuesday–Sunday retry a week that is still waiting;
   - a week that has been sent is skipped.
3. Checks (`validateFcData`), all blocking unless noted:
   - every channel reaches the as-of date; Seller Flex may trail by up to **6 days** (`FC_SELLERFLEX_LAG_DAYS`, for the Thursday upload), and the lag is reported;
   - all 5 channels have sales in each of the 3 months and the last 30 days;
   - no gap of `FC_GAP_DAYS` = 5 days in Amazon, Flipkart or Meesho;
   - map and product list loaded;
   - #N/A SKUs: reported only.
4. **Pass:** the full workbook goes to `fba-forecast-reports/fc-forecast/<asOf>/FC forecast sheet on DD-MM-YYYY.xlsx`, a row is written to `fc_forecast_snapshots` (status sent, generated, paused or failed), and the mail goes through `/api/send-email` to the B-ARM Settings `notifEmail`/`ccEmail`. The mail contains the checks, units per channel, week-on-week changes and the top 15. It respects `emailSendingPaused()`.
5. **Fail:** a "waiting" row with the reason. Nothing is mailed.
6. **Manual:** POST `{trigger:"manual", noMail:true}` from the page button "Generate this week's snapshot (no mail)".
7. The page's weekly panel lists the snapshots with their workbook downloads. It shows "needs migration" until the migration is applied.

## 8. Pending migration: `20261208130000_fc_forecast_bulk_reads_and_weekly.sql` (NOT applied)

It creates `fc_sales_lines_json(date, date)` and `fc_sku_product_map_json()` (stable, security invoker, granted to anon), and the table `fc_forecast_snapshots` (RLS disabled, anon select/insert), the same pattern as the app's other tables.

**Apply (only after approval):** Supabase MCP `apply_migration` on project `zslujuqitousvywjzqwc` with the file contents.

**Rollback:**
```sql
drop function if exists public.fc_sales_lines_json(date, date);
drop function if exists public.fc_sku_product_map_json();
drop table if exists public.fc_forecast_snapshots;
-- optional: remove stored workbooks under storage bucket fba-forecast-reports, folder fc-forecast/
```
The page and the weekly job keep working after a rollback: reads fall back to the two-day path, and the weekly route fails with "Saving the FC snapshot failed".

## 9. Tests and how to rerun them

Results on 8 Dec:
- **807/807** app tests, with the reference workbook; tsc 0 errors; changed files lint-clean (`scheduled-reports.ts` keeps its 6 earlier `any` errors); `next build` passes.
- 10 Supabase Edge (Deno) tests fail under Node. This was already the case: they import `https:` URLs.
- Repo-wide lint has 1,096 problems that were already there.

```bash
FC_REFERENCE_XLSX="/path/FC_forecast_sheet_on 18.11.2026.xlsx" node --experimental-strip-types --test $(find src -name "*.test.ts" | sort)
npx tsc --noEmit -p .
npx eslint src/lib/fc*.ts src/pages/api/fc-forecast-weekly.ts src/app/dashboard/inventory/fc-forecast/page.tsx
npx next build
node --experimental-strip-types scripts/fc-reconcile.ts "/path/FC_forecast_sheet_on 18.11.2026.xlsx" docs/fc-forecast-reconciliation
NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/fc-reconcile-db.ts "/path/FC…xlsx" /path/barm.env /tmp/out
NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/fc-weekly-dryrun.ts /path/barm.env /tmp/weekly 2026-12-07
NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/fc-db-perf.ts /path/barm.env
NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/fc-db-mapaudit.ts "/path/FC…xlsx" /path/barm.env /tmp/map_audit.xlsx
# browser, read-only: build with the env vars, then
DASHBOARD_PASSWORD=<local> SESSION_SECRET=<local> INTERNAL_API_SECRET=<local> npx next start -p 3123
DASHBOARD_PASSWORD=<local> node scripts/fc-e2e-live.cjs /tmp/out
```

`barm.env` (outside the repo) holds two lines, `NEXT_PUBLIC_SUPABASE_URL=https://zslujuqitousvywjzqwc.supabase.co` and `NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon key>`.

## 10. Remaining tasks, in priority order

1. **Get the user's decisions** (section 11) and change `fc_sales_lines` only as decided. That needs a new migration plus approval. Then rerun `fc-reconcile-db.ts`.
2. **After approval: apply migration 20261208130000**, then measure the page again (`fc-e2e-live.cjs` should show ~8 Supabase FC requests) and run "Generate this week's snapshot (no mail)" once.
3. **Seller Flex shipments CSV:** ask the team to upload the 26 Nov and 3 Dec files, or decide to switch to `amazon_orders`. Until then the weekly mail stays "waiting".
4. **After approval: merge and deploy.** The cron then starts the Monday mail, so confirm the recipients in B-ARM Settings first.
5. **Optional:**
   - a backfill plan for Flipkart and Meesho 1–12 Aug (it only affects windows that include August);
   - fix the WooCommerce blank-status rule and the Shopify 29 Sep – 11 Oct gap at the source;
   - corrections to the 31 conflicting SKUs, each only after approval.

## 11. Pending business decisions (user)

1. Seller Flex: count cancelled shipments (as the manual sheet does) or leave them out (as the database does now)?
2. Seller Flex source: the weekly shipments CSV (Thursday) or MIS `amazon_orders` on Seller Flex SKUs?
3. Website: orders (Shopify + WooCommerce; fix the gap and the blank status) or the accounts invoice list?
4. Flipkart and Meesho 1–12 Aug: backfill or accept?
5. Approve the migration, the merge and deploy, and the weekly mail recipients.
6. Which of the 31 SKU-conflict corrections to make, if any (`FC_sku_conflicts_live_audit.xlsx`).

## 12. Evidence in the repo

`docs/fc-forecast-reconciliation/`:
- `README.md`, `FC_reconciliation_report.md` / `.xlsx`: historical, 186/186.
- `FC_source_reconciliation.md` / `.xlsx`: database vs workbook, 71/186.
- `FC_supabase_verification_report.md`: the full PASS/FAIL report.
- `FC_sku_conflicts_live_audit.xlsx`.
- `fc-live-page.png`, `fc-live-mapping-review.png`.
- `evidence/weekly_dryrun_2026-12-06_snapshot_row.json`, `evidence/weekly_dryrun_2026-11-15_snapshot_row.json`, `evidence/fc-real-weekly.png`.

## 13. For the next Claude session: start here

1. Check out the branch:
   ```bash
   git fetch origin claude/zen-goldberg-x65bec && git checkout claude/zen-goldberg-x65bec
   ```
   Read this file and `docs/fc-forecast-reconciliation/FC_supabase_verification_report.md`.
2. **Don't redo** the workbook audit, the engine, the historical reconciliation, the database reconciliation, the August, website and Seller Flex investigations, the SKU audit, the approval UI, the weekly job or its tests. They are done and committed.
3. Ask the user for the reference workbook if you need to run the acceptance or reconciliation tests. Create the `barm.env` file outside the repo (section 9). The anon key comes from Supabase MCP `get_publishable_keys` on `zslujuqitousvywjzqwc`.
4. Continue with section 10, starting from the user's answers to section 11. Never apply the migration, merge, deploy, write production data or send a mail without explicit approval.
5. Commit on `claude/zen-goldberg-x65bec` with the session's attribution trailer, and push. Don't open a PR unless asked.
