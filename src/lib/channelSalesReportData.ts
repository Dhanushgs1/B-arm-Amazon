import type { PeriodWindow } from "@/lib/amazonSkuPeriodData";
import type { SalesChannel, ReportWindows } from "@/lib/channelSalesReportRules";
import type { WeeklySkuPeriodData } from "@/lib/weeklySalesExport";

/** Each marketplace's own per-SKU loader, for the two windows of a report (previous first). Read-only. */
/** `orderDays` = days with at least one order (Amazon, Flipkart, Meesho). Website has none: a day with no
 *  website orders can be genuine, so its completeness is judged by its data end date and order numbers. */
export async function loadChannelReportData(channel: SalesChannel, w: ReportWindows): Promise<WeeklySkuPeriodData & { orderDays?: string[] }> {
  const periods: PeriodWindow[] = [w.previous, w.current].map((p) => ({ label: p.label, start: p.start, end: p.end }));
  // Weekly (user rule, 9 Dec 2026): the ERP order + return tables ONLY, never the daily uploads.
  const erpOnly = w.period === "weekly";
  switch (channel) {
    case "amazon": {
      const { loadAmazonSkuPeriodData } = await import("@/lib/amazonSkuPeriodData");
      return loadAmazonSkuPeriodData({ periods, includeAds: false, erpOnly });
    }
    case "flipkart": {
      const { loadFlipkartSkuPeriodData } = await import("@/lib/flipkartSkuPeriodData");
      return loadFlipkartSkuPeriodData({ periods });
    }
    case "meesho": {
      const { loadMeeshoSkuPeriodData } = await import("@/lib/meeshoSkuPeriodData");
      return loadMeeshoSkuPeriodData({ periods, erpOnly, alignAdsToErp: erpOnly });
    }
    case "website": {
      // Website = Shopify only (user, 30 Nov 2026).
      const { loadShopifySkuPeriodData } = await import("@/lib/shopifySkuPeriodData");
      return loadShopifySkuPeriodData({ periods });
    }
  }
}
