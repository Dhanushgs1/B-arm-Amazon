# FC Forecast – production readiness check (B-ARM), 2026-12-08

Scope: B-ARM only. Real Supabase data, local production build (`next start`, port 3123) of branch `claude/zen-goldberg-x65bec` @ e42fb33.
Nothing merged, deployed, migrated or emailed. No production data changed in this check.

## Verdict: CONDITIONAL PASS
The forecast engine, page, and Excel download are correct and consistent. Weekly automation is NOT ready until the items under "Blockers" are approved/done.

| # | Item | Result |
|---|------|--------|
| 1 | 17 Flipkart duplicate order-item IDs | PASS (explained, not a defect) |
| 2 | Latest-date completeness, 5 sources | PASS for as-of 7 Dec on page; **FAIL for weekly gate: Seller Flex stale (17 Nov)** |
| 3 | Full FC run on real data | PASS |
| 4 | Date range selection | PASS |
| 5 | Unmapped SKU detection | PASS |
| 6 | Manual name entry / review / recalc | PASS (Review + Back only; Approve deliberately not clicked) |
| 7 | Excel download vs page, every sheet | PASS |
| 8 | Product counts, monthly, peak, last 30, max, min | PASS |
| 9 | Page performance | PASS with note |
| 10 | Migrations / weekly / email readiness | **NOT READY – awaiting approval** |
| 11 | Push | Done with this commit |

## 1. Flipkart duplicates (17)
15 are DELIVERED + RETURNED status splits of one order item; 2 are Aug pairs confirmed in the Flipkart panel. Treated as legitimate; maximum effect on FC is 17 lines / 22 units over 3 months (~0.08%), no change to any top-product min stock. No deletion done.

## 2. Source completeness (page, as-of 7 Dec)
Amazon 7 Dec, Flipkart 7 Dec, Meesho 7 Dec, Website 8 Dec, **Seller Flex 17 Nov**. Seller Flex needs a client shipments upload; its allowed weekly lag is 6 days, so the weekly gate fails until it is uploaded.

## 3/8. Run and numbers (as-of 7 Dec; months Sep/Oct/Nov)
Products 192; total min stock 17,771; last-30 units 8,060 (8,040 on listed products + 20 #N/A); #N/A SKUs 16 (28 units).
Lines (3 months / 30 days): 25,755 / 7,679 – Merchant 7,745/2,380, Flipkart 14,551/4,285, Meesho 1,945/647, Website 306/202, Seller Flex 1,208/165.
Top rows: Insemination kit (Pack of 5) 1,111/1,021/860, peak 1,111, last30 903, max 1,111, min 1,667; Vaginal dilator peak 705, last30 491, min 1,058. Independent SQL matched peak and last-30 sums exactly; only differences are Excel #N/A handling (documented on EXCEL VS CLEANED).

## 4. Date range
As-of 15 Nov: months switched to Aug/Sep/Oct, last-30 = 17 Oct–15 Nov, 26,799 / 7,713 lines, totals recalculated. Data-source dates unaffected.

## 5/6. Unmapped SKUs and mapping flow
16 unmapped SKUs (28 units) auto-detected, including the blank-SKU website row (4 units, flagged "can't be mapped"), hidden-character B-VD-PLAS-TPE (matches Soft and Plastic VD combo via cleaned lookup), B-DUMMY. Entering a name and clicking Review shows the SKU → product, units, and effect on minimum stock; Back returns to editing and the Approve control disappears. Nothing was written to `fc_sku_product_map`. Save-on-approve is covered by the unit tests; it should be exercised once by the client after deploy.

## 7. Workbook vs page
20 sheets (17 client + UNMAPPED SKUS, CHECKS, EXCEL VS CLEANED). Row counts equal page counts: NON-FBA 7,745, FLIPKART 14,551, MEESHO 1,945, B Arm 306, SELLER FLEX 1,208; ALL IN ONE 25,755; 30-day sheets total 7,679 (ALL IN ONE(30days) 7,679). FORECAST SHEET: 192 products, min-stock sum 17,771, 8 #N/A rows, spot rows identical. UNMAPPED SKUS 16 rows. CHECKS totals equal the page.

## 9. Performance
Fresh load to populated table ≈ 6.4 s, 74 Supabase requests (fallback 2-day reads because the bulk migration is not applied). Download is ~26 MB uncompressed .xlsx. After the migration, reads collapse to a few requests.

## 10. Blockers / approvals needed
1. **Migration `20261208130000_fc_forecast_bulk_reads_and_weekly.sql` NOT applied** (functions `fc_sales_lines_json`, `fc_sku_product_map_json` and table `fc_forecast_snapshots` absent; verified). Needed for fast page load and weekly snapshots. Rollback documented in the handover doc.
2. **Seller Flex data stale (17 Nov)** – client upload required, else weekly run stays in "waiting".
3. **Weekly automation**: Vercel cron `30 3 * * *` → scheduled-reports → fc-forecast-weekly is configured, only runs after deploy; mail goes through the email-pause switch. Not enabled/deployed.
4. **Emails**: not enabled. Memory notes EMAIL_SENDING_PAUSED was removed from Vercel; confirm intended state before go-live.
5. Known by design: 16 unmapped SKUs (28 units) need client product names; 6–8 list products are #N/A; 31 SKUs with conflicting map rows use first-match (Excel mode) vs cleaned tie-break.

Unchanged by this check: production data, schema, deployment.
