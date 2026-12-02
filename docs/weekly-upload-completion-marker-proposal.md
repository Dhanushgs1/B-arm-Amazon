> **SUPERSEDED 2026-12-02** — trigger/cron design dropped. The existing Grok upload bot now calls `barm_weekly_complete` once after a successful Friday upload. See `docs/weekly-reporting-end-date-decisions-20261202.md` (Grok-driven completion marker).

# Weekly upload completion marker — proposal (B-ARM only, NOT applied)

Status: proposal for approval. No database change, push or deploy has been made. LKN is not touched.

## 1. Existing mechanism check (reuse first)

| Candidate | Finding | Reusable? |
|---|---|---|
| `mis_upload_log` | `status` / `committed_at` per file, but only for monthly MIS inputs (flipkart_monthly_mis_input, amazon_mtr_b2b, barm_online/offline_orders_mis, meesho_tcs_*). | No — does not cover `amazon_orders`, `fk_orders`, `meesho_barm_ord`. |
| `upload_history` | Success/failed rows, but only `barm_fba_*`, last entry 23 Sep. | No |
| `"Intervals"` | Holds From/To dates for 30D/7D, no rows returned. | No |
| `report_generation_jobs` | Report jobs, not uploads. | No |
| Stock Purchase Sheet | `lastUpload()` = newest `uploaded_at`, returns its `snapshot_date`. It is the pattern (reporting date of the last completed upload, not its timestamp) but is tied to the consolidated-stock tables. | Pattern only |

Conclusion: no existing mechanism covers the weekly orders, returns and ads loads, so a new marker is proposed.

## 2. Schema (files in `supabase/proposed/`)

- `barm_weekly_source_config` — the WEEKLY tables per platform and source (orders / returns / ads), how to read each table's date, and the allowed lag for returns. A CHECK blocks any `barm_daily_*` table from ever being listed.
- `barm_weekly_upload_batch` — one row per close attempt: `batch_id`, `reporting_end_date`, `status` (open / complete / failed / superseded), `attempt`, `validation_result`, `failure_reason`, `opened_by`, timestamps. Unique index: one `complete` batch per date; one `open` attempt per date.
- `barm_weekly_upload_source` — per batch and source: `platform`, `source_key`, `table_name`, `min_date`, `max_date`, `row_count`, `validation_status`, `validation_detail` (the "data coverage" and "validation result").
- `barm_weekly_close_batch(p_end, p_opened_by, p_note)` — the only way to mark a week complete (service role only). It validates every required source, then sets `complete` or `failed` atomically.
- `barm_weekly_reporting_date_v` — what reports read: `complete_end_date` plus `latest_attempt_status` / `latest_failure_reason` for the warning.

Required sources (all must pass): Amazon orders `amazon_orders`, returns `amazon_returns` / `amazon_fba_returns` / `amazon_seller_flex_return`, ads `barm_amazon_sp_advertised_product` / `_sb_campaign` / `_sd_campaign`; Flipkart `fk_orders`, `fk_returns`, `barm_flipkart_fsn_report`; Meesho `meesho_barm_ord`, `meesho_barm_return_delivered/_intransit/_ofd`, `meesho_barm_ads`. Shopify has no weekly upload; it follows the date.

## 3. Behaviour against each requirement

- **Reporting end date, batch id, platform, coverage, validation, status:** batch + source tables above.
- **Advance only when everything is complete and valid:** the date moves only when `barm_weekly_close_batch` finds every required orders, returns and ads source covering the date. Orders and ads: newest date on or after the reporting date. Returns: newest date within the allowed lag of it (returns trail orders; open question Q2).
- **Failure or partial load:** the batch is stored as `failed` with the failing source named; `barm_weekly_reporting_date_v.complete_end_date` stays the previous successful date and the page shows the warning with the reason.
- **Daily uploads never update it:** daily tables are not in the config (CHECK enforced), there are no triggers on any `barm_daily_*` table, and only the server-side close function writes batches.
- **Same date for four platforms:** one `complete_end_date`; Shopify gets the same window.
- **Automatic advancement:** after the Friday loads, a close call with the new date validates and, if it passes, advances the date; nothing else moves it. Trigger options in Q1.
- **Duplicate prevention:** closing an already complete date returns `already_complete` with no change; a date earlier than or equal to the last complete one is rejected.
- **Safe retries:** an advisory lock serialises closers; a retry marks the stale open attempt `failed` and opens attempt n+1; re-running after fixing a source is the retry.
- **Existing calculations and workflows:** unchanged. Only the end-date source changes.

