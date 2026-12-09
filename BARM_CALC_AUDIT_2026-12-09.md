# B-ARM reporting: end-to-end calculation audit and fix (9 Dec 2026, round 3)

**Branch:** `test/barm-reports-acos-tacos-20261209`, commits `c071306`, `0acbb5a`, `73e2d27`, `d9bdd7a` on top of round 2 `6ba08e6`. Not pushed, not deployed, no database writes, no email sent (every test mail was intercepted).
**Baseline:** the three 8 Dec 2026 files you attached. Re-running the pre-change code (`6ba08e6`) on the same Supabase snapshot reproduces them exactly (Amazon 7-day spend ₹1,17,269.14, ad sales ₹7,58,157.53, Historical gross sales ₹19,01,504.02), so every before/after figure below compares like with like.

## 1. Your decisions applied (9 Dec)

| Topic | Rule now in every report, mail and download |
|---|---|
| ACOS | Spend (without GST) ÷ Ad Sales. Ad Sales = actual ad revenue; else ad orders × selling price; ad orders 0 with spend → spend ÷ selling price; no spend → 0.00% |
| TACOS | Spend (without GST) ÷ Total Sales. Total Sales = actual revenue; else order qty × selling price; qty 0 with spend → spend ÷ selling price (never added to sales totals); no spend → 0.00% |
| Platform totals | Σ spend ÷ Σ ad sales and Σ spend ÷ Σ total sales. Never an average of SKU percentages; price fallbacks never included |
| Missing price | Blank cell, listed on the internal "Calculation audit" sheet and in Notes as a data issue. No price is invented |
| Labels | No "Est.", "Estimated" or "N/A" in any user-facing cell, header, Notes or mail. Ratios are numbers, 0.00% |
| CPC | Spend with GST ÷ ad orders; spend with GST when ad orders = 0 (Daily used ÷ total units; Historical TACOS sheet used ÷ Final orders) |
| Returns | AM + FBA + SellerFlex, de-duplicated, capped at the ordered quantity (replaces the Historical "Seller Returns Rule") |
| Weekly + Historical sources | ERP order and return tables only, never mixed with daily uploads, strictly the selected range, warning when the range runs past the ERP data |
| Daily Ad Spend + Daily Digest | Keep their own daily-upload sources and workflows |

One shared module (`src/lib/acosTacosRules.ts`) implements these. Every report, the Edge bundle and the mail renderers import it.

## 2. The reported mismatches: root causes (verified against the files and Supabase)

