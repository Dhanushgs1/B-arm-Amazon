# Meesho stale-status correction plan (NOT APPLIED — needs approval)

Table: `barm_daily_ms_barm_orders` (B-ARM, project `zslujuqitousvywjzqwc`).

## Problem
13 daily rows are still `READY_TO_SHIP`, but the order history `meesho_barm_ord` already holds a later `CANCELLED` row for the same sub-order. FC Forecast excludes cancelled, so these 13 units are counted wrongly.

| Month | Rows | Units | Verified against |
|---|---:|---:|---|
| Oct 2026 (ids 12378, 12381, 12496, 12723, 12726) | 5 | 5 | **Meesho Supplier Panel Oct export: all five CANCELLED** |
| Nov 2026 | 8 | 8 | order history only (no November panel export downloaded yet) |

Sub-order status history for the five October rows (READY_TO_SHIP loaded 31 Oct – 6 Nov, CANCELLED loaded 6 – 14 Nov in `meesho_barm_ord`) is in `docs/fc-forecast-reconciliation/FC_meesho_flipkart_panel_verification_2026-12-08.md`.

## Plan (4 scripts, run in order, only after approval)
1. `00_backup.sql` — snapshot the 13 rows into `backup_barm_daily_ms_barm_orders_20261208` (the repo's usual `backup_*` pattern).
2. `01_dry_run.sql` — shows exactly the rows that would change. Expect 13 rows (5 Oct + 8 Nov).
3. `02_apply.sql` — sets `order_status = 'CANCELLED'` on those rows only, and only while they are still `READY_TO_SHIP`. Idempotent: a second run changes 0 rows. No inserts, no deletes.
4. `03_rollback.sql` — puts the backed-up status back.

Safe option: apply only the 5 October rows (set `p_through` to 2026-10-31 in `02_apply.sql`) and leave November until a November panel export confirms it.
