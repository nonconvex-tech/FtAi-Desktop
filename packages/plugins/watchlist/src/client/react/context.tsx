import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { shallowEqual, useStoreSelector } from "./store-selector.ts";
import {
  type AppLogger,
  type StockChartCandleRange,
  type StockChartIndicator,
  type StockChartOverlay,
  useMessages as useAppMessages,
  stockChartOptions,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from "@ftai/plugin-sdk/features";
import { useAccount, useCapabilityAvailable } from "@ftai/plugin-sdk-internal/app";
import {
  HOME_MARKET,
  marketOfSymbol,
  mergeCandlesticks,
  type createMarketData,
  type MarketId,
  type SecurityDetail,
  type SecurityInfo,
  type StockCandleAdjust,
  type StockCandlestick,
  type StockInterval,
  type StockSeries,
} from "@ftai/market-data";
import type { createWatchlistService } from "../services/watchlist-api.ts";
import {
  applyQuoteToSeries,
  applyQuoteToSecurityInfo,
  quoteOrderBook,
} from "../lib/realtime-quote.ts";
import type { Block } from "../components/watchlist-financials.ts";
import {
  createChartSelection,
  DEFAULT_MA_INDICATORS,
  normalizeMaIndicators,
} from "../lib/chart-selection.ts";
import { createCandlePager, deepRangeYears, loadEarlierUntil } from "../lib/candle-pager.ts";
import type { createDrawingStore } from "../lib/drawing-store.ts";
import type { WatchlistRuntime, WatchlistState } from "./runtime.ts";
import type { WatchlistItem } from "../services/watchlist-api.ts";
import type { WatchlistUI } from "./ui-state.ts";
import { createBlock } from "./resources.ts";
import { spliceLatestIntradayDay } from "../lib/multi-day-intraday.ts";
import { intradayReferenceClose } from "../lib/intraday-quote.ts";
import { createOverlaySeriesCache, type OverlaySeriesCache } from "../lib/overlay-series-cache.ts";
import type { MarketCatalogCache } from "../lib/market-catalog.ts";
import type { MiniWindowState } from "./MiniWindow.tsx";
export interface Environment {
  drawings: ReturnType<typeof createDrawingStore>;
  runtime: WatchlistRuntime;
  ui: WatchlistUI;
  messages: MessageScope;
  logger: AppLogger;
  data: ReturnType<typeof createMarketData>;
  api: ReturnType<typeof createWatchlistService>;
  /** 市场子页上一次拿到的报价，按代码跨子页共用，只存在于这一代插件。 */
  marketQuoteCache: Map<string, SecurityInfo>;
  /** 市场目录（后端 `/markets/cn/catalog`；旧后端回退静态目录），按主体与连接代际缓存。 */
  marketCatalog: MarketCatalogCache;
  /** 批量指数接口（`/markets/{market}/indices`）已确认旧后端不支持（404）的范围：按主体与连接代际归属，集合里是被确认不支持的市场。 */
  marketBatchUnsupported: { owner: string | null; markets: Set<MarketId> };
  /** 小窗盯盘开没开。 */
  miniWindow: MiniWindowState;
  /** 开着的小窗的文档：判断「页面不可见」时要连同它们一起看。 */
  auxDocuments: Set<Document>;
}
export const EnvironmentContext = createContext<Environment | null>(null);
export const useEnvironment = () => useContext(EnvironmentContext)!;
export const useMessages = () =>
  useAppMessages(useEnvironment().messages);
/**
 * 未登录态使用的本机主体标识。已登录主体一律是 `JSON.stringify([userId, companyId])`（以 `[` 开头），
 * 不会与该常量冲突；用显式标识区分「未初始化（null）」与「未登录本机模式」，使公开行情与本机自选可复用同一套运行时与所有权机制。
 */
export const LOCAL_WATCHLIST_ACCOUNT = "local";

export function isSignedInAccount(account: string | null): boolean {
  return account !== null && account !== LOCAL_WATCHLIST_ACCOUNT;
}

/** 美股的远程开关（能力键），由宿主登记；没开放或结果还没到时只有 A 股。 */
const US_MARKET_CAPABILITY = "@ftai/market-us";
const HOME_ONLY: readonly MarketId[] = [HOME_MARKET.id];
const WITH_US: readonly MarketId[] = [HOME_MARKET.id, "us"];

/**
 * 登录主体（用户 + 当前公司，或未登录本机主体）换了就清空界面状态、让运行时换主体，返回主体键。
 * 自选页与小窗都挂它：哪边先提交哪边切，另一边看到运行时已是新主体就跳过。
 * 用 layout effect：同一次提交里旧主体的数据不画出来。
 */
export function useAccountSync({ runtime, ui }: Pick<Environment, "runtime" | "ui">) {
  const { user } = useAccount();
  const markets = useCapabilityAvailable(US_MARKET_CAPABILITY) ? WITH_US : HOME_ONLY;
  // 先于换主体设置，首次加载就按开放的市场取。
  useLayoutEffect(() => runtime.setMarkets(markets), [markets]);
  const key = user
    ? JSON.stringify([user.id, user.activeCompanyId])
    : LOCAL_WATCHLIST_ACCOUNT;
  useLayoutEffect(() => {
    if (runtime.getSnapshot().account === key) return;
    ui.resetAccount();
    runtime.setAccount(key);
  }, [key]);
  return key;
}
/**
 * 运行时快照的一部分。不提供整份订阅：行情每批都会换快照，整份订阅会让挂着的组件每批都重渲染。
 * 选多个字段时传 shallowEqual；选派生数组时传逐项比较，免得每次都是新数组。
 */
export function useRuntimeSelector<T>(
  selector: (state: WatchlistState) => T,
  isEqual?: (a: T, b: T) => boolean,
): T {
  return useStoreSelector(useEnvironment().runtime, selector, isEqual);
}
/** 一个代码的实时报价：只在这一只的报价换了时重渲染。 */
export const useQuote = (symbol: string) =>
  useRuntimeSelector((state) => state.quotes[symbol]);
// 按 items 数组缓存的代码索引：每行各自按代码取条目，一批报价只建一次索引，不必每行线性查找。
const itemIndexes = new WeakMap<
  readonly WatchlistItem[],
  ReadonlyMap<string, WatchlistItem>
>();
export function findWatchlistItem(
  items: readonly WatchlistItem[],
  symbol: string | null,
): WatchlistItem | undefined {
  if (symbol === null) return undefined;
  let index = itemIndexes.get(items);
  if (!index) {
    index = new Map(items.map((item) => [item.symbol, item]));
    itemIndexes.set(items, index);
  }
  return index.get(symbol);
}
/** 用于数据请求所有权的几项：主体、连接代际与轮询节拍；行情批次不会让它变。 */
const selectOwnership = (state: WatchlistState) => ({
  account: state.account,
  generation: state.generation,
  connected: state.connected,
  pollTick: state.pollTick,
});
export const useOwnership = () =>
  useRuntimeSelector(selectOwnership, shallowEqual);
export function useUI() {
  const { ui } = useEnvironment();
  return useSyncExternalStore(ui.subscribe, ui.getSnapshot);
}
export const { selectionKlineIndicators } = createChartSelection(
  stockChartOptions,
);
/** 均线设置里勾选的周期：读回的偏好按应用给的可选周期过滤、排序，坏值回到默认。 */
export function useMaIndicators(): readonly StockChartIndicator[] {
  const stored = useRuntimeSelector((state) => state.maIndicators);
  return useMemo(
    () =>
      normalizeMaIndicators(stored, stockChartOptions.maIndicators) ??
      DEFAULT_MA_INDICATORS,
    [stored],
  );
}
export const seriesEmpty = (data: StockSeries) =>
  data.kind === "intraday" ? !data.points.length : !data.candles.length;

/** 标的/周期/账号/连接共同构成所有权。新身份的首帧返回占位，不短暂显示上一个标的。 */
export function useBlock<T>(
  key: string,
  request: (signal: AbortSignal, background: boolean) => Promise<T | null>,
  options: {
    /** 交易时段轮询时后台重拉；传判定函数时只在它返回 true 的那一轮重拉。 */
    poll?: boolean | (() => boolean);
    /** 后台轮询是否在出错态继续尝试（适用于不展示独立错误卡片的补充区块）。 */
    pollOnError?: boolean;
    empty?: (data: T) => boolean;
    enabled?: boolean;
  } = {},
) {
  const state = useOwnership(),
    latest = useRef(request),
    poll = useRef(options.poll);
  // 外部回调只读取已提交的输入，未完成的 render 不能提前改写在途请求。
  useLayoutEffect(() => {
    latest.current = request;
    poll.current = options.poll;
  });
  const owner = `${state.account}|${state.generation}|${key}`,
    active = state.connected && !!state.account && options.enabled !== false;
  const [resource] = useState(() =>
    createBlock<T>(
      options.empty,
      options.pollOnError ? { pollOnError: true } : {},
    ),
  );
  const value = useSyncExternalStore(resource.subscribe, resource.getSnapshot),
    [committed, setCommitted] = useState("");
  const load = (background: boolean) =>
    resource.load((signal, isBackground) => latest.current(signal, isBackground), background);
  const retry = () => {
    if (active) void load(false);
  };
  /** 不切加载态重拉一次，失败保留已展示的数据。 */
  const refresh = () => {
    if (active) void load(true);
  };
  useEffect(() => {
    setCommitted(owner);
    resource.reset();
    if (active) void load(false);
    return () => resource.stop();
  }, [owner, active, resource]);
  const tick = useRef(state.pollTick);
  useEffect(() => {
    const due = typeof poll.current === "function" ? poll.current() : poll.current;
    if (tick.current !== state.pollTick && active && due)
      void load(true);
    tick.current = state.pollTick;
  }, [state.pollTick, active, resource]);
  return {
    block:
      active && committed === owner
        ? value
        : ({ status: active ? "loading" : "empty" } as Block<T>),
    retry,
    refresh,
    update: resource.update,
  };
}
export function useSecurity(symbol: string) {
  const { data } = useEnvironment(),
    quote = useQuote(symbol);
  const info = useBlock(
    `info:${symbol}`,
    (signal) => data.loadSecurityInfo(symbol, signal),
    { poll: true, enabled: !!symbol },
  );
  // 三段并行请求，标的信息到了才知道有哪些数据：没有的那段随即停下，不再请求与轮询。
  const capabilities = info.block.data?.capabilities;
  const detail = useBlock(
    `detail:${symbol}`,
    (signal) => data.loadSecurityDetail(symbol, signal),
    {
      poll: true,
      pollOnError: true,
      enabled: !!symbol && (!capabilities || capabilities.orderBookLevels > 0 || capabilities.valuation),
    },
  );
  const description = useBlock(
    `profile:${symbol}`,
    (signal) => data.loadSecurityProfile(symbol, signal),
    { enabled: !!symbol && capabilities?.profile !== false },
  );
  const infoBlock = useMemo(
    () =>
      info.block.data && quote
        ? {
            ...info.block,
            data: applyQuoteToSecurityInfo(info.block.data, quote),
          }
        : info.block,
    [info.block, quote],
  );
  // 报价带盘口时五档与委差跟着报价走，与标的信息里的委比同源；比标的信息旧的报价（断线前缓存的最后一笔）不用。
  // 实时详情未到达或失败时也允许仅用实时盘口兜底展示盘口与委差，扩展估值与量比继续留空等待详情恢复。
  const detailBlock: Block<SecurityDetail> = useMemo(() => {
    const value = detail.block.data, fetchedAt = info.block.data?.updatedAtMillis;
    const freshQuote = quote && (fetchedAt === undefined || quote.timeMillis >= fetchedAt) ? quote : null;
    const book = freshQuote ? quoteOrderBook(freshQuote) : null;
    if (!book) return { status: detail.block.status, ...(value ? { data: value } : {}) };
    if (!value) {
      return {
        status: "ready",
        data: {
          bids: book.bids,
          asks: book.asks,
          orderDiff: book.orderDiff,
          volumeRatio: null,
          dividendYieldTtm: null,
          peStatic: null,
          peDynamic: null,
        },
      };
    }
    return { status: detail.block.status, data: { ...value, bids: book.bids, asks: book.asks, orderDiff: book.orderDiff } };
  }, [detail.block, info.block, quote]);
  return {
    info: infoBlock,
    detail: detailBlock,
    description: description.block,
    // 界面上只有基础行情出错时才呈现重试按钮，若实时详情也处于失败态则一并重拉。
    retryInfo: () => {
      info.retry();
      if (detail.block.status === "error") detail.retry();
    },
    retryDetail: detail.retry,
    retryDescription: description.retry,
  };
}
/** 图表块叠上当前标的的实时报价；报价只影响展示，不写回块。 */
function useQuotedSeries(
  block: Block<StockSeries>,
  symbol: string,
  interval: StockInterval,
  adjust: StockCandleAdjust,
) {
  const quote = useQuote(symbol);
  return useMemo(
    () =>
      block.data && quote
        ? { ...block, data: applyQuoteToSeries(block.data, interval, quote, adjust) }
        : block,
    [block, quote, interval, adjust],
  );
}
export function useSeries(
  symbol: string,
  interval: StockInterval,
  days = 1,
  fallback = false,
  enabled = true,
  range?: StockChartCandleRange,
) {
  const { data } = useEnvironment(),
    adjust = useRuntimeSelector((state) => state.candleAdjust),
    years = deepRangeYears(interval, range);
  // 多日分时（2 日起）已加载的序列：轮询只取最新一日并进来，见 spliceLatestIntradayDay。
  const multiDay = useRef<{ owner: string; series: StockSeries } | null>(null),
    multiDayOwner = `${symbol}:${days}`;
  // 往前补过页的长范围 K 线：轮询只取最新一页并进来，不重翻整段。
  const deep = useRef<{ owner: string; candles: StockCandlestick[] } | null>(null),
    deepOwner = `${symbol}:${interval}:${adjust}:${years}`;
  const result = useBlock(
    // 分时是实际成交价，不看复权，换复权不重载。长范围（近 3 年起）多一段键，短范围之间切换不重载。
    `series:${symbol}:${interval}:${days}${interval === "intraday" ? "" : `:${adjust}`}${years === undefined ? "" : `:${years}`}`,
    async (signal, background) => {
      if (interval !== "intraday") {
        const latest = await data.loadStockSeries(symbol, interval, signal, {
          limit: 500,
          adjust,
        });
        if (years === undefined || latest?.kind !== "candlesticks") return latest;
        const loaded = background && deep.current?.owner === deepOwner ? deep.current.candles : null,
          first = latest.candles[0],
          last = loaded?.at(-1);
        // 最新一页与已补的历史接得上时直接并入；接不上（休眠太久）或前台加载时整段重翻。
        const candles =
          loaded && last && first && first.openTimeMillis <= last.openTimeMillis
            ? mergeCandlesticks(loaded, latest.candles)
            : await loadEarlierUntil(latest.candles, years, async (untilTsMillis) => {
                const page = await data.loadCandlestickPage(symbol, interval, { adjust, untilTsMillis }, signal);
                signal.throwIfAborted();
                return page;
              });
        deep.current = candles.length ? { owner: deepOwner, candles } : null;
        return { kind: "candlesticks", candles } satisfies StockSeries;
      }
      if (days > 1) {
        const loaded =
          background && multiDay.current?.owner === multiDayOwner
            ? multiDay.current.series
            : null;
        const market = marketOfSymbol(symbol);
        if (loaded?.kind === "intraday" && market) {
          const latest = await data.loadMultiDayIntradaySeries(symbol, 1, signal);
          const points = spliceLatestIntradayDay(
            market,
            loaded.points,
            latest?.kind === "intraday" ? latest.points : [],
          );
          signal.throwIfAborted();
          if (points === "keep") return loaded;
          if (points !== "reload") {
            const series: StockSeries = { kind: "intraday", points };
            multiDay.current = { owner: multiDayOwner, series };
            return series;
          }
        }
        const series = await data.loadMultiDayIntradaySeries(symbol, days, signal);
        signal.throwIfAborted();
        // 空序列不记：空态的轮询要整段重拉（开盘前还没有数据的标的）。
        multiDay.current =
          series && !seriesEmpty(series)
            ? { owner: multiDayOwner, series }
            : null;
        return series;
      }
      if (!fallback) return data.loadStockSeries(symbol, interval, signal);
      // 一日分时精度优先；主接口失败或空时才用一分钟 K 兜底，不掩盖原失败。
      let primary: Awaited<ReturnType<typeof data.loadStockSeries>> | null = null,
        failure: { reason: unknown } | undefined;
      try {
        primary = await data.loadStockSeries(symbol, interval, signal);
      } catch (reason) {
        failure = { reason };
      }
      if (primary && !seriesEmpty(primary)) return primary;
      signal.throwIfAborted();
      const backup = await data
        .loadMultiDayIntradaySeries(symbol, 1, signal)
        .catch(() => null);
      if (backup && !seriesEmpty(backup)) return backup;
      if (failure) throw failure.reason;
      return primary;
    },
    { poll: true, empty: seriesEmpty, enabled },
  );
  const block = useQuotedSeries(result.block, symbol, interval, adjust);
  return { ...result, block };
}
const NO_OVERLAYS: readonly StockChartOverlay[] = [];
/** 每份行情数据接口一份共享缓存：页面上所有图的叠加品种共用（见 createOverlaySeriesCache）。 */
const overlayCaches = new WeakMap<object, OverlaySeriesCache>();
/** 共享请求不跟任何一张图的取消走，传给数据接口的是一个永不取消的信号。 */
const SHARED_SIGNAL = new AbortController().signal;
/** 叠加品种往前补页的上限：与主图同步翻页，单次最多补这么多页，避免主图翻得很远时一次请求太多。 */
const OVERLAY_EARLIER_PAGES = 20;
/**
 * 叠加对比品种的序列，与主图同周期、同复权（分时不看复权）。K 线往前补到主图已加载的最早一根，
 * 轮询与主图翻页时只取最新一页并进已加载的；单日分时取当日分时与昨收，多日分时多取一日，让图表用它自己的前一日收盘作基准。
 * 最新一根与主图一样：并进本页唯一一条行情推送（多订阅这几个代码），推送到了就改最后一根；北交所没有推送，靠轮询。
 * 请求与往前补的历史经共享缓存：多张图叠加同一批品种（六宫格、四周期格）时同一请求只发一次。
 * 单个品种失败只让它不画，不影响其他品种和主图。
 */
export function useOverlaySeries(
  items: readonly { symbol: string; name: string; hidden?: boolean | undefined }[],
  interval: StockInterval,
  days: number,
  earliest: number | undefined,
  enabled: boolean,
): readonly StockChartOverlay[] {
  const { data, runtime } = useEnvironment(),
    adjust = useRuntimeSelector((state) => state.candleAdjust),
    owner = `${interval}:${days}:${interval === "intraday" ? "" : adjust}`,
    [quoteOwner] = useState(() => ({})),
    ownership = useOwnership(),
    earliestRef = useRef(earliest),
    symbols = items.map((item) => item.symbol);
  useLayoutEffect(() => {
    earliestRef.current = earliest;
  });
  async function loadOne(symbol: string, signal: AbortSignal): Promise<Pick<StockChartOverlay, "series" | "previousClose"> | null> {
    let cache = overlayCaches.get(data);
    if (!cache) overlayCaches.set(data, (cache = createOverlaySeriesCache()));
    // 键带账户与连接代际：换账户或重连后不复用旧的在途请求与历史。
    const prefix = `${ownership.account}|${ownership.generation}|${symbol}`;
    if (interval === "intraday" && days > 1) {
      const series = await cache.once(
        `${prefix}|intraday|${days + 1}`,
        () => data.loadMultiDayIntradaySeries(symbol, days + 1, SHARED_SIGNAL),
        signal,
      );
      return series ? { series } : null;
    }
    if (interval === "intraday")
      return cache.once(
        `${prefix}|intraday|1`,
        async () => {
          const [series, info] = await Promise.all([
            data.loadStockSeries(symbol, interval, SHARED_SIGNAL),
            data.loadSecurityInfo(symbol, SHARED_SIGNAL),
          ]);
          return series
            ? { series, previousClose: info ? intradayReferenceClose(info.close, info.change, info.prev_close) : null }
            : null;
        },
        signal,
      );
    const key = `${prefix}|${interval}|${adjust}`;
    const latest = await cache.once(
      `${key}|latest`,
      () => data.loadStockSeries(symbol, interval, SHARED_SIGNAL, { limit: 500, adjust }),
      signal,
    );
    if (latest?.kind !== "candlesticks") return null;
    let candles = cache.merge(key, latest.candles);
    const until = earliestRef.current;
    for (let page = 0; until !== undefined && page < OVERLAY_EARLIER_PAGES; page++) {
      const oldest = candles[0];
      if (!oldest || oldest.openTimeMillis <= until) break;
      const earlier = await cache.once(
        `${key}|before|${oldest.openTimeMillis}`,
        () => data.loadCandlestickPage(symbol, interval, { adjust, untilTsMillis: oldest.openTimeMillis - 1 }, SHARED_SIGNAL),
        signal,
      );
      candles = cache.merge(key, earlier.candles);
      if (earlier.ended || candles[0]!.openTimeMillis >= oldest.openTimeMillis) break;
    }
    return { series: { kind: "candlesticks", candles } };
  }
  const result = useBlock<Record<string, Pick<StockChartOverlay, "series" | "previousClose"> | null>>(
    `overlays:${symbols.join(",")}:${owner}`,
    async (signal) => {
      const entries = await Promise.all(
        symbols.map(async (symbol) => {
          try {
            return [symbol, await loadOne(symbol, signal)] as const;
          } catch (error) {
            signal.throwIfAborted();
            return [symbol, null] as const;
          }
        }),
      );
      return Object.fromEntries(entries);
    },
    { enabled: enabled && symbols.length > 0, poll: true, pollOnError: true },
  );
  // 主图往前翻出更早的 K 线后，叠加品种在后台补到同一处，不切加载态。
  useEffect(() => {
    if (interval !== "intraday" && earliest !== undefined) result.refresh();
  }, [earliest]);
  const quoteKey = enabled ? symbols.join(",") : "";
  useEffect(() => {
    runtime.setMarketSymbols(quoteKey ? quoteKey.split(",") : [], quoteOwner);
  }, [runtime, quoteKey, quoteOwner]);
  useEffect(() => () => runtime.setMarketSymbols([], quoteOwner), [runtime, quoteOwner]);
  const quotes = useRuntimeSelector(
    (state) => Object.fromEntries(symbols.map((symbol) => [symbol, state.quotes[symbol]])),
    shallowEqual,
  );
  const loadedSeries = result.block.data;
  return useMemo(
    () =>
      !enabled || !loadedSeries
        ? NO_OVERLAYS
        : items.flatMap((item) => {
            // 没取到的品种按隐藏占位：颜色按位置取，不能让后面的品种挪色。
            const loaded = loadedSeries[item.symbol],
              quote = quotes[item.symbol];
            const entry: Pick<StockChartOverlay, "series" | "previousClose"> = loaded
              ? quote
                ? { ...loaded, series: applyQuoteToSeries(loaded.series, interval, quote, adjust) }
                : loaded
              : { series: interval === "intraday" ? { kind: "intraday", points: [] } : { kind: "candlesticks", candles: [] } };
            return [{ key: item.symbol, name: item.name, hidden: item.hidden || !loaded, ...entry }];
          }),
    [enabled, loadedSeries, items, quotes, interval, adjust],
  );
}
/**
 * 分时副图的量比基准与指标分钟 K，失败只让相关副图缺值，不阻断主图。多日分时（sessionDay 非空）前面的日子盘中不会再变：
 * 轮询只取最新一日的指标分钟 K 并进来、量比基准沿用；最新一日换了日期（跨夜开着）时窗口整体后移，两者都重拉一次。
 */
export function useIntradaySources(
  symbol: string,
  days: number,
  sessionDay: string | null,
  baseDays: number,
  needsBase: boolean,
  needsCandles: boolean,
) {
  const { data } = useEnvironment(),
    rolled = useRef(false);
  const base = useBlock(
    `volume-base:${symbol}:${days}`,
    (signal) => data.loadIntradayVolumeBase(symbol, days + baseDays, signal),
    { enabled: needsBase, poll: days === 1 },
  );
  const candles = useBlock(
    `indicator-candles:${symbol}:${days}`,
    async (signal, background): Promise<StockCandlestick[]> => {
      if (!background || days === 1 || rolled.current) {
        rolled.current = false;
        return data.loadIntradayIndicatorCandles(symbol, days, signal);
      }
      const latest = await data.loadIntradayIndicatorCandles(symbol, 1, signal);
      return mergeCandlesticks(candles.block.data ?? [], latest);
    },
    { enabled: needsCandles, poll: true },
  );
  const previousDay = useRef(sessionDay);
  useEffect(() => {
    const previous = previousDay.current;
    previousDay.current = sessionDay;
    if (previous === null || sessionDay === null || previous === sessionDay)
      return;
    rolled.current = true;
    base.refresh();
    candles.refresh();
  }, [sessionDay]);
  return { base, candles };
}
/**
 * 详情标签的 K 线：按页拉上游历史，图上显示整段聚合后的结果。前台加载（切标的、周期或重试）从头开始，
 * 轮询只接尾部，loadEarlier 补头部。缩放窗口的清除见 createCandlePager。
 */
export function usePagedCandles(
  symbol: string,
  interval: StockInterval,
  enabled: boolean,
  zoomed: boolean,
  drawingStart?: number,
) {
  const { data, ui } = useEnvironment(),
    state = useOwnership(),
    adjust = useRuntimeSelector((value) => value.candleAdjust),
    latestAdjust = useRef(adjust),
    [loadingEarlier, setLoadingEarlier] = useState(false);
  useLayoutEffect(() => {
    latestAdjust.current = adjust;
  });
  const [pager] = useState(() =>
    createCandlePager({
      loadPage: (pageSymbol, pageInterval, untilTsMillis, signal) =>
        data.loadCandlestickPage(
          pageSymbol,
          pageInterval,
          { adjust: latestAdjust.current, untilTsMillis },
          signal,
        ),
      onLoadingChange: setLoadingEarlier,
      dropZoom(pageSymbol, pageInterval) {
        // 换主体时详情状态已整体清空，不为旧标的补一条默认状态。
        if (!ui.getSnapshot().details[pageSymbol]) return;
        ui.updateDetail(pageSymbol, (value) => {
          const zooms = { ...value.zooms };
          delete zooms[pageInterval];
          return { ...value, zooms };
        });
      },
    }),
  );
  const result = useBlock<StockSeries>(
    `paged:${symbol}:${interval}:${adjust}`,
    async (signal, background) => {
      if (interval === "intraday") return null;
      if (!background) pager.reset();
      const page = await data.loadCandlestickPage(symbol, interval, { adjust }, signal);
      // 块只丢弃被取代请求的返回值；被取代的页也不能并进历史。
      signal.throwIfAborted();
      return pager.applyLatest(symbol, page, interval, background);
    },
    { poll: true, empty: seriesEmpty, enabled },
  );
  // 卸载、换标的、周期、复权或主体都作废翻出来的历史与在途翻页。
  useEffect(
    () => () => pager.reset(),
    [pager, symbol, interval, adjust, enabled, state.account, state.generation],
  );
  const block = useQuotedSeries(result.block, symbol, interval, adjust);
  /** 往前翻一页；返回是否并入了更早的 K 线（在途、到头、失败或没启用时为 false）。 */
  const loadEarlier = async (): Promise<boolean> => {
    if (!enabled || interval === "intraday" || result.block.status !== "ready")
      return false;
    const series = await pager.loadEarlier(symbol, interval, zoomed);
    if (series) result.update(series);
    return !!series;
  };
  const drawingPages = useRef(0);
  // 补页失败进入退避后没有别的依赖会变（轮询只刷新尾部），到期时靠它把下面的 effect 再触发一次。
  const [drawingRetry, setDrawingRetry] = useState(0);
  useEffect(() => { drawingPages.current = 0; }, [symbol, interval, adjust, enabled, state.generation]);
  const oldest = result.block.data?.kind === "candlesticks"
    ? result.block.data.candles[0]?.openTimeMillis : undefined;
  useEffect(() => {
    if (!enabled || drawingStart === undefined || oldest === undefined ||
        drawingStart >= oldest || loadingEarlier || drawingPages.current >= 10 ||
        interval === "intraday" || result.block.status !== "ready") return;
    // 复用分页器的到头、退避和取消逻辑；只对详情页尚未覆盖的长周期锚点自动补页。
    let timer: ReturnType<typeof setTimeout> | undefined, cancelled = false;
    void pager.loadEarlier(symbol, interval, zoomed).then(series => {
      if (series) {
        drawingPages.current++;
        result.update(series);
        return;
      }
      const wait = pager.retryIn();
      if (!cancelled && wait > 0) timer = setTimeout(() => setDrawingRetry(value => value + 1), wait);
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, symbol, interval, adjust, oldest, drawingStart, loadingEarlier, result.block.status, drawingRetry]);
  return { block, retry: result.retry, loadEarlier, loadingEarlier };
}
/** 当前挂载节点的尺寸，不全局保存观察器；StrictMode 重放与离页都成对 disconnect。 */
export function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null),
    [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setSize((value) =>
        value.width === width && value.height === height
          ? value
          : { width, height },
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  return { ref, ...size };
}
