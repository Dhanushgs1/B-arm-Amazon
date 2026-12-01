# B-ARM Amazon source-data fixes — PROPOSED, NOTHING APPLIED

Amazon only. Flipkart, Meesho, Website and LKN are not touched.

| File | What it does |
|---|---|
| `01_amazon_line_key_triggers.sql` | Replaces the three "skip duplicate" triggers so a newer load **updates** a line (status, quantity, price) instead of being dropped, and every returned FBA unit (license plate) and every AM return line is kept. |
| `01_amazon_rollback.sql` | Puts the three trigger functions back exactly as they are today. |
| `02_amazon_backfill_proposed.sql` | 16 order status/quantity updates, 15 FBA return units, 5 seller-fulfilled returns, from the Seller Central raw files (28 Oct – 26 Nov). Ends in `rollback;` — change to `commit;` only after review. |

Order to apply (after approval): 1. triggers → 2. backfill → 3. `node scripts/source-reconcile/run.mjs <raw-folder> <start> <end>` (read-only) and expect 0 differing Amazon SKUs.

Test evidence: the trigger functions were exercised on temporary tables only (`../source_data_fixes/02_trigger_test_temp_only.sql`); the report code was regenerated for both weeks with the backfill applied **in memory only** (`src/lib/devSourceOverlay.ts`, local test, refuses production).

Known limit: `amazon_orders` has no `order-item-id` column. Two items of the same SKU in one order (`408-2061872-7269903` B-SUTPRAC-PAD-5) are one row whose quantity is the total; re-loading the same Amazon file would write one item's quantity again. The durable fix is storing `order-item-id` in the loader (outside this project).

Loader changes outside this project: reload Amazon All Orders by **Last Updated Date** for the last 7–14 days (this is what catches Pending → Cancelled); never open the CSVs in Excel before loading.
