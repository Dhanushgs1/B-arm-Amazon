import * as XLSX from "xlsx-js-style";
import { renderWeeklySalesWorkbook, weeklyPeriods, type WeeklyChannel } from "@/lib/weeklySalesExport";
import { loadShopifySkuPeriodData } from "@/lib/shopifySkuPeriodData";
import { meeshoWeeklyWindows } from "@/lib/meeshoWeeklySalesExport";

// Shopify Weekly Sales Report (SKU-wise): the Amazon Weekly Sales Report's sheets and formulas
// (weeklySalesExport.ts) fed with live Shopify orders (shopifySkuPeriodData.ts), the same way the
// Meesho report is built. Returns are not in the Shopify feed, so they read "Not tracked".

const SHOPIFY_CHANNEL: WeeklyChannel = {
  name: "Shopify",
  grossSalesHeader: "Gross Sales (Order Total)",
  salesHeader: "Net Sales (= Gross, no returns data)",
  returnsTracked: false,
  totalRow: true,
  noAdDataNote: "Shopify ad spend (Google / Meta) is not split per product, so there are no per-SKU advertising recommendations.",
  listingCheck: "website listing and search visibility",
  pulledAtNote: (dataPulledAt) => `Data pulled at: ${dataPulledAt}.`,
  methodNotes: [
    "Source: live Shopify orders (webhook feed in Supabase), read the same way as the Shopify tab — order day in India time, test orders removed, cancelled orders left out.",
    "Orders = units (quantity − refunded quantity), per product · variant. Gross Sales = each order's total (incl. tax and shipping) shared across its products by line value, so products add up to the Shopify tab's Sales.",
    "Returns are not in the Shopify feed, so All Returns / Customer Returns read 'Not tracked', Total Orders = Orders and Net Sales = Gross Sales.",
    "Google / Meta ad spend is not split per product, so the Sales & Ads Summary shows ad spend 0 and ACOS / TACOS 0.00%.",
    "No stock or per-product ad data exists for Shopify, so the 'Low Stock' and 'Campaign Performance' reasons never appear.",
  ],
};

export async function buildShopifyWeeklySalesWorkbook(opts: {
  thisWeek: { start: string; end: string };
  lastWeek: { start: string; end: string };
}) {
  const periods = weeklyPeriods(opts.thisWeek, opts.lastWeek);
  const data = await loadShopifySkuPeriodData({ periods });
  if (!data.visibleRows.length) {
    throw new Error(`No Shopify orders for ${opts.lastWeek.start} to ${opts.thisWeek.end}. Pick an end date the feed covers.`);
  }
  const built = renderWeeklySalesWorkbook({ ...opts, periods, data, channel: SHOPIFY_CHANNEL });
  return { ...built, skuCount: data.visibleRows.length, periods, data };
}

// Browser entry point (Shopify Download page). The selected end date is used as-is.
export async function exportShopifyWeeklySalesReport(opts?: { endDate?: string }) {
  let end = opts?.endDate;
  if (!end) {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    end = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  const { thisWeek, lastWeek } = meeshoWeeklyWindows(end);
  const { wb, filename, skuCount, dataThrough, staleDays } = await buildShopifyWeeklySalesWorkbook({ thisWeek, lastWeek });
  XLSX.writeFile(wb, filename);
  return { filename, thisWeek, lastWeek, skuCount, dataThrough, staleDays };
}
