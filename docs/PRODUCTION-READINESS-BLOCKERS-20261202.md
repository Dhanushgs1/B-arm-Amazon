# Weekly / Historical reports — production-readiness blockers (2 Dec 2026, B-ARM only)

Branch: `barm-weekly-report-fixes` (Vercel auto-deploy disabled for it in `vercel.json` → `git.deploymentEnabled`).
Nothing here is merged, deployed, or applied to any database. LKN untouched.
Production (Vercel) serves **fc93976** (feature/weekly-4-platforms-20261201, auto-deployed 2 Dec 10:51 IST, includes the
4 Consolidated Stock commits). This branch is based on 97f15b2 and does NOT contain those 4 commits — merge it on top of
fc93976 (no file overlap: the Consolidated Stock commits touch only consolidatedStock*.ts, the consolidated page and
scripts/import_godown_history.ts).

## Hard blockers (production would break or be wrong)
1. **End-date view missing.** Every Weekly / Historical Download and Send calls `resolveHistoricalEndDate`, which reads
   `barm_weekly_reporting_date_v`. That view does not exist in production → every report fails with a named error.
   Needs, with approval: apply `supabase/proposed/weekly_upload_completion_marker_20261202.sql`, create Vault secret
   `weekly_upload_bot_secret`, seed the first completed week, test the rollback. Untested on a Supabase branch
   (QA S1 blocked), local PGlite run 31 pass / 5 fail.
   The interim `NEXT_PUBLIC_WEEKLY_END_DATE_PROXY=1` (newest weekly order day) must NOT be enabled in production
   without separate approval. `QA_FIXED_END_DATE` is refused in production by code.
2. **Statement timeouts.** The proxy's fk_orders newest-date lookup and the heavy report loads hit the 10 s anon
   statement timeout / multi-minute runtimes while the shared DB is busy (2 Dec: Amazon Historical/Weekly previews > 300 s,
   Meesho Historical > 240 s once). Real cause noted earlier: Micro compute + frequent pg_cron jobs.
3. **QA sign-off missing.** Browser run of all four platforms, Send dry run in a signed-in browser, Overall /
   Forecasting / Stock Purchase regression and a simulated next-Friday upload are NOT TESTED (needs the user's sign-in).

## Changes in this push (local verification done)
- 8 manual Send buttons (Weekly + Historical × Amazon, Flipkart, Meesho, Shopify) → akshaya.v@b-arm.com,
  kaviyapriyabarm@gmail.com (`PLATFORM_REPORT_SEND_RECIPIENTS`). Scheduled weekly/monthly mails, the Settings button
  and hold notices stay with Dhanush (`WEEKLY_MONTHLY_RECIPIENTS`). Recipients are never taken from the browser.
- Meesho / Shopify Historical 7/30 workbooks now have the Amazon / Flipkart layout: Analysis Report, TACOS (Meesho),
  Non-advertised sales (Meesho), Orders/returns/adspend, raw source rows (Orders, Returns, Adspend / Shopify Orders),
  Key Insights, Notes. Figures come from the same per-SKU windows; nothing estimated.
- Flipkart: Final = Orders − Returns now shown unclamped on TACOS and Non-advertised sheets (was 0 there, negative on
  Analysis — 7 SKUs). CPC/TACOS unchanged (approved rule: Final ≤ 0 → untouched Spend+Tax).
- Flipkart: a SKU that appears only in returns keeps its listing price (SCGS25SL).
- Shopify/Meesho Notes: "Latest order on file" wording explains orders after the end date are excluded.
- Local-only dry-run preview on the two Amazon mail routes (`dryRun`, refused when NODE_ENV=production).

## Data limitations (flagged in the reports, not invented)
- Flipkart SKUs without any price source: B-IQ-PZ, B-IQ-PZ-A, B-VD-TPE-PK5-2, B-SITZ-SALT-400G,
  B-B-NASAL-ASPIRATOR-(M&L) — show "Price missing" / sales ₹0, units counted. Listings snapshot is from 23 Sep.
- Amazon SB/SD campaigns with no SKU mapping (12 SD campaigns, ₹5,149.21 spend = ₹6,076.07 incl. GST, 28 Oct–26 Nov):
  kept in the "⚠ Unmapped SB/SD campaigns" rows and Key Insights Priority 1 — assign SKUs on the Upload page.
  Per-pair allocation of mapped campaigns verified against barm_amazon_campaign_sku_map weights.
- Amazon: 787 lines / 853 units placed ≤ 19 Nov still Pending (stale status; counted as orders, listed on
  "Order status checks").
- Meesho / Flipkart ad spend exists only in daily ad uploads (approved exception, read up to the end date only).
  Meesho returns stop 26 Nov. Shopify feed has no returns.

## Not done / needs approval
Apply migration; enable proxy in production; merge into production; deploy; Vercel vs mna.b-arm.org target.