## 4. Integration plan (code is owned by the Weekly Sales Report session)

1. Review and approve the SQL; apply it first on a Supabase branch.
2. `resolveHistoricalEndDate` (`src/lib/historicalEndDate.ts`) reads `barm_weekly_reporting_date_v`; the selected date is clamped to `complete_end_date`. If the view is empty or unreadable it throws a named `ReportingEndDateError` (no fallback to newest order date). The notes/warning carry `latest_failure_reason` when the newest attempt failed or is open.
3. New server route `POST /api/weekly-upload/close` (session or internal-secret guarded) calls the RPC with the service role. An "Complete weekly upload" action on the Upload page uses it and shows the per-source result.
4. Weekly, Monthly and Historical Download, `send-platform-report`, `send-historical-email`, `weekly-report` and the scheduled emails already call the resolver, so they follow automatically.
5. Seed: after approval, one validated close call for the current week (not a hardcoded date in code).

## 5. Rollback

1. Revert the resolver commit (it returns to the newest-order-day rule from the current uncommitted change).
2. Run `weekly_upload_completion_marker_20261202_rollback.sql` (drops the view, function and three tables). Export `barm_weekly_upload_batch` first if its history is wanted.
3. Nothing else depends on these objects; no existing table is altered.

## 6. Test cases (run on a Supabase branch before production)

| # | Case | Expected |
|---|---|---|
| T1 | Close with all required sources covering the date | `complete`; view shows that date |
| T2 | One orders source short of the date | `failed`, source named; previous date kept; warning shown |
| T3 | Ads source short only | `failed`; previous date kept |
| T4 | Returns within lag vs beyond lag | pass vs fail |
| T5 | Table missing or text date unparseable | recorded as failed `query error`, never skipped |
| T6 | Close same date twice | second call `already_complete`, no new row |
| T7 | Close an earlier date than the last complete | exception, no row changed |
| T8 | Retry after failure fixed | new attempt, old open one marked failed, then `complete` |
| T9 | Two simultaneous closes | serialised; one completes, other `already_complete` |
| T10 | Insert a `barm_daily_*` table into config or source | CHECK / FK rejects |
| T11 | Load daily tables with newer dates, no close | `complete_end_date` unchanged |
| T12 | Insert newer order rows without a close | `complete_end_date` unchanged |
| T13 | Simulated next Friday: load all weeklies, close new date | date advances; all four platforms report it |
| T14 | `anon` calls the function | permission denied |
| T15 | Reports: Download and Send dry run for four platforms after T13 | windows end on the new date; the four Excel files agree |
| T16 | Overall, Forecast, Stock Purchase Sheet pages | unchanged output |

## 7. Open decisions for the user

- **Q1 — what triggers the close:** a button on the Upload page after Friday's uploads (simplest, recommended), or a low-frequency scheduled check (Fri–Sun only; earlier slow-down came from frequent pg_cron jobs, so not frequent).
- **Q2 — returns rule:** returns normally trail orders. The proposal requires the newest return within 7 days of the reporting date; confirm 7.
- **Q3 — text date formats:** several source tables store dates as text (`amazon_returns`, `fk_returns`, `meesho_*`); their exact formats must be confirmed on the branch before the config is final (marked in the SQL).
- **Q4 — who may close:** any signed-in dashboard user, or specific people only.
