# B-ARM source data fixes (proposed — nothing applied)

Cross-check of the source tables against the seller-panel raw files, 28 Oct – 26 Nov 2026 (1 Dec 2026).
B-ARM tables only; Lkn untouched. Report calculations unchanged; `barm_daily_fk_orders` is not used.

## Root causes

| Platform | Symptom | Root cause |
|---|---|---|
| Amazon orders | 15 orders cancelled on Amazon still Pending/Shipped in `amazon_orders` | `prevent_duplicate_order_sku` trigger (+ UNIQUE order+SKU) drops every later row for an order+SKU, so a newer status never lands. Loads also cover each order-date window only once. |
| Amazon FBA returns | 15 returned units missing (e.g. 171-4551972-0445945: 3 units, 1 stored) | `prevent_duplicate_fba_returns` keys on order+SKU; each returned unit has its own license-plate-number. Not a partial upload — the 25/26 Nov gap is these dropped units. |
| Amazon self-ship returns | 5 returns missing (28 Oct – 12 Nov); both report weeks match | `prevent_duplicate_returns` keys on order+SKU (drops a 2nd return of one item). Order Item ID is stored without its leading zero and Excel-rounded in older loads. |
| Flipkart orders | 14 order items missing, 9 stale statuses | Loads cover a recent order-date window once. Lines created later for older orders (12 of 14 are replacement lines created after a return) and later cancellations never arrive. Trigger is fine. |
| Flipkart returns | IDs Excel-rounded (May – 21 Nov loads) | Fixed in report code (3f4bbdd); trigger also drops later loads of an order+SKU. |
| Meesho orders | 5 cancelled sub-orders still READY_TO_SHIP/PENDING | Same load-window gap (26/27 Nov loads cover only orders from 20 Nov). Trigger is fine. |
| Meesho returns | — | Match exactly. |
| Shopify | — | Shopify admin order list matches the webhook table exactly (both weeks, order numbers, totals, cancellations). |

## Files

- `01_line_key_triggers.sql` — trigger functions keyed on the true line; newer status updates in place.
- `01_rollback.sql` — restores the current functions exactly.
- `02_trigger_test_temp_only.sql` — test on temporary tables only (ran 1 Dec 2026: all scenarios pass).
- Backfill: generated per window by `scripts/source-reconcile/run.mjs` (`backfill_proposed.sql`, ends in `rollback;`).

## Permanent reconciliation

`node scripts/source-reconcile/run.mjs <raw-folder> <start> <end>` (read-only) — compares the raw
seller-panel files with the tables line by line: missing lines, stale statuses, quantity mismatches,
lines only in the DB, incomplete days, duplicate rows; writes `Source_Reconciliation.xlsx` (per-SKU
before / after / raw for the last two Friday–Thursday weeks) and `backfill_proposed.sql`.

## What the loader (outside this project) must change

1. Re-load a rolling window, not just the new week: Amazon All Orders by **Last Updated Date** (last 7–14
   days) catches every status change; Flipkart Orders and Meesho Orders for the **last 30–45 days** by order
   date, so cancellations, returns and replacement lines on older orders arrive.
2. Never open/save the CSVs in Excel before loading (IDs lose leading zeros and become `1.03352E+24`).
3. Apply `01_line_key_triggers.sql` so reloaded rows update status instead of being dropped.

## Order of applying (after approval)

1. `01_line_key_triggers.sql` 2. backfill (`commit` instead of `rollback`) 3. rerun `run.mjs` — expect
0 SKUs differing for orders and returns.
