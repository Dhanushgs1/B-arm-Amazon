# B-ARM: GST-inclusive ad spend (Spend with Tax) — audit report, 10 Dec 2026

Branch: `feature/spend-with-tax-20261210` (worktree `ppc-dashboard-spend-tax`, from 49c8f1f). Not deployed. LKN not touched.

## Rule applied (B-ARM only)

- Raw ad spend stays ex-GST in the database and in every stored row. Nothing in the DB was written.
- Spend with Tax = raw ex-GST spend × 1.18 (GST_MULTIPLIER, applied once).
- ACOS = Spend with Tax ÷ Ad Sales × 100
- TACOS = Spend with Tax ÷ Total Sales × 100
- CPC = Spend with Tax ÷ Ad Orders
- ROAS = Ad Sales ÷ Spend with Tax
- Labelled "Spend with Tax" / GST-inclusive throughout Excel, dashboards and emails.

Single implementation: `src/lib/acosTacosRules.ts` (`GST_MULTIPLIER`, `spendWithTax`, `acos`, `tacos`, `overallAcos`, `overallTacos`, `roas`, `cpc`). Edge copies: `supabase/functions/_shared/adSpendReportExport.ts` (rebuilt by `scripts/build-edge-ad-spend-report.mjs`) and `supabase/functions/_shared/deps/acosTacosRules.ts` (identical to src).

## Caller audit (double-GST check)

Every caller that computes ACOS, TACOS, ROAS or CPC was checked. Each one either uses the shared functions or takes spend-with-tax from a caller that already applied it once.

| Area | File | Change |
|---|---|---|
| Shared rules | src/lib/acosTacosRules.ts | GST applied inside acos/tacos/overall*; new roas(); audit column "Spend with Tax" |
| Historical totals / SKU | src/lib/historicalTotalsRules.ts | per-SKU ACOS/TACOS and totals use spendWithTax |
| Historical highlights | src/lib/highAcosTrend.ts, src/pages/api/high-acos-report.ts | spendWithTax in ACOS and trend |
| Google Ads ratios | src/lib/googleWebsiteOrders.ts (+ Edge deps copy) | spendTax ÷ ad sales, ROAS on spendTax |
| Dashboard | src/app/dashboard/page.tsx | overall and upload-path TACOS |
| Dashboard AI | src/app/dashboard/ai/page.tsx | ROAS, TACOS fallback |
| Placements / campaigns | src/app/dashboard/placements/page.tsx, src/components/marketplace/MarketplacePlacements.tsx, MarketplaceCampaigns.tsx | ROAS, ACOS |
| Flipkart | src/lib/flipkartData.ts | overall ROAS, aggregate ROAS/ACOS, TACOS |
| Weekly KPIs | src/lib/weeklyEmailKpis.ts | acosPctOf / roasOf now GST-inclusive; weekly KPIs already were |
| Email | supabase/functions/send-ad-spend-email/index.ts, src/pages/api/send-email.ts | labels/descriptions; values come from shared functions |
| Excel labels | adSpendReportExport.ts, weeklySalesExport.ts, historicalAnalysisReportExport.ts, historicalAcosTacosSheet.ts, channelHistoricalReportExport.ts, flipkartWeeklySalesExport.ts | header/description text only |

Double-GST check: no file multiplies an amount that already came from `spendWithTax`. Tests cover the single ×1.18 path (`GST_MULTIPLIER` test, spec example).

## Tax treatment per platform (before applying GST)

Codebase facts (verified in code, not against invoices):

- Amazon SP/SB/SD spend: raw spend from Ads API, treated as ex-GST; ×1.18 applied once. **Not verified against an Amazon invoice.**
- Flipkart ad spend: stored as ex-GST; "Ad Spent with Tax" = ×1.18 in code. **Not verified against a Flipkart invoice.**
- Meesho ad spend: ex-GST in code comments; same ×1.18. **Not verified.**
- Google Ads and Meta spend: ex-GST in code comments; ×1.18. **Not verified against raw files or invoices.**
- Shopify rows are sales, not ad spend; no GST applied to them.
- SellerMate summaries (`s.overallRoas`, `s.overallAcos`, `s.totalSpend` on dashboard page lines ~498/530/585/870): computed upstream by an external service, still ex-GST. **Not changed here (external dependency). Open decision.**

No amount was found that is already tax-inclusive in the B-ARM ad-spend tables, so no GST was removed.

## Fallbacks

Price fallbacks (ad orders × price, PriceFallback basis) and derived Total Sales keep their attribution and revenue sources. Only the spend side is GST-inclusive. Fallback ad sales never enter Ad Sales.

