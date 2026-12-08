# FC Forecast – production deployment (B-ARM), 2026-12-08

**Production URL:** https://amazon-ppc-analytics-dashboard.vercel.app (page: /dashboard/inventory/fc-forecast)
**Deployed commit:** c8b8ff6 (branch `feature/weekly-4-platforms-20261201` fast-forwarded 7bd7666 → c8b8ff6; same commit on `claude/zen-goldberg-x65bec`)
**Deployment:** `vercel redeploy … --target production`, build `dpl` of c8b8ff6 rebuilt with the Production environment variables → status **Ready**, aliased to the production domain. Previous production deployment (rollback target): `7bd7666`, https://amazon-ppc-analytics-dashboard-2elxgiqzu-dhanushgs1s-projects.vercel.app

Why a redeploy and not a promote: pushes to the branch only build a *Preview*, and the Preview environment lacks the production variables (NEXT_PUBLIC_SUPABASE_*, DASHBOARD_PASSWORD, INTERNAL_API_SECRET, CRON_SECRET, SMTP). Promoting that build would have broken the live site.

## Checks before deploying
| Check | Result |
|---|---|
| All commits pushed | PASS (local = origin at c8b8ff6) |
| Production branch | `feature/weekly-4-platforms-20261201` (all earlier production deployments came from its commits; GitHub default branch is the stale `fix-ad-spend-acos-blank`) |
| Merge conflicts | PASS: production tip 7bd7666 is an ancestor, fast-forward, 0 conflicts; the 9 FC commits touch only FC files, one additive line block in `scheduled-reports.ts`, a comment in `InventoryTabs.tsx` and a type annotation in a test |
| Supabase migrations | PASS: `fc_meesho_early_aug_from_order_history` and `fc_forecast_bulk_reads_and_weekly` recorded as applied; functions and `fc_forecast_snapshots` exist |
| Flipkart / Meesho corrections | PASS: Meesho Aug 745 lines, Flipkart Aug 5,366, Sep–Nov 25,755 lines |
| FC workflow | PASS (see FC_save_workflow_test_2026-12-08.md): date range, generation, unmapped detection, manual name, permanent save, recalculation, persistence after refresh, 20-sheet download, test row removed, table identical to backup |
| Tests / type-check / build | PASS: 807 of 808 tests pass (1 skipped), `tsc --noEmit` clean, `next build` OK; Vercel build Ready |
| Daily / weekly / monthly reports | PASS by code diff: no report or email route changed. The only cron change adds one FC call, which is switched off (below). Not exercised live (no mail sent in this task) |
| Seller Flex warning | PASS: page shows "Seller Flex: 17 Nov 2026 (before the as-of date)" and an amber alert |

## FC weekly emails stay OFF
The cron now also calls `/api/fc-forecast-weekly` daily. It returns `disabled` and does nothing (no data read, no snapshot, no mail) unless the Vercel variable `FC_WEEKLY_EMAILS_ENABLED=true` is set. It is not set. Existing mail automations are unchanged. Note: `EMAIL_SENDING_PAUSED` is not set in Production, so the existing daily/weekly mails run as before.

## Live verification
Public checks after deploy: production deployment Ready on the production alias; `/api/fc-forecast-weekly` answers 401 (new build live, auth enforced); login page 200; FC page redirects to login (307). **Not verified from the logged-in dashboard**: sign-in is the owner's. After signing in, expect: FC Forecast → Unmapped SKUs section above the table (16 pending), table loads from the bulk read in a few seconds, Seller Flex warning, Download xlsx = 20 sheets.

## Rollback
1. Site (instant, no rebuild): Vercel → Deployments → the 7bd7666 production deployment → Promote to Production; or CLI `vercel promote https://amazon-ppc-analytics-dashboard-2elxgiqzu-dhanushgs1s-projects.vercel.app --scope dhanushgs1s-projects`.
2. Git: `git revert c8b8ff6^..c8b8ff6`-style revert of the FC commits on the production branch (no force push), or leave the branch and use step 1.
3. Database (only if the FC page itself must go): the new objects are additive. `drop function public.fc_sales_lines_json(date,date); drop function public.fc_sku_product_map_json(); drop table public.fc_forecast_snapshots;` (the page falls back to the old two-day reads). Meesho/Flipkart source corrections have their own rollbacks in `supabase/proposed/`. `public.fc_sku_product_map_backup_20261208` holds the map as of today (1,515 rows).
