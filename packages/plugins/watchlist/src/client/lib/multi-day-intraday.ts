import type { StockIntradayPoint } from "@ftai/market-data";
import { shanghaiDay } from "../components/watchlist-financials.ts";

/** 序列最新一个点所在的上海交易日；没有点时为 null。 */
export function latestIntradayDay(
  points: readonly StockIntradayPoint[],
): string | null {
  const last = points.at(-1);
  return last ? shanghaiDay(last.timeMillis) : null;
}

/**
 * 多日分时的轮询：前面的日子盘中不会再变，只取最新一日替换历史的最后一日，10 日也不必每轮重翻 5 页以上。
 * - 这一轮没取到点时返回 "keep"，保留已展示的数据等下一轮；
 * - 最新一日换了日期（跨夜开着）时窗口要整体后移、量比基准也要换，返回 "reload" 由调用方整段重拉。
 */
export function spliceLatestIntradayDay(
  history: readonly StockIntradayPoint[],
  latest: readonly StockIntradayPoint[],
): StockIntradayPoint[] | "keep" | "reload" {
  const first = latest[0];
  if (!first || !history.length) return "keep";
  if (latestIntradayDay(history) !== shanghaiDay(first.timeMillis))
    return "reload";
  return [
    ...history.filter((point) => point.timeMillis < first.timeMillis),
    ...latest,
  ];
}
