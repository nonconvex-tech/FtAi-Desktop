import {
  aggregateMinute5Candles,
  isMinuteInterval,
  mergeCandlesticks,
  type CandlestickPage,
  type StockCandlestick,
  type StockInterval,
  type StockSeries,
} from "@ftai/market-data";

export type CandleInterval = Exclude<StockInterval, "intraday">;
type MinuteCandleInterval = Exclude<CandleInterval, "1d" | "1w" | "1mo">;

/** 往前翻页失败后隔多久才在下一次到达左边界时重试，避免每次缩放都打一次上游。 */
export const EARLIER_PAGE_RETRY_DELAY_MS = 5000;
/**
 * 分钟周期的初始窗口根数，按交易日折算（每天 4 小时：1 分约 240 根、5 分 48、15 分 16、30 分 8、60 分 4、90 分 3、2 小时 2）。
 * 注释里是约合的交易日数。
 */
const MINUTE_INITIAL_CANDLES: Record<MinuteCandleInterval, number> = {
  "1m": 240, // 1 天
  "5m": 96, // 2 天
  "15m": 112, // 7 天
  "30m": 104, // 13 天
  "60m": 80, // 20 天
  "90m": 90, // 30 天
  "2h": 80, // 40 天
};
/**
 * 打开时自动补页补到已加载超过初始窗口的这么多倍才停。15 分～2 小时一页 5 分钟 K 只聚合出 21～167 根，
 * 窗口若装得下全部数据就既缩不小也拖不动、永远到不了左边界；多出四分之一是留在窗口左边可拖的余地，之后只靠拖动翻页。
 */
const MINUTE_INITIAL_FILL_RATIO = 1.25;

export function minuteInitialCandles(
  interval: StockInterval,
): number | undefined {
  return isMinuteInterval(interval)
    ? MINUTE_INITIAL_CANDLES[interval as MinuteCandleInterval]
    : undefined;
}

/**
 * 一条 K 线（标的 + 周期 + 复权）已拉到的上游原始 K 线（15 分～2 小时是 5 分钟 K），图上显示的是它整体聚合的结果。
 * 前台加载（切标的、周期、复权或重试）重置，轮询只接尾部，往前翻页补头部；轮询不取消翻页，两边各自并进历史。
 */
export function createCandlePager(host: {
  loadPage(
    symbol: string,
    interval: CandleInterval,
    untilTsMillis: number,
    signal: AbortSignal,
  ): Promise<CandlestickPage>;
  onLoadingChange(loading: boolean): void;
  /** 翻过页的缩放窗口作废时清掉，见 dropPagedHistory。 */
  dropZoom(symbol: string, interval: CandleInterval): void;
}) {
  let history: StockCandlestick[] = [],
    ended = false,
    retryAt = 0,
    // 往前翻出过的历史属于哪只标的的哪个周期。
    pagedOf: { symbol: string; interval: CandleInterval } | null = null,
    // 同一条 K 线同一时间最多一个往前翻页的请求；在途时再来的到边界事件直接忽略，不排队。
    earlier: AbortController | undefined;
  const series = (interval: CandleInterval): StockSeries => ({
    kind: "candlesticks",
    candles: aggregateMinute5Candles(history, interval),
  });
  /**
   * 缩放窗口按百分比存，翻过页后它是相对整段历史的；换周期、标的或关 tab 后历史只剩重新加载的一页，
   * 同一百分比会落到别处，所以连同历史一起清掉，下次打开按时间范围重新定窗口。没翻过页的窗口照旧保留。
   */
  function dropPagedHistory() {
    if (pagedOf) host.dropZoom(pagedOf.symbol, pagedOf.interval);
    pagedOf = null;
  }
  function finishEarlier() {
    earlier = undefined;
    host.onLoadingChange(false);
  }
  return {
    /**
     * 最新一页并进历史：轮询只刷新尾部，翻出来的历史保留；前台加载、还没有历史或最新一页与历史接不上
     * （休眠太久，中间缺了不止一页）时整段换成这一页，从头再翻。
     */
    applyLatest(
      page: CandlestickPage,
      interval: CandleInterval,
      background: boolean,
    ): StockSeries {
      const last = history.at(-1),
        first = page.candles[0];
      if (
        background &&
        last &&
        (!first || first.openTimeMillis <= last.openTimeMillis)
      ) {
        history = mergeCandlesticks(history, page.candles);
      } else {
        dropPagedHistory();
        history = page.candles;
        ended = page.ended;
      }
      return series(interval);
    },
    /**
     * 图表窗口左边剩不到一屏时往前翻一页（游标 = 已加载最早一根的开盘时刻 − 1）。一页回来不自动接着翻：
     * 拖动时要用户再拖到边界；没缩放过的日、周、月 K 由图表在并入后按所选范围再发一次，直到覆盖范围或到头。
     * 有新 K 线时返回并入后的整段序列。
     */
    async loadEarlier(
      symbol: string,
      interval: CandleInterval,
      zoomed: boolean,
    ): Promise<StockSeries | null> {
      const oldest = history[0];
      if (!oldest || earlier || ended || Date.now() < retryAt) return null;
      // 分钟周期没有范围菜单，往前看只靠拖动：没缩放过时只补到比初始窗口多出 MINUTE_INITIAL_FILL_RATIO，
      // 不按图表的「左边剩不到一屏」再多补一整屏，否则 2 小时打开图要连翻七八页。
      const initialCount = minuteInitialCandles(interval);
      if (
        initialCount !== undefined &&
        !zoomed &&
        aggregateMinute5Candles(history, interval).length >
          initialCount * MINUTE_INITIAL_FILL_RATIO
      )
        return null;
      const controller = new AbortController();
      earlier = controller;
      host.onLoadingChange(true);
      try {
        const page = await host.loadPage(
          symbol,
          interval,
          oldest.openTimeMillis - 1,
          controller.signal,
        );
        // 切标的、周期或关 tab 会取消并清掉控制器。
        if (earlier !== controller) return null;
        // 先放开在途限制再换数据：图表重绘后按范围再发的到边界事件会很快到，晚了会被当成在途忽略。
        finishEarlier();
        history = mergeCandlesticks(page.candles, history);
        ended = page.ended;
        if (!page.candles.length) return null;
        pagedOf = { symbol, interval };
        return series(interval);
      } catch {
        if (earlier === controller) {
          finishEarlier();
          retryAt = Date.now() + EARLIER_PAGE_RETRY_DELAY_MS;
        }
        return null;
      }
    },
    reset() {
      earlier?.abort();
      finishEarlier();
      retryAt = 0;
      dropPagedHistory();
      history = [];
      ended = false;
    },
  };
}
