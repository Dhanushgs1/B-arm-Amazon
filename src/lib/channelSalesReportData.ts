import type { PeriodWindow } from "@/lib/amazonSkuPeriodData";
import type { SalesChannel, ReportWindows } from "@/lib/channelSalesReportRules";
import type { WeeklySkuPeriodData } from "@/lib/weeklySalesExport";

/** Each marketplace's own per-SKU loader, for the two windows of a report (previous first). Read-only. */
export async function loadChannelReportData(channel: SalesChannel, w: ReportWindows): Promise<WeeklySkuPeriodData> {
  const periods: PeriodWindow[] = [w.previous, w.current].map((p) => ({ label: p.label, start: p.start, end: p.end }));
  switch (channel) {
    case "amazon": {
      const { loadAmazonSkuPeriodData } = await import("@/lib/amazonSkuPeriodData");
      return loadAmazonSkuPeriodData({ periods, includeAds: false });
    }
    case "flipkart": {
      const { loadFlipkartSkuPeriodData } = await import("@/lib/flipkartSkuPeriodData");
      return loadFlipkartSkuPeriodData({ periods });
    }
    case "meesho": {
      const { loadMeeshoSkuPeriodData } = await import("@/lib/meeshoSkuPeriodData");
      return loadMeeshoSkuPeriodData({ periods });
    }
    case "website": {
      // Website = Shopify only (user, 30 Nov 2026).
      const { loadShopifySkuPeriodData } = await import("@/lib/shopifySkuPeriodData");
      return loadShopifySkuPeriodData({ periods });
    }
  }
}
