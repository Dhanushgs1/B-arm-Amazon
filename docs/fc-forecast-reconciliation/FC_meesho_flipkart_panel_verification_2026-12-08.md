# FC Forecast — Meesho and Flipkart verified against the seller panels (8 Dec 2026)

B-ARM only (`zslujuqitousvywjzqwc`). Read-only. **No production data written, no migration applied.**
Raw panel downloads (customer data) are kept OUTSIDE the repo in `fc-evidence-private/` and are not committed.

## Meesho — verified against the Supplier Panel "Download Orders Data" exports (Aug, Sep, Oct 2026)

Panel rows: Aug 868, Sep 954, Oct 509 (statuses DELIVERED / CANCELLED / RTO_COMPLETE / LOST). The FC rule counts every status except CANCELLED.

| Check | Panel | Supabase | Result |
|---|---:|---:|---|
| Aug 1–12, non-cancelled sub-orders | 300 lines / 301 units | `meesho_barm_ord` (latest status per sub-order): 300 / 301 | **identical, also SKU by SKU** |
| Aug 13 – Oct 31, panel non-cancelled sub-orders missing from `barm_daily_ms_barm_orders` | 0 | — | **nothing missing** |
| Aug 13 – Oct 31, non-cancelled lines | 1,745 | 1,750 | 5 stale statuses (below) |
| Aug (whole month) | 445 + 300 = 745 | workbook 745 | matches once Aug 1–12 are included |
| Sep | 848 | 848, workbook 848 | identical |
| Oct | 452 | 457, workbook 458 | explained below |

**Oct 29 "missing record" (workbook 21 lines, database 20): explained, no backfill.** Sub-order `347290308106325184_1` (SKU A015, 1 unit) was READY_TO_SHIP when `meesho_barm_ord` first loaded it (31 Oct) and CANCELLED on 6 Nov; the panel shows it CANCELLED. The workbook counted it before the cancellation. Supabase is right.

**Oct: 5 lines in the daily table that the panel now shows cancelled** (27, 27, 28, 30, 31 Oct). Their daily rows are old READY_TO_SHIP/SHIPPED snapshots that never got the later status. Not a missing-data problem; a status-refresh problem. The workbook also counts them (458).

**Why the Aug 1–12 data is not used today:** `fc_sales_lines` reads only `barm_daily_ms_barm_orders`, whose first date is 13 Aug. The 300 lines already exist in `meesho_barm_ord`, which keeps one row per status change, so the latest row per sub-order must be used.

### Meesho dry-run for approval (nothing executed)
- **Insert:** 0 new records into any table.
- **Option A (recommended, no data change):** migration that changes `fc_sales_lines` to read `meesho_barm_ord` for `report_date < 2026-08-13`, latest status per sub-order, not cancelled. Result: Meesho Aug 445 → 745 lines, 445 → 746 units (equals the workbook).
- **Option B (data write):** copy the 300 latest-status rows into `barm_daily_ms_barm_orders` (columns map 1:1). That table has no unique key besides `id`, so the copy would need a `(sub_order_no, report_date)` anti-join. One of the 300 sub-order numbers (`B-SENBR`, 12 Aug) is reused by a different order on 18 Aug and is already in the daily table, so the key must include the date.
- **Update:** 0. **Skip:** the 5 stale October rows are left untouched (changing them needs approval).

## Flipkart — verified against the Seller Hub panel (B-ARM / GlobalMedTech)
Account check: Business Details show GlobalMedTech = **B-ARM Medical Technologies Pvt Ltd**, so the data is B-ARM's.
Full Aug 1–31 export downloaded (5,713 rows). The workbook's Aug Flipkart figure equals the panel exactly: **NON_FBF, non-cancelled = 5,366 lines / 5,506 units**.

| Check | Result |
|---|---|
| Panel rows 1–11 Aug | 2,302 (2,175 NON_FBF non-cancelled, 110 cancelled, 17 FBF). `barm_flipkart_order_report` has **none** before 12 Aug. |
| The "15 missing rows" | `fk_orders` covers 2,158 of the 2,175 lines by item id, 9 more via its blank-id rows; **8 lines / 8 units exist in no table**; 2 `fk_orders` APPROVAL_HOLD lines are CANCELLED in the panel. |
| 1,042 blank-status records (`fk_orders`, 1–6 Aug) | No item id/status/fulfilment type, so they cannot be filtered for FBF/cancelled. Not used as a source; panel rows replace them. |
| 28 vs 29 Aug date discrepancy | Stale status: 338477675417868101 (28 Aug) is APPROVAL_HOLD in the report table but CANCELLED in the panel. |
| 12–31 Aug rows absent from the report table | 3 (30 Aug CANCELLED; 31 Aug RETURNED counts; 31 Aug CANCELLED). |
| Status differences 12–31 Aug (db → panel) | RETURN_REQUESTED→RETURNED 156, READY_TO_SHIP→RETURNED 12, READY_TO_SHIP→DELIVERED 7, RETURNED→CANCELLED 2, others 3. Only cancelled-ness changes the FC count; in the report table just 1 row flips (the 28 Aug one). |

### Flipkart dry-run for approval (nothing executed) — `supabase/proposed/fc_flipkart_aug_backfill/`
- **Insert:** 2,305 panel rows into `barm_flipkart_order_report` (NOT EXISTS on `order_item_id`). **Update:** 1 status. **Skip:** the rest. **Conflicts:** 0.
- FC effect: +2,176 lines / +2,247 units (non-FBF, non-cancelled).
- Backup, rollback and generator included. No function change is needed.

## Before / after (expected after approval; seller-panel reconciliation)
| Channel / month | Before (Supabase) | After | Panel / workbook |
|---|---:|---:|---:|
| Meesho Aug (lines/units) | 445 / 445 | 745 / 746 (migration 20261208140000) | 745 / 746 |
| Meesho Sep | 848 | 848 | 848 |
| Meesho Oct | 457 | 452 after the 5 stale fixes | panel 452; workbook 458 (counted the cancelled Oct 29 order and the 5 stale rows) |
| Flipkart Aug 1–11 | 0 lines in report table (partly via `fk_orders`) | 2,175 NON_FBF lines | 2,175 |
| Flipkart Aug | 3,189 + 1-11 gap | 5,366 lines / 5,506 units | 5,366 / 5,506 |

Remaining differences after approval: Meesho Oct workbook 458 vs 452 (historical Excel, kept separate from panel); 8 Meesho Nov rows are history-only (no Nov panel export); non-cancelling status differences do not change FC.
**Two reconciliations are kept separate:** historical Excel (workbook 18.11/22.11) vs current seller panel. The workbook is stale where statuses changed later; the panel is the current truth.
