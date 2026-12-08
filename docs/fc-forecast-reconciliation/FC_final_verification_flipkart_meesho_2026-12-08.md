# FC Forecast — Flipkart & Meesho corrections: final verification (B-ARM, 2026-12-08)
Scope: B-ARM Flipkart and Meesho only. Supabase project `zslujuqitousvywjzqwc`. Applied after the user's approval; nothing merged, deployed, and no emails enabled.

## Result summary
| # | Check | Result |
|---|---|---|
| 1 | Push commit 974f450 to `claude/zen-goldberg-x65bec`; remote contains all work | **PASS** (remote head = 974f450 at push time; this report is committed after) |
| 2 | Backups taken and verified before changes | **PASS** (see below) |
| 3 | Meesho early-Aug migration applied, no records copied | **PASS** — Aug 445 -> 745 lines / 746 units |
| 4 | 5 Oct Meesho statuses corrected | **PASS** |
| 5 | Nov Meesho panel report downloaded; stale statuses verified | **PASS** — panel shows **12** stale (not 8); all 12 corrected |
| 6 | Flipkart Aug backfill: 2,305 rows, no duplicates | **PASS** — 2,305 inserted; md5 of (id, order id, type, datetime, status, qty, sku) over all 2,305 equals the panel export's; 0 of them duplicate an `order_item_id` |
| 7 | Flipkart stale cancellation corrected | **PASS** — 338477675417868101 APPROVAL_HOLD -> CANCELLED |
| 8 | Before/after row, quantity, SKU-wise, date-wise reconciliation | **PASS** — Flipkart Aug: 31/31 days and all 150 SKU totals computed from panel; Meesho Aug/Sep/Oct/Nov equal panel |
| 9 | No new duplicate sales in other reports | **PASS** with notes below |
| 10 | Historical Excel vs seller panel kept separate; no cancelled order restored | **PASS** |

## Database changes (exact)
1. Function `public.fc_sales_lines` replaced (migration `fc_meesho_early_aug_from_order_history`): adds Meesho days before the daily table starts from `meesho_barm_ord` (latest status per sub-order/day, cancelled excluded). Rollback: `supabase/proposed/fc_meesho_early_aug/01_rollback.sql`.
2. `barm_daily_ms_barm_orders`: 17 rows READY_TO_SHIP -> CANCELLED (5 Oct + 12 Nov), status column only.
3. `barm_flipkart_order_report`: +2,305 rows (tagged `raw->>'source' = 'seller_panel_export_2026-12-08'`; 2,288 NON_FBF, 17 FBF, 112 cancelled), 1 status update. Total rows 19,744 -> 22,049.
No deletes. No other table touched.

## Backups
- `backup_barm_daily_ms_barm_orders_20261208`: 17 rows (full original rows of everything changed). RLS enabled.
- `backup_barm_flipkart_order_report_20261208`: 1 row (the only pre-existing row changed). Inserted Flipkart rows are removable by their source tag.
- Previous `fc_sales_lines` body: in the rollback file.

## Before / after (FC Forecast sales lines, `fc_sales_lines`)
| Channel / month | Before lines / units | After lines / units | Seller panel |
|---|---:|---:|---:|
| Meesho Aug | 445 / 445 | **745 / 746** | 745 / 746 |
| Meesho Sep | 848 / 848 | 848 / 848 | 848 |
| Meesho Oct | 457 / 457 | **452 / 452** | 452 |
| Meesho Nov | 657 / 657 | **645 / 645** | 645 (Nov panel: 711 rows, 645 non-cancelled) |
| Flipkart Aug | 3,191 / 3,260 | **5,366 / 5,506** | 5,366 / 5,506 (NON_FBF, non-cancelled) |
| Flipkart Sep–Dec | unchanged | unchanged | not in scope (not re-verified) |
Flipkart Aug delta: +2,175 lines (1–11 Aug) +1 (31 Aug RETURNED) -1 (28 Aug stale cancel) = +2,175, i.e. 3,191 -> 5,366.

## Panel observations
- The panel itself lists two Aug orders twice (438369077704321100 on 16 Aug, 438413200073042100 on 21 Aug): one RETURNED row and one CANCELLED row. The database mirrors the panel and the workbook counts them the same way; FC counts the RETURNED row once each. Kept as-is.
- 17 pre-existing duplicate `order_item_id`s (RETURNED/DELIVERED pairs) exist in Sep–Dec rows of `barm_flipkart_order_report`. Not created by this work, outside Aug; not changed. Needs its own review.

## Other reports (step 11)
- App code never reads `barm_flipkart_order_report` (uploads write only; Flipkart dashboards read `fk_orders` / `barm_daily_fk_orders`). Only DB consumers: `fc_sales_lines`, `fc_source_dates` (max dates unchanged: report still ends 2026-12-07).
- `barm_daily_ms_barm_orders` is also read by `owner_dashboard_build` (last 30 days, non-cancelled): the 4 corrected Nov rows (12, 14, 16, 22 Nov) now drop out, which is the intended fix. `meesho_barm_ord` was not modified.
- fc_sales_lines adds Meesho early-Aug only for days before the daily table's first date, so no day is counted from two sources (Aug total 745 = 300 early + 445 daily).

## Historical Excel vs current seller panel (kept separate)
- Panel is the current truth. The workbook (18.11/22.11) was built earlier: Meesho Oct 458 vs panel 452 (the cancelled Oct 29 order + 5 stale rows). Flipkart Aug workbook 5,366/5,506 equals panel. Cancelled orders were not restored to match the workbook.

## Remaining discrepancies
- Meesho: none vs panel for Aug–Nov. Dec not verified (no Dec panel export).
- Flipkart: Sep–Dec not verified against the panel; 17 historical duplicate item ids; panel's own duplicated Aug rows.
- Non-cancelling status differences (e.g. RETURN_REQUESTED vs RETURNED) remain in 12–31 Aug daily/report rows; they do not change FC counts.
- `scripts/fc-reconcile-db.ts` was not run; equivalent SQL reconciliation above was used.
