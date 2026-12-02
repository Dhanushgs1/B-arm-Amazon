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
