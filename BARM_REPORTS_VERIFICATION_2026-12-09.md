# B-ARM reports: verification report (9 Dec 2026, round 2)

**Branch:** `test/barm-reports-acos-tacos-20261209`, based on prod `2be4964`.
- Round 1 is commit `b272209`: shared ACOS/TACOS rules and recipients.
- Round 2 is the commit that adds this file: one ad source, one Meesho price, the freshness rule, and the prepared scheduled-job fixes.

**Status:** pushed to the test branch only. Not merged, not deployed. No production change, no database write, no email sent.

**Test data:** live Supabase data, read only, in one snapshot taken on 9 Dec around 15:40 IST.
- Daily Ad Spend: end dates 3 Dec and 7 Dec.
- Historical 7/30: end dates 7 Dec and 3 Dec (Amazon).
- Weeklies: 1–7 Dec. Amazon Weekly also 27 Nov–3 Dec.

**Nothing was sent.** The real routes ran with mail intercepted. send-email ran in `preview` mode, which renders the mail but does not send or log it, and nodemailer was blocked.

## 1. Result per report

| # | Report | Download | Email | Recipients | Download = email Excel |
|---|---|---|---|---|---|
| 1 | Daily Ad Spend | PASS | PASS (98.6 KB, under Gmail's clip limit) | unchanged To/CC | PASS: Node vs Edge 225,819 and 220,359 cells, 0 differences |
| 2 | Amazon Weekly | PASS | PASS | Dhanush, Kavya, Akshaya (also when the cron passes Settings) | PASS (timestamp only) |
| 3 | Flipkart Weekly | PASS | PASS | same 3 | PASS (identical) |
| 4 | Meesho Weekly | PASS | PASS | same 3 | PASS (timestamp only) |
| 5 | Shopify Weekly | PASS | PASS | same 3 | PASS (timestamp only) |
| 6 | Amazon Historical 7/30 | PASS | PASS | same 3 | PASS on every shared sheet; the email copy drops 7 raw sheets (section 6) |
| 7 | Flipkart Historical 7/30 | PASS | PASS | same 3 | PASS (identical) |
| 8 | Meesho Historical 7/30 | PASS | PASS | same 3 | PASS (timestamp only) |
| 9 | Shopify Historical 7/30 | PASS | PASS | same 3 | PASS (timestamp only) |

Amazon Weekly for 1–7 Dec is **held, as designed**. Amazon returns only reach 3 Dec, so the guard sends Dhanush a hold notice instead of the report.

## 2. Cross-report consistency (same scope, same snapshot)

### Amazon, 1–7 Dec

| Figure | Daily Ad Spend | Historical 7d | Raw check |
|---|---|---|---|
| Spend ex-GST | ₹1,16,315.62 | ₹1,16,315.62 | was ₹50,986 in Historical: the ₹65,330 gap is closed |
| Ad revenue | ₹7,71,199.63 | ₹7,71,199.63 | |
| ACOS | 15.08% | 15.08% | |
| Total sales | ₹18,60,876.30 | ₹18,61,239.30 | −₹363 (see below) |
| TACOS | 6.25% | 6.25% | |

### Amazon, 27 Nov–3 Dec

| Figure | Daily Ad Spend | Historical 7d | Amazon Weekly |
|---|---|---|---|
| Spend ex-GST | ₹1,27,618.87 | ₹1,27,618.87 | ₹1,27,619 |
| Ad revenue | ₹8,06,655.92 | ₹8,06,655.92 | ₹8,07,226 (+₹570.48, see below) |
| ACOS | 15.82% | 15.82% | 15.8% |
| Total sales (gross) | ₹19,15,510.77 | ₹19,15,873.77 | (mail shows net ₹17,57,871; TACOS uses gross) |
| TACOS | 6.66% | 6.66% | 6.6% |
| Orders | | 2,709 | 2,709 units |

### Meesho, 1–7 Dec

| Figure | Daily Ad Spend | Historical 7d | Meesho Weekly |
|---|---|---|---|
| Spend ex-GST | ₹1,258.70 | ₹1,258.70 | ₹1,259 |
| Ad sales (Est.) | ₹14,413 | ₹14,413 | |
| Total sales (gross) | ₹35,200 | ₹35,200 | |
| ACOS | 8.73% (Est.) | 8.73% (Est.) | 8.7% (Est.) |
| TACOS | 3.58% | 3.58% | 3.6% |

### Flipkart, 1–7 Dec

| Figure | Daily Ad Spend | Historical 7d | Flipkart Weekly |
|---|---|---|---|
| Spend ex-GST | ₹28,642.82 | ₹28,642.82 | ₹28,639 |
| Ad revenue | ₹1,65,357 | ₹1,65,357 | |
| ACOS | 17.32% | 17.32% | 17.3% |
| TACOS | 4.89% (Est.) | **N/A** | **N/A** |

Why Flipkart TACOS is N/A: the ERP order table `fk_orders` stops at 3 Dec 23:55. Historical and Weekly count orders from that table, so they now show N/A instead of a TACOS of 7 days' spend over 3 days' sales (previously 12–16%). Daily Ad Spend reads the daily upload, which runs to 7 Dec, so its figure stands.

### Differences that remain, all explained

1. **Amazon −₹363 total sales.** Order 402-4326808-6937165 (B-INS-KIT-17CM-SUP2-PK2-1) is in the ERP order feed but not in any daily "AM ord" upload. Historical counts it; Daily Ad Spend can't, because it only reads the daily upload's order lines. TACOS is unaffected at two decimals.
2. **Amazon Weekly +₹570.48 ad revenue.** "B-arm-B0FLDV74P3-Self Insemination Kit-SD" had 28 Nov sales on a campaign with no SKU mapping. Weekly works per campaign, so it counts the sales. Historical and Daily Ad Spend count that campaign's spend but leave its sales unattributed until it is mapped on the Upload page.
3. **Flipkart Weekly −₹3.82 spend.** One FSN row has no matching product row in the weekly product list. This is below display rounding.
4. **Data-quality flags** that are not bugs:
   - Meesho returns reach only 3 Dec, so net sales are overstated; TACOS uses gross sales.
   - The Flipkart order report reaches only 3 Dec.
   - Both are stated in the reports' Notes and in the mails.

## 3. What changed in round 2

### Amazon ad source (`src/lib/amazonAdSourceRules.ts`)
One rule for all three Amazon reports, `amazonAdRowsForReports`:
- For each day, use the daily combined upload (`barm_daily_am_ads`) together with the SB/SD campaign cards.
- Use the SP/SB/SD Upload-page cards only for a day the daily upload lacks.
- Exact re-uploaded lines are counted once: 100 duplicate lines on 7 Nov, ₹157.53. A duplicate means every key and every figure is identical.

Historical's Notes sheet now carries an "AD DATA SOURCE" line, and a "⚠ AD DATA INCOMPLETE" line (also on the GRAND TOTAL label) when any day in the window has no ad data.

Amazon Weekly also moved to this source. It previously read the cards only and kept SB/SD sales on split days, which double-counted ₹570.48 on 2 Dec.

### Unmapped SB/SD spend
Daily Ad Spend's platform totals (Summary, ACOS & TACOS totals, mail) now include it, as Historical's GRAND TOTAL does. Product rows still exclude it, and the ⚠ warning stays.

### Amazon order status
Daily Ad Spend now refreshes each order line's status with the newest last-updated status from the Orders card, the status history and the ERP feed (`refreshOrderStatuses`, the same rule as Historical). 11 lines (₹6,108) that were later cancelled no longer count.

### Meesho price (`src/lib/meeshoPriceRules.ts`)

| Source | Finding |
|---|---|
| `meesho_price_marketing` (scraped listing price, used by Daily Ad Spend) | Last updated 3 Sep 2026; 10–36% above December's actual prices (B-CH-PS-B ₹243 vs ₹191, B-CT-R ₹183 vs ₹134, B-SENBR ₹499 vs ₹437, B-TB-G ₹397 vs ₹344). Not used any more. |
| Order lines' Supplier Listed Price (`meesho_barm_ord` + the daily upload, merged per Sub Order No) | Verified: this is what orders sold at, and it is already the Total Sales source. **Chosen.** |

The rule, used by all three reports for the same SKU and dates:
1. Take the quantity-weighted Supplier Listed Price of the window's non-cancelled orders.
2. If there was no sale in the window, take the latest earlier order's listed price (never a later order's).
3. If there is neither, there is no price and ACOS is N/A.

