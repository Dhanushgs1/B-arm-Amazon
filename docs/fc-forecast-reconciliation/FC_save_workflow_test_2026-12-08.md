# FC Forecast – SKU mapping Save workflow, end-to-end test (B-ARM, 2026-12-08)

Workflow: Select date → forecast generates → Unmapped SKUs section (above the table) → type or pick a product name → **Save** → forecast recalculates → Download xlsx.

## What changed in the code
- `fc-forecast/page.tsx`: the Review/Approve step is gone. The Unmapped SKUs section sits above the forecast table with a pending count and, per SKU: SKU ID, marketplace, original title, units, a product-name field (existing names offered, new names flagged "new product") and its own **Save** button. The success message shows only after the database confirms; the SKU then leaves the list and the whole forecast recalculates.
- `fcForecastData.ts` `saveSkuMappings`: before inserting it re-reads the saved map and refuses any SKU that is already mapped (any letter case). Nothing is overwritten.
- Hidden-character / space SKUs: instead of staying unmapped, the row shows **"Map exact SKU to <product>"**, a one-click, explicit action that saves the SKU's exact spelling (hidden character included) in SKUID,NAME so the Excel lookup finds it. Not clicked during this test (it would add a genuine mapping): B-VD-PLAS-TPE awaits the user's approval.
- Blank-SKU rows (website, 4 units) cannot be mapped; they say so.
- Migration 20261208130000 applied (see below). Weekly emails remain disabled; nothing was deployed.

## Safety
- Backup before the test: `public.fc_sku_product_map_backup_20261208` (1,515 rows, md5 0816857935ec90197145429c9a0a9d30, RLS on, no anon access). B-DUMMY had no mapping. Dropping the backup table is a separate, later step.
- No email or report could run: local server had `EMAIL_SENDING_PAUSED=1`, no mail key; nothing deployed; the only pg_cron job with "forecast" in it (`forecast-snapshot-tick`) is the unrelated FBA forecast snapshot and does not read the FC map.

## Result (real Supabase, local production build)
| Step | Result |
|---|---|
| Save B-DUMMY → "ZZ TEST PRODUCT (delete me)" with the real Save button | PASS: success message appeared after the save; row `b-dummy`, source `dashboard` present in Supabase |
| Pending count | PASS: 16 → 15 immediately; #N/A units (3 months) 28 → 26; row left the list |
| Recalculation | PASS: products 192 → 193; total min stock 17,771 → 17,776 (+5 floor for the new product); product row shows 2 units (Oct), min 5 |
| Page refresh | PASS: mapping, 15 pending and 193 products persisted |
| Duplicate/conflict | PASS: a mapped SKU is refused client-side and again server-side with a fresh read |
| Download after mapping | PASS, 20 sheets. Changed as expected: SKUID,NAME 1,516 → 1,517 rows (b-dummy row); ALL IN ONE both B-DUMMY lines now carry the NAME; PIVOT 3 MONTHS +1 row; FORECAST SHEET +1 row; UNMAPPED SKUS 16 → 15; CHECKS (#N/A 28 → 26, products 193). The other 14 sheets are byte-for-byte equal in content to the pre-test download |
| Cleanup | PASS: only that row deleted; table back to 1,515 rows, md5 identical to the backup, 0 changed / 0 missing vs backup |
| After cleanup | Page again 16 pending, 192 products, total min stock 17,771 |

Note: "last 30 days sold" read 8,060 before and 8,059 after. One website order line (202 → 201 lines) changed in the live source in between; the map was restored exactly.

## Other modules
Changed files: the FC page and `fcForecastData.ts` only. Only the FC page and the FC weekly job use these; no other dashboard module, report or email reads them. The 807 tests pass.

## Preview
The branch `claude/zen-goldberg-x65bec` is not a production branch. If the Vercel Git integration is on, each push creates a preview deployment (Vercel dashboard → Deployments → this branch). Vercel runs cron jobs only on production, so a preview sends no weekly email. The preview talks to the same B-ARM Supabase, so a Save there is a real write. Required preview env vars: Supabase URL/anon key, dashboard login, and keep `EMAIL_SENDING_PAUSED` set.
