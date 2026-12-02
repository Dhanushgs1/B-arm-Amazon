# Weekly reporting end date — findings and decisions (B-ARM only, nothing applied)

## Stock Purchase Sheet reference (item 2)
- `"Intervals"` is NOT a data-coverage reference. `DashboardContext` mirrors the *selected dashboard date* into it, and different pages set the 7D and 30D columns separately — hence To Date 7D = 26 Nov but To Date 30D = 29 Nov. It is not used.
- The Stock Purchase Sheet itself uses the **reporting date of the last completed upload** (`lastUpload()` in `consolidatedStockUpload.ts`: newest `uploaded_at` → its `snapshot_date`) and a per-week run marker (`barm_weekly_snapshot_runs`: status ok/failed, captured_at). The completion marker follows that pattern: a status row per weekly close holding the reporting end date, not "newest row".

## Flipkart / Meesho advertising (item 5)
| Platform | Tables found | Loaded | Verdict |
|---|---|---|---|
| Flipkart | `barm_daily_fk_ads` (9,227 rows, to 1 Dec), `barm_flipkart_fsn_report` (9,316, to 1 Dec; daily-fed), `barm_flipkart_campaign_performance` (stopped 10 Sep) | daily | no weekly ads source exists |
| Meesho | `barm_daily_ms_barm_ads` (1,878 rows, to 1 Dec); `meesho_barm_ads` and `meesho_adspend` are empty | daily | no weekly ads source exists |
Reports already read ads with `report_date <= end date`, so newer ad days are never included. Now each Flipkart/Meesho Download message also states that ad spend comes from the daily ads upload, only up to the end date, and never moves the date. Permanent option (needs the client's process): a Friday ads export loaded into `barm_weekly_*_ads` tables, or freezing the daily ads at weekly completion.

## 12 Meesho return-date corrections (item 8)
Original June–July source files are not on disk (the only Meesho files found cover 28 Oct–26 Nov). Independent evidence instead: for 9 of the 12 sub-orders the later-loaded `meesho_barm_return_delivered` table carries the same return with a clean ISO date that equals the proposed correction; for the other 3 (`2026-15-06`, `2026-27-06`, `2026-26-06`) the stored text has a "month" above 12, so only the day-first reading is possible. All 12 corrected dates are on or after the order date where an order exists. File-level confirmation needs the original files.

## Progress — independent QA session (appended 2 Dec 2026; QA PAUSED)
Paused at the user's request: completion tracking is being simplified because Grok Bot already handles the Friday uploads; the old trigger design is no longer being tested. Nothing applied to production, pushed or deployed.

Completed
- Code checks on the shared end date: tsc clean; the new unit tests pass (11); daily-fill opt-in and weekly-only isolation confirmed; no LKN code and none of the four Consolidated Stock commits in the working tree.
- ERP/MIS pipeline inspection (read-only): no loader in repo, cron or edge functions; weekly tables are filled by outside batch inserts; Amazon amazon_orders duplicate trigger updates rows instead of inserting.
- Local PGlite environment, performance baseline and a partial run of the old-design scenario suite are saved in `qa-weekly-marker/` (next to the Marketplace360 folder, outside git). Details and results: `qa-weekly-marker/QA-STATUS-20261202.md`.

Pending (resume after the development session finalizes the Grok-based integration)
- Re-test migration, rollback, retries, duplicate and partial uploads, date advancement on the final design.
- Performance before/after for anything added to the load path.
- Browser QA of the four platforms (needs a sign-in on the browser pane), Excel files, Send dry run.
- Overall / Forecasting / Stock Purchase Sheet regression; final PASS/FAIL report for approval.

## Grok-driven completion marker (simplified, 2026-12-02 — supersedes trigger/cron design)

- No cron, no triggers, no row-level monitoring. The existing Friday uploader (Grok Bot) calls ONE function when all weekly files uploaded:
  `select barm_weekly_complete('<weekly_upload_bot_secret>', '<json files>', 'grok');`
  files = `[{platform, source_key, table, file_name, period_start, period_end, row_count}, ...]` for amazon/flipkart/meesho orders + returns tables.
- The function records each file's actual reporting period, row count and validation result per batch, validates every required source (present, period reaches the end date, orders rows > 0, no gap from last completed week, table holds data to the end date) and completes the batch atomically. Any failure → batch stored as `failed`, previous completed date stays in force; reports show a note.
- Daily uploads have no path to it (`barm_daily_*` rejected by CHECK and function). Reports read `barm_weekly_reporting_date_v`.
- Security: SECURITY DEFINER callable with the anon key, but a dedicated Vault secret `weekly_upload_bot_secret` (authorises only this function, rotatable) is required. Manual backup (`barm_weekly_manual_complete`, via dashboard route) = internal secret + allow-listed name + reason; audit control only (shared password).
- Grok's actual interface was not found in the repo/DB, so whether it can make this call is UNVERIFIED: it needs HTTPS to Supabase (RPC endpoint + anon key) and the secret.
- SQL is proposed only (supabase/proposed/…), never executed. Needs: Vault secret, allowed closers, seed call for the current week.