Other Meesho changes:
- Daily Ad Spend's Meesho orders now come from the same merged history as Weekly and Historical.
- Historical shows a Price column per window, with each window priced by its own dates.
- Weekly now counts spend on SKUs that had ads but no sale, which it previously missed (₹13.70 for 1–7 Dec).
- Weekly TACOS now divides by gross sales, as the other two reports do.

### Freshness rule (`historicalReportRatios.ts` and the Weekly mail)
When order data stops before the window ends:
- TACOS is **N/A**, and the Notes/mail say which days are missing.
- ACOS is unaffected, because its revenue comes from the same ad export as the spend.
- Amazon Weekly keeps its existing hold.
- Daily Ad Spend keeps its existing `incompleteDates` warnings.

## 4. Scheduled jobs (read-only investigation; fixes prepared, NOT applied)

The SQL is in `supabase/proposed/barm_reports_scheduled_jobs_20261209/`: `01_apply.sql` and `02_rollback.sql`.

| Item | Finding | Prepared fix | Tested |
|---|---|---|---|
| Cron job 11 `daily-ad-spend-report-generate` | Literal `<SUPABASE_EDGE_URL>` in its URL; fails daily since 7 Dec ("Out of memory" while queueing). Job 9 (catch-up, every 30 min) already generates every date. | A: unschedule job 11. Fixing the URL instead would start a second generation of the same date next to job 9. | Rollback recreates it verbatim |
| Job 626 (report 8 Dec) stuck in "processing" | The Edge worker stopped with "CPU Time exceeded" 26 s after start, having written `barm_ad_spend_history` but no workbook. The catch-up treats that history row as "saved", so it never retries. No 8 Dec workbook exists. | B: the catch-up counts only a completed job or a saved workbook, and a stale pending/processing row no longer blocks a retry. C: mark 626 failed; the next tick regenerates 8 Dec. The generator never sends mail, so nothing is resent. | B compiled in a temporary schema; it returns exactly `2026-12-08` |
| 151 failed `barm-run-due-sends` (6 Dec 21:45 – 7 Dec 10:15 UTC) | n8n host unreachable. Migration `sheet_mails_direct_smtp` (7 Dec 10:19 UTC) moved sheet mails to the `send-mail` Edge Function; every run since has succeeded (571). Three manual "Send now" requests (#20–22) also failed, while n8n was down. | n/a | |
| Missing emails | None. The Monday Stock Purchase and Packaging sheets went out on 7 Dec 10:35 UTC (HTTP 200, 15 and 14 recipients). | n/a | |
| Duplicate send | **Stock Purchase Sheet went out twice on 7 Dec**: "Send now" #23 at 10:34:41 UTC, then the scheduled slot at 10:35:20, same 15 recipients. A manual send never marks the slot done. Four further `send-mail` calls at 10:20–10:32 can't be traced (no mail log); they look like tests during the migration. | D: `run_due_sends` treats the slot as sent when a manual send of the same sheet succeeded from 60 min before the slot onward. | Against 7 Dec: guard finds #23 for Stock Purchase, none for Packaging (still sends) |
| Resends | None done, none prepared. | | |

## 5. Edge CPU risk (important for deploy)

Job 626 died on the Edge CPU limit using the prod bundle. Measured locally on 8 Dec data (including Deno start-up):

| Bundle | CPU time |
|---|---|
| Prod `2be4964` | 1.9–2.1 s |
| This branch | 2.1–2.7 s |

The increase comes from the extra status reads (Amazon Orders card, status history, ERP orders) and the merged Meesho order history.

Mitigation:
- Fix B lets a run that dies be retried automatically.
- If it still fails after deploy, the cheapest cut is to drop the ERP status read from Daily Ad Spend. That costs only the ₹6,108-type "later cancelled" correction.

## 6. Amazon Historical email: the 7 raw sheets

The email copy leaves out: AM orders, AM returns, FBA returns, SF returns, Adspend, Inventory ledger, FBA inventory. An "About this copy" sheet says so.

| | Size |
|---|---|
| Full workbook, compressed (as downloaded) | ≈ 11.7 MB |
| Full workbook, base64 in the request | ≈ 15.6 MB |
| Email copy | 1.2 MB |

**Can the full workbook be emailed?** Not through the current route: Vercel caps the request at 4.5 MB, and zipping does not help because xlsx is already zip-compressed.

**Safe option (not built, needs your go-ahead):**
- Upload the full workbook to a private Supabase Storage bucket, as the Ad Spend workbooks already are.
- Put an expiring signed link (for example 7 days) in the mail.
- Caveat: the raw sheets contain buyer city, state and PIN code, so anyone with the link could open them until it expires.

## 7. Checks

- Unit tests: 832 tests, 831 pass, 0 fail, 1 skip (pre-existing). New tests cover the ad source, the Meesho price rule and the freshness rule.
- `tsc --noEmit`: clean.
- ESLint on changed files: no new errors (weekly-report.ts stays at its 10 pre-existing errors; send-email.ts is untouched).
- Edge bundle: `--check` reports it up to date, and the deps copy of `amazonAdSourceRules.ts` is identical to `src`.
- `deno check` on the bundle: fails both at prod and on this branch (generated untyped JS); the deploy does not type-check. It runs correctly in the Deno end-to-end run.

## 8. Production deploy sequence (only after your go-ahead)

1. **Vercel.** Merge the test branch into `feature/weekly-4-platforms-20261201` and push. That push is the prod deploy. Confirm the deployment is green.
2. **Edge Functions**, from the merged commit:
   ```
   supabase functions deploy generate-ad-spend-report --project-ref zslujuqitousvywjzqwc
   supabase functions deploy send-ad-spend-email --project-ref zslujuqitousvywjzqwc
   ```
   Live now: v67 and v38; this deploy makes them v68 and v39.
3. **Database**: run `01_apply.sql` blocks A, B, C, D in order, in the SQL editor.
4. **Verify within 30 minutes:**
   - Job 626 is `completed`.
   - A `daily_ad_spend_reports` row exists for 2026-12-08.
   - Job 11 is gone from `cron.job`.
   - `select public.run_due_sends()` returns "up to date" for both sheets.
5. **First real sends:**
   - The next Daily Ad Spend (sent by hand).
   - The Monday Amazon Weekly, Stock Purchase and Packaging sheets.
   - The Weekly and Historical mails to the 3 recipients.

## 9. Rollback

1. **Vercel:** promote the previous production deployment (`2be4964`) in the dashboard, or revert the merge and push.
2. **Edge Functions:** check out `2be4964`, then:
   ```
   supabase functions deploy generate-ad-spend-report --project-ref zslujuqitousvywjzqwc
   supabase functions deploy send-ad-spend-email --project-ref zslujuqitousvywjzqwc
   ```
   This restores the v67 and v38 code.
3. **Database:** run `02_rollback.sql`. It recreates job 11 verbatim and restores the previous `ad_spend_stale_report_dates` and `run_due_sends`. Block C needs no rollback.

## 10. Evidence

In `C:\Users\BARM~1\AppData\Local\Temp\claude\s\091573842332\scratchpad\e2e\final\`:
- `adspend-node03|07/` and `adspend-deno03|07/`: the Daily Ad Spend downloads and Edge workbooks.
- `adspend-mail07.html`: the rendered Ad Spend mail.
- `r07/`, `r03/`, `r03w/`: every Weekly/Historical download, the captured email attachment, the mail HTML, and the To/CC/subject JSON.
