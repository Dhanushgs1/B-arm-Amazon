# B-ARM source data — permanent fixes

**APPLIED 1 Dec 2026** (owner approval) as Supabase migration `barm_source_line_key_triggers_20261201` =
`01_line_key_triggers.sql`. Rollback: `01_rollback.sql` (the exact previous functions; previous md5:
order_sku 06885fcf…, fba 86af65a0…, returns 58076d93…, fk_returns b54d1014…). Existing rows were not changed.

Goal: future uploads update correctly and no genuine record is dropped. Existing rows are **not**
hand-edited to match old raw files; they correct themselves as newer uploads arrive. B-ARM only, Lkn
untouched; `barm_daily_fk_orders` is not used.

## Root causes (found 1 Dec 2026)

| Table | Problem | Cause |
|---|---|---|
| `amazon_orders` | Cancellations never land; a 2nd line of the same order + SKU is lost | Insert trigger drops every row whose order + SKU already exists (no update path). Amazon's All Orders report has no order-item ID. |
| `amazon_fba_returns` | Extra units of a multi-unit return are lost | Trigger keys on order + SKU; each returned unit has its own license plate (LPN). |
| `amazon_returns` | A later return of the same item / status changes are lost | Trigger keys on order + SKU. Order Item ID loses its leading zero and is Excel-rounded in older loads; RMA is blank at first and filled later. |
| `fk_returns` | Status changes after the first load are lost | Trigger keys on order + SKU. |
| `fk_orders`, `meesho_barm_ord` | Stale statuses, missing replacement lines | Each upload covers only the newest order dates, once (outside this project). Triggers are fine. |

## Trigger fixes — `01_line_key_triggers.sql` (rollback `01_rollback.sql`)

- **amazon_orders**: same upload (same transaction) → a 2nd line of the order + SKU is ADDED; newer upload →
  status and amounts REPLACED; older or identical file → no change. Assumes one upload = one transaction
  (a bulk insert request). If the loader inserts row by row, a 2nd line still replaces instead of adding —
  the loader should then send each file in one request.
- **amazon_fba_returns**: one row per returned unit (order + SKU + LPN).
- **amazon_returns**: one row per return = order + SKU + Order Item ID (6-digit form) + request day. Blank values
  never overwrite stored ones; a blank-RMA duplicate listing in the same upload never overwrites the RMA copy.
  Two RMAs for one unit on the same day (order quantity 1) stay one return.
- **fk_returns**: skip only fully identical rows; the app counts each return once at its latest load.

`02_trigger_test_temp_only.sql` simulates three uploads (new status, two lines of one SKU, multi-unit FBA
return, RMA filled later, duplicate listing, genuine ₹0 line, old file re-uploaded) on temporary tables —
all pass (1 Dec 2026).

## Key safety (verified on the raw files, 28 Oct – 26 Nov 2026)

- Amazon orders: 2 of 10,496 order + SKU keys have 2 lines (B-SUTPRAC-PAD-5 ×2 at ₹399; one line qty 0) — handled by the same-upload rule.
- FBA returns: 357 rows, 0 blank LPN, 0 keys shared by 2 rows.
- Self-ship returns: 0 orders with 2 different Order Item IDs of one SKU; the 3 keys with 2 rows are all order quantity 1 (one unit listed twice by Amazon).
- Flipkart returns (app key Order ID + SKU + rounded IDs): 849 keys, 0 merging two different return IDs, including 25 orders with 2 returned lines of one SKU. Rounded IDs alone would merge (101 return-ID and 232 order-item buckets) — the Order ID is what keeps them apart.

## Loader (outside this project)

1. Re-upload a rolling window, not only the newest days: Amazon All Orders by **Last Updated Date**;
   Flipkart / Meesho orders for the last 30–45 days — so cancellations and later lines arrive.
2. Never open/save the CSVs in Excel before loading (IDs lose leading zeros / become `1.03352E+24`).
3. Send each file in one request (one transaction).

## Monitoring

`scripts/source-reconcile/run.mjs <raw-folder> <start> <end>` — read-only: lists missing lines, stale
statuses, incomplete days and duplicates between the seller-panel files and the tables. Its
`backfill_proposed.sql` is for review only; the agreed approach is to let newer uploads correct the data.
