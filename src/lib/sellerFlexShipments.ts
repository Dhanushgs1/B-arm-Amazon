// SKU normalisation shared by the FC Forecast page and loaders (same rule as SQL fc_norm_sku()).
// Seller Flex data itself now comes from amazon_seller_flex_return (see fcReturnsDates.ts); no shipment CSV is parsed.

/** Same rule as SQL fc_norm_sku(): drop invisible marks (U+200B–U+200F, U+FEFF), trim, lowercase. */
export function normalizeSku(s: string): string {
  return String(s ?? "").replace(/[​-‏﻿]/g, "").trim().toLowerCase();
}
