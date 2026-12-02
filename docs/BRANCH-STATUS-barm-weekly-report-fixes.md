# Branch `barm-weekly-report-fixes` — status (2 Dec 2026)

Base: production commit 97f15b2. Contains NO Consolidated Stock commits (fc93976, 70b6113, 755b733, 5562431). B-ARM only; LKN untouched.
Nothing here is merged, deployed or applied to any database. Vercel auto-deploy is disabled for this branch (`vercel.json` → `git.deploymentEnabled`) — remove that entry before any intended deploy.

## Commit layout
1. Docs, SQL (migration + rollback + proposed fix), QA assets — the design and tests.
2. Historical/weekly report app code (UNFINISHED — wired to the end-date view that does not exist in production until the migration is approved and applied). Kept as its own commit so it can be reverted/cherry-picked separately.
3. Deployment guard in `vercel.json`.

## Completed
- Common reporting end date rules (`reportingEndDateRules.ts`), Historical resolver (`historicalEndDate.ts`) with named errors, no fallback to newest order date.
- Daily-fill made opt-in (`misAdapters.ts`); weekly/monthly/historical use weekly sources only; Shopify clamped to the common date.
- Meesho return-date rules, weekly totals rules, unit tests (805 node tests, tsc, eslint passed per the dev session); 11 source-isolation tests added by QA.
- Grok-driven completion marker SQL (`supabase/proposed/weekly_upload_completion_marker_20261202.sql`) + rollback; `/api/weekly-upload/close`.
- Local PGlite QA: 31 pass / 5 fail (listed below). Baseline insert performance captured.

## Pending tests (NOT TESTED)
- Browser QA of all four platforms: Last 30 Days, Historical 7/30, four Excel files, Send dry run (needs sign-in at localhost:3012).
- Overall, Forecasting, Stock Purchase Sheet regression.
- Migration/rollback on a Supabase branch; qa2 S9b (test bug) and S14 (anon grant) re-run.
- Simulated next-Friday upload end to end.

## Known limitations / open findings
- S9c: a stale file makes min(period_end) an already-complete date → `already_complete`, no visible failure reason.
- Manual completion validates nothing and can move the date past the data.
- Authorization is a shared secret + typed name, not per-user.
- Grok must report all 10 required sources each week (quiet returns need a declared 0-row file).
- `meesho_barm_return_intransit/ofd` date check uses created_at (declared-period check only).
- Old trigger design (`qa.mjs`, QA-STATUS) is superseded; kept for reference.

## Needs approval later (not done)
Apply migration, create Vault secret `weekly_upload_bot_secret`, allowed closers, seed completion, choose deploy target (Vercel vs mna.b-arm.org), merge to production.

---
## QA run 2 — 2 Dec 2026 (afternoon)

| # | Check | Result | Evidence |
|---|---|---|---|
| V1 | No automatic Vercel deployment for this branch | PASS (as of ~13:45 IST) | GitHub deployments API lists no deployment for 2af3e74 or this ref; newest are for fc93976 (see W1). `vercel.json` guard commit 2af3e74 is in the push. |
| W1 | Existing deployments of the feature branch | **WARNING** | vercel[bot] created a Preview (05:18Z) and a **Production** deployment (05:22Z) of fc93976 (feature/weekly-4-platforms-20261201 tip, includes the 4 Consolidated Stock commits). Not caused by this branch; contradicts the note that production = 97f15b2. Needs the owner to confirm what production is serving. |
| W2 | Repository visibility | **WARNING** | github.com/Dhanushgs1/B-arm-Amazon is PUBLIC, so this branch (SQL, table names, docs) is publicly readable. No secrets were found in it. |
| S1 | Migration + rollback on a Supabase test branch | NOT TESTED — blocked | `create_branch` requires a cost-confirmation id this client cannot obtain (no get_cost/confirm_cost tool); `list_branches` is empty. Local PGlite results (31 pass / 5 fail) still stand. |
| B1 | Reports with the marker view absent (production DB state) | PASS | Download on the 3012 dev server fails with the named error "Weekly upload completion marker (barm_weekly_reporting_date_v) could not be read…" — no silent fallback. |
| B2 | Full browser run of 4 platforms | NOT TESTED — blocked | A fresh dev server on :3016 (proxy mode, this branch) needs a Barm sign-in; the password must be entered by the user. |
| R1 | Amazon Historical report vs raw data (file `Amazon_Historical_Analysis_Report_2026-10-28_to_2026-11-26 (1).xlsx`, 2 Dec 13:25) | PASS | Window label 28-10-2026 to 26-11-2026; embedded AM orders = 10,417 rows, max date 26 Nov; DB amazon_orders (IST day, 28 Oct–26 Nov) = 10,417 rows; report Orders GRAND TOTAL 10,116 = DB sum(quantity) 10,116. |
| R2 | Meesho / Shopify historical files already in Downloads | INCONCLUSIVE — possible FAIL | Meesho file (13:25) says both windows end 01.12; Shopify file (12:41) ends 02.12, while Amazon/Flipkart end 26 Nov and meesho_barm_ord ends 26 Nov. Code on this branch passes the resolved end date, so these were probably made by an older build — must be regenerated and re-checked (B2). |
| R3 | Flipkart totals vs fk_orders | NOT TESTED | DB window 28 Oct–26 Nov: 7,717 rows / 7,884 units; the report's own totals need a definition-by-definition mapping first. |
| G1 | Overall / Forecasting / Stock Purchase Sheet regression | NOT TESTED | Needs signed-in browser. No file of these pages was changed by this branch (diff touches only report pages/exports/API). |
| E1 | Email Send dry run | NOT TESTED | Needs signed-in browser; no email will be sent without approval. |
