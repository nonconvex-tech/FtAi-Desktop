import type { StockChartMark } from "@ftai/plugin-sdk/app";
import type { MessageScope } from "@ftai/plugin-sdk/features";
import { marketTimeMillis, type DividendRecord, type MarketDefinition } from "@ftai/market-data";

/**
 * 除息日标在 K 线顶部，由图表按周期落根（分钟周期不画）；分红没加载出来或失败时不标，不打扰图表。
 * 上游日期取前 10 位按标的所属市场的当地零点换成时间戳，落到当天那根日 K。浮层的行与右侧分红表同源同格式：
 * 上游没有公告日，第一行给报告期；有公告链接时浮层右侧给「打开」（在应用里打开，与分红表的「打开」相同）。
 */
export function exDividendMarks(
  market: MarketDefinition,
  dividends: readonly DividendRecord[],
  { t, d }: Pick<MessageScope, "t" | "d">,
  openAnnouncement: (url: string) => void,
): StockChartMark[] {
  const formatDate = (value: string) =>
    d(new Date(value), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: market.timeZone,
    });
  return dividends.flatMap((dividend) => {
    const date = dividend.ex_dividend_date?.slice(0, 10);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const timeMillis = marketTimeMillis(market, date, 0);
    if (!Number.isFinite(timeMillis)) return [];
    const url = dividend.ann_url;
    return [
      {
        timeMillis,
        label: t("detail.aside.exDividendMark"),
        title: t("detail.aside.exDividendTitle"),
        rows: [
          [t("detail.aside.dividend.period"), formatDate(dividend.reporting_period)],
          [t("detail.aside.dividend.exDate"), formatDate(date)],
          [t("detail.aside.dividend.plan"), dividend.description],
        ],
        link: url
          ? {
              label: t("detail.aside.dividend.open"),
              open: () => openAnnouncement(url),
            }
          : undefined,
      },
    ];
  });
}