| # | Reported difference | Root cause | Type | Fix |
|---|---|---|---|---|
| 1 | Amazon daily ad spend ₹2,038.94 | The raw "Amazon Spend" sheet sums to ₹16,243.44 for 8 Dec; the report total is ₹18,282.38. The gap is exactly the 3 Sponsored Brands rows with no Advertised SKU in `barm_daily_am_ads` for 8 Dec (₹2,038.94). The report counts them; the raw sheet left them out. | Raw sheet incomplete (report total was right) | Raw sheet now lists every row the totals use, with a Source column |
| 2 | Amazon 7-day ad spend ₹12,442.91 | Same SKU-less SB rows for 2–8 Dec: ₹12,498.31 from the daily upload, minus ₹55.40 because for 2 Dec the report used the SB card's older copy of "Chewy Tube - Brand ad" (₹127.04, loaded 4 Dec) instead of the daily upload's restated copy (₹182.44, loaded 9 Dec). | Raw sheet incomplete + stale copy chosen | Raw sheet fix; newest upload now wins for an SB/SD campaign-day present in both |
| 3 | Amazon 7-day ad sales ₹47,414.44 | SB sales on the same SKU-less rows: ₹47,186.82, plus ₹227.62 from the stale 2 Dec card copy (₹682.86 vs restated ₹455.24). | Same as #2 | Same as #2 |
| 4 | Weekly vs Historical sales ₹36,212.62 | Different definitions: Weekly "Total Sales" = price × (orders − returns) = NET ₹18,65,291.40; Historical = actual item-price, returns not deducted = GROSS ₹19,01,504.02. Of the gap, ₹37,282.62 is returned units at price, offset by −₹1,070 from Weekly using one price per SKU instead of each order's actual price. | Gross vs net definition | Both reports now show Gross Sales and Net Sales with the same definitions |
| 5 | Weekly returns 43 vs Historical 41 | Historical's "Seller Returns Rule" ignored FBA/SellerFlex returns for any SKU that had an AM return. B-IR-LP-200-1 had 1 AM return (order 408-2288017-0418725) and 2 FBA returns on different orders (405-9637389-2371513, 407-4137656-0857958), so 2 genuine returns were dropped. Not duplicates. | Allocation rule | All-channel, de-duplicated rule in both |
| 6 | Missing Meesho raw order data | The Ad Spend report's "Meesho (B Arm) orders" sheet printed "(no data in range)" while its leaderboard listed 140 units: round 2's loader stripped each row's `raw` field, and the raw-sheet writer reads only `raw`. | Code bug | Fixed |
| 7 | Missing Amazon return data | `amazon_returns`, `amazon_fba_returns` and `amazon_seller_flex_return` were last loaded 4 Dec and stop at 3 Dec. There is no daily returns upload, so 4–8 Dec returns are genuinely missing. | Data gap | Warning stays; needs the next ERP returns load |
| 8 | Pending orders / missing prices | 688 order lines (738 units) placed on or before 1 Dec are still "Pending" in the newest Amazon data; 56 counted 30-day lines (53 units) had no item-price, so they added ₹0 to Total Sales. | Data gap (stale statuses) + missing revenue | Lines with no revenue now use qty × selling price (logged on the audit sheet); the stale statuses need a newer All Orders export |
| 9 | Unmapped SP/SB/SD revenue | 11 SB/SD campaigns have no row in `barm_amazon_campaign_sku_map`. Their spend is in platform totals, but ₹1,140.96 of 30-day sales can't be given to a SKU without inventing an allocation. 0 in the 7-day window. | Mapping gap | Listed in Notes; map them on the Upload page |
| 10 | SKU spend vs marketplace grand total | Inside the 8 Dec Ad Spend file the SKU rows already add up (Amazon ₹18,282.40 / ₹1,17,269.14; Flipkart ₹3,958.62 / ₹29,083.58; Meesho ₹279.04 / ₹1,311.70). The visible "difference" was the raw sheet (#1–3). | Raw sheet only | Covered by #1 |

## 3. Extra issues found while testing (fixed)

| # | Issue | Fix |
|---|---|---|
| 11 | Historical valued **Shipped** lines with item-price ₹0 (free replacements) at qty × price, which put Amazon 7-day gross ₹8,215 above Weekly. Orders: B-JAW-TRAINER-CLIP-1 404-0245019-0805946 and 171-7643186-0322746, B-NCD-L2202-A-3 408-5265270-8007565, NASCOOL-SUCSYS-7 407-2701333-2675557. | Both reports now use the one rule (`orderLineGross`): only a **Pending** line with no price gets qty × price; a Shipped ₹0 line stays ₹0 |
| 12 | Net Sales priced returns differently: Weekly used Gross ÷ Orders, Historical used the median selling price (₹4,404 apart on Amazon 7 days) | Historical now uses Weekly's rule: Gross ÷ Orders, else the selling price |
| 13 | The new Flipkart/Meesho "ACOS & TACOS" sheet dropped the seller's floor rule (Final = max(0, Orders − Returns), 29 Sep 2026), which the Weekly reports and the old Historical TACOS sheet use. Flipkart 7-day Net Sales were ₹10,740 below Weekly (5 SKUs with returns but no orders) | Floor restored for Flipkart/Meesho; Amazon stays unclamped, matching the seller's Amazon workbook |
| 14 | Two copies of the ACOS & TACOS sheet builder (Amazon vs Flipkart/Meesho/Shopify) | One builder (`historicalTotalsRules.buildAcosTacosSheet`). `historicalAcosTacosSheet.ts` now only maps inputs and styles the sheet |

## 4. Test results (end date 8 Dec 2026, live Supabase data, read-only)

### 4.1 Marketplace PASS/FAIL

| Check | Amazon | Flipkart | Meesho | Shopify |
|---|---|---|---|---|
| Report builds, mail renders (HTTP 200) | PASS | PASS | PASS | PASS |
| Excel download = email attachment (cell by cell) | PASS ¹ | PASS | PASS | PASS |
| Mail body ₹ and ratios = attachment totals | PASS ² | PASS | PASS | PASS |
| Weekly "this week" = Historical 7 days: gross, units, returns, spend (± GST), ad sales, ad orders, CPC, ACOS, TACOS | PASS | PASS | PASS | PASS |
| Weekly Net Sales = Historical 7-day Net Sales | ₹251.23 apart ³ | PASS | PASS | PASS |
| Daily Ad Spend 7-day spend with GST = Weekly = Historical | PASS ₹1,38,442.96 | PASS ₹34,318.62 | PASS ₹1,547.81 | n/a (no per-product spend) |
| SKU rows add up to the platform total (Σ ÷ Σ ratios) | PASS | PASS | PASS | PASS |
| No "Est.", "Estimated" or "N/A"; no Excel errors | PASS ⁴ | PASS | PASS | PASS |
| Missing price → blank cell + listed, nothing invented | PASS | PASS (B-VD-TPE-PK5-2, B-SITZ-SALT-400G) | PASS | PASS |
| Recipients and schedules unchanged | PASS | PASS | PASS | PASS |

¹ The email copy leaves out the large raw-data sheets on purpose (it adds an "About this copy" sheet). Every sheet in both files is identical.
² Amazon Weekly for 2–8 Dec is HELD (ERP orders and returns end 3 Dec), so it went only to Dhanush as a "HELD" notice, as designed. The body vs attachment check was run on the week ending 3 Dec: every figure matched (₹1,50,147 is the same value rounded).
³ One SKU, B-IR-THERMO-WT: 4 returns and no orders this week. Weekly prices those returns at last week's average price (₹586.19), Historical at the selling price (₹649). Each report uses its own price for a returns-only window, so this difference is by design.
⁴ The download's raw "FBA returns" dump has 5 cells with Amazon's own return-reason code `MISSED_ESTIMATED_DELIVERY`. That is source data, not a label, and it is left as is.

### 4.2 Formula checks (unit tests)

870 node tests (869 pass, 1 skipped) and 69 Deno tests pass, and `tsc` reports 0 errors. The Edge bundle is up to date with its source. The tests cover:
- ACOS and TACOS for every basis: actual, ad orders × price, qty × price, spend ÷ price, no spend → 0%, missing price → blank.
- Σ ÷ Σ platform totals.
- CPC ÷ ad orders, or spend with GST when ad orders are 0.
- Returns: all channels, de-duplicated, capped (B-IR-LP-200-1 case).
- Pending vs Shipped ₹0 lines.
- Net Sales price rule.
- Flipkart/Meesho floor vs Amazon unclamped.
- No banned words.

### 4.2b Project audit script (`amazon-ad-report-audit`) on the new Amazon Historical file

**Passes:**
- Final = Orders − Returns and CPC (894 rows, both windows).
- The 7-day window is really re-scoped.
- GRAND TOTAL plain sums and distinct-SKU sums.
- FBA status computed columns.
- Key Insights state bucketing.
- Per-SKU TACOS grain on both sheets.

**Fails (5), all because the script still checks the definitions your 9 Dec spec replaced:**
- A sheet named "TACOS" (now "ACOS & TACOS").
- ACOS = CPC ÷ Price.
- TACOS = Spend+Tax ÷ (Price × Final).

Re-checked against the new definitions, every row matches: ACOS = spend without GST ÷ ad sales (30d 304/304, 7d 179/179) and TACOS = SKU spend without GST ÷ gross sales (30d 806/806, 7d 468/468). The script needs updating to the 9 Dec rules; I have not changed it.

**Warnings:**
- Three SKUs with returns and no orders show TACOS 0.00%. They have ₹0 spend, so this is correct.
- ₹639.61 (with GST) of unmapped SB/SD spend (#9).
- FC `SBLL` (1 unit) is not in the FC → state map.
- One "ANDHRAPRADESH" spelling variant (2 units).

The last two are existing Key Insights items, not touched in this round.

### 4.3 Before → after (8 Dec run; before = pre-change code `6ba08e6`, same data)

| Platform / window | Spend (no GST) | Ad Sales | Gross Sales | Net Sales | ACOS | TACOS |
|---|---|---|---|---|---|---|
| Amazon 30d | ₹5,62,521.48 → ₹5,62,656.29 | ₹31,92,520.91 → ₹31,86,425.68 | ₹77,73,435.62 → ₹64,56,183.98 | – → ₹59,56,778.86 | 17.62% → 17.66% | 7.24% → 8.71% |
| Amazon 7d | ₹1,17,269.14 → ₹1,17,324.54 | ₹7,58,157.53 → ₹7,57,929.91 | ₹19,01,504.02 → ₹5,77,637.38 | – → ₹5,41,503.71 | 15.47% → 15.48% | 6.17% → 20.31% |
| Flipkart 30d | ₹1,54,641.17 (same) | ₹6,75,077 (same) | ₹15,40,797 (net) → ₹19,44,091 (gross) | – → ₹15,40,797 | 22.91% | 10.04% → 7.95% |
| Flipkart 7d | ₹29,083.58 (same) | ₹1,73,524 (same) | ₹1,39,268 (net) → ₹1,57,465 (gross) | – → ₹1,39,268 | 16.76% | 20.88% → 18.47% |
| Meesho 30d | ₹10,407.75 (same) | ₹0 → ₹1,02,483.05 | ₹1,92,049 → ₹1,64,363 | – → ₹1,35,495.46 | 10.13% → 10.16% | 5.42% → 6.33% |
| Meesho 7d | ₹1,311.70 (same) | ₹0 → ₹18,675 | ₹37,748 → ₹8,799 | – → ₹7,433 | 7.02% | 3.47% → 14.91% |
| Shopify 30d / 7d | ₹0 | ₹0 | ₹2,06,810 / ₹65,375 (same) | ₹2,06,810 / ₹65,375 | blank → 0.00% | blank → 0.00% |

Why the figures moved:
- **Amazon and Meesho gross down:** Weekly and Historical are ERP-only now, as you decided. The ERP tables end 3 Dec, so 4–8 Dec read 0 and every report shows a data-availability warning. Before, days past the ERP data were filled from daily uploads.
- **Amazon 7-day TACOS 20.31%:** spend covers all 7 days while ERP sales cover only 2–3 Dec. It is expected and flagged.
- **Flipkart:** Total Sales was net before and is gross now; Net Sales is shown next to it.
- **Meesho Ad Sales:** now ad orders × price (before, they were not shown).
- **Amazon spend +₹55.40 and ad sales −₹227.62:** the stale 2 Dec SB card copy (#2, #3).

## 5. Remaining data gaps (cannot be fixed in code)

1. **ERP feeds stop at 3 Dec.** That covers `amazon_orders`, `amazon_returns`, `amazon_fba_returns`, `amazon_seller_flex_return`, `fk_orders`, `fk_returns`, `meesho_barm_ord` and the Meesho returns tables. Weekly and Historical read 0 for 4–8 Dec until the next ERP load. The Amazon Weekly mail stays HELD until then.
2. **688 Amazon order lines (738 units) are still Pending** from on or before 1 Dec. Their status needs a newer All Orders export.
3. **11 SB/SD campaigns have no Campaign → SKU mapping:** ₹542.04 of spend and ₹1,140.96 of sales in 30 days. Their spend shows on the "⚠ Unmapped SB/SD campaigns" row. Map them on the Upload page.
4. **Flipkart SKUs with no selling price:** B-VD-TPE-PK5-2 and B-SITZ-SALT-400G. Their ratios stay blank.
5. **Google Ads conversions are not attributed to Shopify orders,** so Google ad sales are 0 and ACOS is blank. Meta uses Meta's own reported purchases. No order is counted by both.

## 6. Open points for you

1. **SB/SD ad orders:** campaign-level only, so they are not added to SKU ad orders and CPC uses SP ad orders. Spreading them by the spend mapping is possible.
2. **CPC history:** `barm_ad_spend_history` rows written from the next Daily Ad Spend run use CPC ÷ ad orders. Older rows used ÷ units.
3. **Returns cap:** the all-channel, capped returns rule also changes the dashboard's Overall view, which uses the same helper.
4. **Meta product ACOS:** when Meta reports no purchases for a product, ACOS = spend ÷ selling price (your fallback rule).
5. **Flipkart GST:** spend with GST is a flat × 1.18. No per-SKU GST rate is stored.
6. **Flipkart Historical Analysis sheet layout:** "real time CPC" was removed and "Net Sales" was added, so later columns moved one place.

## 7. Deploy plan (needs your approval; nothing done yet)

1. Back up first. Tag the current production commit and export the current Edge function sources (generate-ad-spend-report, send-ad-spend-email).
2. **Vercel:** merge this branch into `feature/weekly-4-platforms-20261201`. Pushing that branch deploys production. Rollback: revert the merge commit and push.
3. **Edge Functions:** deploy generate-ad-spend-report and send-ad-spend-email from `supabase/functions` (bundle already rebuilt). Rollback: redeploy the backed-up sources.
4. **No database migration** in this round. Cron jobs, recipients and LKN are untouched.
5. Afterwards, generate one Daily Ad Spend report with a preview send to Dhanush only. Check it against this report, then let the normal schedule run.
