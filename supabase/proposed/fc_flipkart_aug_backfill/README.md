# Flipkart Aug backfill proposal (APPLIED 2026-12-08 after approval)
Source: Flipkart Seller Hub order export for Aug 2026 (B-ARM / GlobalMedTech = B-ARM Medical Technologies Pvt Ltd), kept outside the repo.
- Insert 2,305 panel rows missing from `barm_flipkart_order_report` (2,302 for 1-11 Aug incl. 110 cancelled + 17 FBF, plus 3 for 30-31 Aug). NOT EXISTS on `order_item_id`.
- Update 1 status: 338477675417868101 APPROVAL_HOLD -> CANCELLED.
- No function change needed: `fc_sales_lines` already reads this table up to its max order_date and the daily table only after it.
- `generate_sql.py` rebuilds `02_apply.sql` from the private panel export. Order: 00_backup, 01_dry_run, 02_apply, 03_rollback if needed.