## Before / after: 9 Dec 2026, Insemination Kit – Catheter type 15cm (Pack of 5)

Source: stored `daily_ad_spend_reports` id 486, `result_json` (read-only SELECT).

| Field | Before | After |
|---|---|---|
| Spend (ex-GST) | 232.04 | 232.04 (unchanged, stored) |
| Spend with Tax | 273.81 (already in the stored row as spendTax) | 273.81 |
| Ad Sales | 237.14 | 237.14 |
| Total Sales | 1,098 | 1,098 |
| Ad Orders | 1 | 1 |
| ACOS | 97.85% | **115.46%** |
| TACOS | 21.13% | **24.94%** |
| CPC | 273.81 | 273.81 |

Note: the stored row already held spendTax = ×1.18 for CPC, but ACOS and TACOS were computed on ex-GST spend. The after values match the user's spec example exactly.

Other stored rows: not re-run. The before/after comparison covers this one product-day, not the full report.

## Tests

- `src/lib/acosTacosRules.test.ts`, `highAcosTrend.test.ts`, and all historical/weekly/Google/Flipkart/Meesho/channel tests updated to ×1.18 expectations.
- Full unit suite (node --test, 887 tests): **875 pass, 11 fail**. All 11 failures already exist on the baseline 49c8f1f (pre-existing: batchedUpload, securityRoutes, and others). No new failures.
- Typecheck (`tsc --noEmit`): 0 errors.
- ESLint on changed src files: 142 errors, all on lines that predate this change; **0 errors on lines added in this change**.
- Edge bundle rebuilt locally (not deployed): `supabase/functions/_shared/adSpendReportExport.ts`, banner `49c8f1f-plus-spend-with-tax-wip`.
- `next build`: see result below.

## Unresolved items (need a decision)

1. SellerMate ROAS/ACOS summaries on the dashboard are still ex-GST (external service).
2. Flipkart click-CPC (`spendTax ÷ clicks`) is tax-inclusive by decision; flagged as a cost metric.
3. Historical Analysis CPC uses Advertised SKU Units (`advUnits`) instead of ad orders. Spec says ad orders; not changed (out of scope of the tax change).
4. Labelling bug: derived qty × price totals are labelled "Actual" in the Daily audit. Not changed.
5. 9 Dec Insemination 15cm Pack of 5: the 232.04 spend and 237.14 ad sales include mapped SB/SD shares not yet traced; 2 orders on 9 Dec not found in `barm_daily_am_orders`; the Pack-of-2 row's ad revenue equals the Pack-of-5 SKU's SP sales on 7 Dec (probable cross-product attribution, unverified).
6. No Supabase staging project exists. Edge functions were rebuilt and tested locally, not deployed. Production is unchanged.

## Confirmations

- Production: no deploy, no `vercel promote`, no Edge deploy. Requires your approval.
- LKN: not touched (no file, query or config changed).
- Email recipients and schedules: unchanged (only text labels in the email functions changed).
- Unrelated automations: unchanged.
- Historical raw data: unchanged. Verified by reading only; no DB writes were made in this session.

## Update: weekly SKU Ad Sales, denominators, Edge regression fix

- **Weekly SKU Ad Sales (Amazon):** new sheet "SKU Ad Sales" in the Weekly Sales workbook, per SKU and period: Price, Gross Sales, Net Sales, Ad Spend (without and with GST), Ad Orders, Ad Sales, CPC, ACOS, TACOS. Ad Sales = Sponsored Products 7-day sales + Brands sales + Display 14-day sales. Brand/Display sales are split to SKUs with the same campaign-to-SKU weights as their spend (the Historical 9 Dec rule). Campaign-days already split in the SP rows are skipped, so no sale is counted twice. Unmapped campaigns reach no SKU. No price estimate is used for ad sales. Derived revenue: Gross Sales includes Pending lines valued at quantity × price, which is not separated per SKU.
- **SKU Wise sheet:** four new columns per block: ACOS denominator (Ad Sales used), ACOS basis, TACOS denominator (Total Sales used), TACOS basis. They come from the same windowAcos / windowTacos call that produces the ratio, so the shown denominator is the one divided by.
- **Edge regression tests:** five Deno tests that encode ACOS values (ex-GST) were failing on this branch because of the GST change. Updated to the ×1.18 rule. Deno Edge tests: 69/69 pass on both the baseline 49c8f1f and this branch.
- **Not done:** the main Summary and Ad spend report grids do not yet show denominator and basis columns. They use a fixed column map with merged headers, so adding columns needs a layout change to be verified visually first.
- **Node "10 baseline failures":** these are Deno-style Edge test files (imports from https://deno.land) that Node cannot load. They pass under Deno.
