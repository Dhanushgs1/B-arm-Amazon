# FC Forecast — source-gap findings from existing Supabase data (8 Dec 2026, session 2)

B-ARM only (`zslujuqitousvywjzqwc`). Read-only SQL. Nothing written, no migration applied.
Workbook used for comparison: `FC_forecast_sheet_on 22.11.2026.xlsx` (its Aug–Oct tabs give the same totals as the 18.11 file: Flipkart 1–11 Aug = 2,175 lines).

## 1. Meesho 1–12 Aug — RESOLVED, exact match from existing data
- `meesho_barm_ord` (MIS upload, text dates like `01-Aug`) holds 1–12 Aug with a status column `Reason for Credit Entry`.
- Excluding `CANCELLED` gives **300 lines, and every day matches the workbook** (27/28 units on 1 Aug, 36, 21, 33, 23, 23, 13, 27, 15, 30, 26, 26).
- Fix shape: read-side union in `fc_sales_lines` for `report_date < 2026-08-13` from `meesho_barm_ord` (needs a migration + approval). No production data write needed.
- The single missing line on 29 Oct is not explained by this; still open.

## 2. Flipkart 1–11 Aug — near-exact from existing data
- `fk_orders` (MIS) has NON_FBF, non-cancelled lines for 1–11 Aug: **2,160 lines / 2,231 units** vs the workbook's 2,175 / 2,246 (−15, −0.7%). Per day the gap is 0–5 lines.
- Same table for 12–31 Aug is −0.85% vs `barm_flipkart_order_report` (3,164 vs 3,191 lines), so this is a consistent small under-count, not a hole.
- **Do not use `fk_orders` after August:** it double-counts (Sep 5,467 vs 5,269; Oct 10,841 vs 5,144 lines).
- Exact alternative: the lines in the client's workbook itself (one-off load, a production data write, needs approval).

## 3. Website — no simple rule reproduces the accounts invoice list
- The "blank status" WooCommerce rows after 21 Sep are **invoice-style lines** (no Order Number, no Status), uploaded 5/10/17/24 Oct. `fc_sales_lines` drops them twice: `woo_latest` needs an Order Number and the status must be `received`.
- Shopify has no orders 29 Sep – 11 Oct (v2 table, no test flag); those days exist only as the invoice-style rows. `barm_shopify_orders` (v1) is empty.
- Adding all invoice-style rows overshoots: Oct 117 units vs invoice list 86 (current rule 74), because from 12 Oct they duplicate Shopify. Adding them only for 29 Sep – 11 Oct gives Oct 96 / Sep 53 (workbook 86 / 53). Not exact.
- There is also a double count in the current rule on 17 Sep (Shopify 2 + WooCommerce 2 vs invoice list 2).
- Volume is small (~80 units/month of ~9,500). Business decision needed (orders vs invoice list).

## 4. Seller Flex — `amazon_orders` on Seller Flex SKUs is a good live source
- `amazon_orders` has no Seller Flex marker (FBA and Seller Flex are both `Amazon`, `Expedited`).
- Matching by the Seller Flex SKU set, non-cancelled: Aug 327 lines (323 also in shipments), Sep 425 (424), Oct 557 (556). Only 3–7 shipment lines per month are on other SKUs. So ~99% agreement, and it runs to 3 Dec.
- Risk: the SKU set comes from the shipments table, so a new Seller Flex SKU must be added by hand.
- `barm_sellerflex_shipments` still holds only the one 20 Nov upload.
