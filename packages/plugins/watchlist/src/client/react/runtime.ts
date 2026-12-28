import {
  HOME_MARKET,
  MARKETS,
  marketClock,
  parseMarketSymbol,
  tradingMinuteOf,
  type MarketDefinition,
  type MarketId,
  type MarketTradingStatus,
  type SecurityCapabilities,
  type StockCandleAdjust,
  type StockSeries,
  type StockTradingStatus,
} from "@ftai/market-data";
import type {
  StockChartDrawingMagnet,
  StockChartEngine,
  StockChartPriceScaleMode,
  StockChartStyle,
  StockChartIndicator,
} from "@ftai/plugin-sdk/app";
import { track } from "@ftai/plugin-sdk-internal/app";
import {
  applyQuoteToSeries,
  applyQuoteToWatchlistItem,
  type RealtimeQuote,
} from "../lib/realtime-quote.ts";
import {
  reorderWatchlistGroup,
  normalizeWatchlistGroups,
  watchlistGroupItems,
  type WatchlistGroup,
} from "../lib/watchlist-groups.ts";
import { DEFAULT_MA_INDICATORS } from "../lib/chart-selection.ts";
import {
  MINI_INDEX_DEFAULT,
  normalizeStoredMiniIndices,
} from "../lib/mini-index-bar.ts";
import {
  nextWatchlistSort,
  normalizeWatchlistSort,
  sortWatchlistItems,
  type WatchlistLocale,
  type WatchlistSort,
  type WatchlistSortKey,
} from "../lib/watchlist-sort.ts";
import {
  defaultListColumnConfig,
  hasCustomListColumns,
  normalizeListColumnConfig,
  type ListColumnConfig,
} from "../lib/list-columns.ts";
import {
  WatchlistError,
  type SecuritySearchItem,
  type WatchlistItem,
} from "../services/watchlist-api.ts";

export type ChartKey = "twoDay" | "weeklyDailyKline";
export type ChartCell =
  | { status: "loading" | "empty" | "error" }
  | { status: "ready"; series: StockSeries };
export type RowCharts = Record<ChartKey, ChartCell>;
export interface WatchlistPorts {
  /** `markets` 之外的自选不返回。 */
  list(markets: readonly MarketId[], signal: AbortSignal): Promise<WatchlistItem[]>;
  add(symbol: string, signal: AbortSignal): Promise<void>;
  remove(symbol: string, signal: AbortSignal): Promise<void>;
  search(query: string, markets: readonly MarketId[], signal: AbortSignal): Promise<SecuritySearchItem[]>;
  /** 列表行缺名称时补一次名称。 */
  resolveName?(symbol: string, signal: AbortSignal): Promise<string | null | undefined>;
  /**
   * background：交易时段的后台刷新（只为更新已展示的小图）；首次加载、手动刷新与重试为 false。
   * capabilities：这一行有哪些数据，没有的图不请求、给 null。
   */
  series(
    symbol: string,
    signal: AbortSignal,
    background: boolean,
    capabilities: SecurityCapabilities | undefined,
  ): Promise<Record<ChartKey, PromiseSettledResult<StockSeries | null>>>;
  /** 某个市场的交易状态（服务端按交易日历给出）。 */
  status(market: MarketId, signal: AbortSignal): Promise<MarketTradingStatus>;
  quotes(
    symbols: string[],
    handler: (quotes: RealtimeQuote[]) => void,
  ): () => void;
  /** 实时行情覆盖的交易所（大写短后缀）；未登录或拿不到行情源时为空。 */
  realtimeExchanges(): Promise<string[]>;
  hidden(): boolean;
  /** 插件偏好：读写失败由端口记日志并按缺省处理，这里不感知。 */
  preferences: {
    get(key: string, fallback: unknown): Promise<unknown>;
    set(key: string, value: unknown): void;
  };
}
export interface WatchlistState {
  account: string | null;
  /** 开放的市场：搜索与自选只含这些，由界面按远程开关设置（见 setMarkets）。 */
  markets: readonly MarketId[];
  connected: boolean;
  generation: number;
  pollTick: number;
  items: readonly WatchlistItem[];
  /** 本机分组；选中哪个分组只存于本次运行，null 即「全部」。 */
  groups: readonly WatchlistGroup[];
  activeGroupId: string | null;
  activeGroup: WatchlistGroup | null;
  /** 当前主体的本机置顶偏好，未设置的标的沿用列表返回值。 */
  pins: Record<string, boolean>;
  pinsReady: boolean;
  /** 表头排序只改显示顺序，不动服务端顺序。 */
  sort: WatchlistSort | null;
  /** 名称排序使用当前应用语言；不持久化，随语言切换即时重排。 */
  locale: WatchlistLocale;
  /** 自选列表的列可见性、顺序与手动宽度，按设备保存。 */
  columnConfig: ListColumnConfig | null;
  /** 小窗自己的排序，与主窗口互不影响（偏好，重启保留）；只有现价、涨跌幅两列可排。 */
  miniSort: WatchlistSort | null;
  /** K 线复权口径，全局一份：自选页各处的 K 线、指标请求与 header 都跟随它。 */
  candleAdjust: StockCandleAdjust;
  /** 小窗底部指数条的 3 只指数，全局一份（偏好）。 */
  miniIndices: readonly string[];
  /** 详情 K 线用哪个图表库画，全局一份（偏好）；分时与其他图不受影响。 */
  chartEngine: StockChartEngine;
  /** TradingView 基座的主图画法与价格轴模式，全局一份（偏好）。 */
  chartStyle: StockChartStyle;
  priceScaleMode: StockChartPriceScaleMode;
  drawingMagnet: StockChartDrawingMagnet;
  drawingsHidden: boolean;
  /** 五档盘口挂单列显示挂单量（手）还是挂单金额（元），全局一份（偏好）：详情、底部面板、行情分栏同一口径。 */
  depthMeasure: DepthMeasure;
  /**
   * 均线设置里勾选的 MA 周期，全局一份（偏好）：详情与主分栏的 MA 叠加画这几条，精简布局不跟随。
   * 这里只存读回的原值，按可选周期过滤、排序在 useMaIndicators 里做（可选周期由应用给出，运行时不加载界面）。
   */
  maIndicators: readonly StockChartIndicator[];
  /** 当前分组的条目（组内按加入顺序）：六宫格按它翻页。 */
  visibleItems: readonly WatchlistItem[];
  /** 再按表头排序后的显示顺序：列表、多栏与键盘选择按它走。 */
  sortedItems: readonly WatchlistItem[];
  activeSymbol: string | null;
  loading: boolean;
  loaded: boolean;
  error: WatchlistError["kind"] | null;
  watched: ReadonlySet<string>;
  pending: ReadonlySet<string>;
  quotes: Readonly<Record<string, RealtimeQuote>>;
  charts: Readonly<Record<string, RowCharts>>;
  /** 各市场的交易状态：只取自选、详情与市场页用到的市场，取不到的没有这一项。用 {@link marketStatusOf} 按代码读。 */
  marketStatuses: Readonly<Partial<Record<MarketId, MarketTradingStatus>>>;
  /** 客户端最后一次成功同步行情的本地时间戳（毫秒）；切换主体时清空，离页返回保留至下次同步覆盖。 */
  lastSyncedAt: number | null;
  /** 手动触发的刷新是否仍在进行中。 */
  refreshing: boolean;
  /** 最近一次后台或手动同步是否失败，成功同步后自动清除。 */
  syncFailed: boolean;
  /** 当前订阅集合里是否存在支持实时推送的沪深标的（结合是否登录决定展示实时推送还是定时更新）。 */
  hasRealtimeSymbols: boolean;
  query: string;
  results: readonly SecuritySearchItem[];
  searching: boolean;
  searchFailed: boolean;
}
const chartKeys: ChartKey[] = ["twoDay", "weeklyDailyKline"];
const chartInterval = { twoDay: "intraday", weeklyDailyKline: "1d" } as const;
const emptyCharts = (): RowCharts => ({
  twoDay: { status: "loading" },
  weeklyDailyKline: { status: "loading" },
});
/** 批量删除同时在途的单只删除请求数上限（产品约束，见需求文档）。 */
export const REMOVE_CONCURRENCY = 4;
const SORT_PREFERENCE = "sort";
const GROUPS_PREFERENCE = "groups";
const CANDLE_ADJUST_PREFERENCE = "candleAdjust";
const CHART_ENGINE_PREFERENCE = "chartEngine";
const CHART_STYLE_PREFERENCE = "chartStyle";
const PRICE_SCALE_MODE_PREFERENCE = "priceScaleMode";
const MINI_INDICES_PREFERENCE = "miniIndices";
const MINI_SORT_PREFERENCE = "miniSort";
const DEPTH_MEASURE_PREFERENCE = "depthMeasure";
const MA_INDICATORS_PREFERENCE = "maIndicators";
export type DepthMeasure = "amount" | "volume";
const COLUMN_CONFIG_PREFERENCE = "columns";
const DRAWING_MAGNET_PREFERENCE = "drawingMagnet";
/** 小窗表头里能排序的列。 */
export const MINI_SORT_KEYS: readonly WatchlistSortKey[] = ["close", "change_rate"];
export const CANDLE_ADJUSTS: readonly StockCandleAdjust[] = [
  "None",
  "Forward",
  "Backward",
];
/**
 * 复权选择是否开放。指标在本地按已加载的 K 线算，与 K 线同一口径；画线按口径换算（drawing-adjust.ts）。
 * 关掉时选择器全部隐藏，也不读回已存的偏好，K 线一律按前复权请求。
 */
export const CANDLE_ADJUST_SELECTABLE: boolean = true;
/** 详情 K 线可选的图表库；缺省 ECharts（产品约束，见需求文档）。 */
export const CHART_ENGINES: readonly StockChartEngine[] = [
  "echarts",
  "klinecharts",
  "lightweightCharts",
];
export function isChartEngine(value: unknown): value is StockChartEngine {
  return CHART_ENGINES.some((engine) => engine === value);
}
/** TradingView 基座可选的主图画法，顺序即菜单顺序；缺省实心 K 线（产品约束，见需求文档）。 */
export const CHART_STYLES: readonly StockChartStyle[] = [
  "candles",
  "hollowCandles",
  "bars",
  "line",
  "area",
  "baseline",
];
export function isChartStyle(value: unknown): value is StockChartStyle {
  return CHART_STYLES.some((style) => style === value);
}
function isPriceScaleMode(value: unknown): value is StockChartPriceScaleMode {
  return value === "normal" || value === "percentage" || value === "logarithmic";
}
function isDrawingMagnet(value: unknown): value is StockChartDrawingMagnet {
  return value === "off" || value === "weak" || value === "strong";
}

/**
 * 显示列表由条目、分组与排序推出。当前选中不在显示列表里时（删自选、切分组、移出分组）
 * 选中它原来显示位置上的相邻项，因此按排序后的旧顺序定位。
 */
function withDisplayedItems(
  next: WatchlistState,
  previous: WatchlistState,
): WatchlistState {
  const activeGroup =
    next.groups.find((group) => group.id === next.activeGroupId) ?? null;
  const visibleItems = activeGroup
    ? watchlistGroupItems(next.items, activeGroup)
    : next.items;
  // 实时报价逐项替换 items，这里随之重算，行情刷新即按新值重排。
  const sortedItems = sortWatchlistItems(visibleItems, next.sort, next.locale, next.pins);
  const displayed = sortedItems.some(
    (item) => item.symbol === next.activeSymbol,
  );
  const previousIndex = previous.sortedItems.findIndex(
    (item) => item.symbol === next.activeSymbol,
  );
  return {
    ...next,
    activeGroup,
    visibleItems,
    sortedItems,
    activeSymbol: displayed
      ? next.activeSymbol
      : sortedItems[Math.min(Math.max(previousIndex, 0), sortedItems.length - 1)]
          ?.symbol ?? null,
  };
}

/** 每次插件激活独立持有请求与快照；主体、连接和页面寿命共同限定所有异步写回。 */
/** 已登记的市场，按注册表顺序。 */
const REGISTERED_MARKETS: readonly MarketDefinition[] = Object.values(MARKETS);

/**
 * 一组代码涉及的市场，按注册表顺序。没有可识别的代码（自选为空、市场页未打开）时取本土市场，
 * 标题栏的交易状态照常显示。
 */
export function marketsOf(symbols: Iterable<string>): MarketDefinition[] {
  const ids = new Set<MarketId>();
  for (const symbol of symbols) {
    const parsed = parseMarketSymbol(symbol);
    if (parsed) ids.add(parsed.market.id);
  }
  const markets = REGISTERED_MARKETS.filter((market) => ids.has(market.id));
  return markets.length > 0 ? markets : [HOME_MARKET];
}

/** 代码所属市场的交易状态；代码不属于已登记市场、状态还没取到或这个市场没有状态时为 null。 */
export function marketStatusOf(
  state: Pick<WatchlistState, "marketStatuses">,
  symbol: string | null | undefined,
): StockTradingStatus | null {
  const market = symbol ? parseMarketSymbol(symbol)?.market : undefined;
  const status = market ? state.marketStatuses[market.id] : undefined;
  return status === undefined || status === "untracked" ? null : status;
}

/**
 * 标题栏同步状态用的交易状态：自选列表涉及的第一个市场，有 A 股就显示 A 股的。
 */
export function listMarketStatus(
  state: Pick<WatchlistState, "marketStatuses" | "items">,
): MarketTradingStatus | null {
  return state.marketStatuses[marketsOf(state.items.map((item) => item.symbol))[0]!.id] ?? null;
}

/**
 * 小图拉取时数据能覆盖到的时段：交易日取 tradingMinuteOf 的分钟 K（两段之间记前一段收盘、收盘后记末段收盘），
 * 周末与交易状态为全天休市的日子（节假日）没有交易、按自然日记；状态没取到时只按工作日判断。
 * 代码不属于已登记市场时为 -1（不会有图要补拉）。
 */
function currentMinute(market: MarketDefinition | undefined, status: MarketTradingStatus | undefined): number {
  if (!market) return -1;
  const minute = tradingMinuteOf(market, Date.now());
  return status !== "closed_all_day" && market.weekdays.includes(marketClock(market, minute.dayStartMillis).weekday)
    ? minute.closeTimeMillis
    : minute.dayStartMillis;
}

export function createWatchlist(ports: WatchlistPorts) {
  let state: WatchlistState = {
    account: null,
    markets: [HOME_MARKET.id],
    connected: false,
    generation: 0,
    pollTick: 0,
    items: [],
    groups: [],
    activeGroupId: null,
    activeGroup: null,
    pins: {},
    pinsReady: false,
    sort: null,
    locale: "zh-CN",
    columnConfig: null,
    miniSort: null,
    candleAdjust: "Forward",
    miniIndices: MINI_INDEX_DEFAULT,
    chartEngine: "echarts",
    chartStyle: "candles",
    priceScaleMode: "normal",
    drawingMagnet: "weak",
    drawingsHidden: false,
    // 默认金额（改为可切换前的行为），切换后按偏好记住。
    depthMeasure: "amount",
    maIndicators: DEFAULT_MA_INDICATORS,
    visibleItems: [],
    sortedItems: [],
    activeSymbol: null,
    loading: false,
    loaded: false,
    error: null,
    watched: new Set(),
    pending: new Set(),
    quotes: {},
    charts: {},
    marketStatuses: {},
    lastSyncedAt: null,
    refreshing: false,
    syncFailed: false,
    hasRealtimeSymbols: false,
    query: "",
    results: [],
    searching: false,
    searchFailed: false,
  };
  // 在用的数量（自选页、小窗盯盘各算一个）：0→1 时开始加载、轮询与行情订阅，1→0 时停下，中间增减不动。
  let disposed = false,
    users = 0,
    connected = false,
    epoch = 0;
  // 置顶读取只随主体切换失效，断线或隐藏页面引起的 epoch 变化不影响它。
  let accountGeneration = 0;
  let listRequest: AbortController | undefined,
    searchRequest: AbortController | undefined;
  const writes = new Map<string, AbortController>(),
    chartRequests = new Map<string, AbortController>();
  let pollRequest: AbortController | undefined,
    refreshRequest: AbortController | undefined,
    pollTimer: ReturnType<typeof setTimeout> | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined,
    stopQuotes = () => {},
    quoteKey = "";
  // listStale：后台读取失败、列表可能缺了已确认的写入（加自选只靠刷新拿回新行）。
  // 休市时轮询不刷新列表，靠这个标记补拉一次，成功即清。
  // smallCharts：当前布局要不要列表小图（自选页按预设设置）；listShown：自选页是否挂着（show 期间）。
  // 两者都满足才新拉小图：只开着小窗时不为整张自选拉小图，已缓存的留着，回到自选页直接显示。
  // liveMarkets：上一轮轮询时在刷新的市场，收盘后靠它再刷一轮收尾。
  let liveMarkets: ReadonlySet<MarketId> = new Set(),
    listStale = false,
    smallCharts = true,
    listShown = false,
    quoteRevision = 0;
  let detailSymbol: string | null = null;
  // 市场页、小窗等各自要实时推送的代码，按使用者分开登记、取并集订阅：只在它们挂载时有值，
  // 免得常驻标签让每次进自选都多订一批代码；一方撤掉只去掉自己的，不覆盖别人的。
  const marketSymbolOwners = new Map<object, readonly string[]>();
  let marketSymbols: readonly string[] = [];
  let visibleSymbols: () => string[] = () => [];
  // 每行小图拉取时数据能覆盖到的时段（见 currentMinute，按该行所属市场）。小图跨离页缓存，非盘中轮询不重拉；
  // 离页或窗口隐藏期间错过了交易时段的行，靠它在下一轮轮询认出来补拉。
  const chartMinutes = new Map<string, number>();
  const symbolMinute = (symbol: string) => {
    const market = parseMarketSymbol(symbol)?.market;
    return currentMinute(market, market && state.marketStatuses[market.id]);
  };
  // 补到的名称本次运行内沿用：列表接口一直不给名称的标的（如美股），否则每轮刷新都要逐只再问一次。
  const resolvedNames = new Map<string, string>();
  const listeners = new Set<() => void>();
  // 偏好异步读回：读回前用户已点过表头或改过分组时以用户的为准。
  let sortTouched = false,
    columnConfigTouched = false,
    groupsTouched = false,
    candleAdjustTouched = false,
    chartEngineTouched = false,
    chartStyleTouched = false,
    priceScaleModeTouched = false,
    drawingMagnetTouched = false,
    miniIndicesTouched = false,
    miniSortTouched = false,
    depthMeasureTouched = false,
    maIndicatorsTouched = false;
  const publish = (patch: Partial<WatchlistState>) => {
    if (disposed) return;
    const next = { ...state, ...patch };
    state =
      next.items !== state.items ||
      next.groups !== state.groups ||
      next.activeGroupId !== state.activeGroupId ||
      next.pins !== state.pins ||
      next.sort !== state.sort ||
      next.locale !== state.locale
        ? withDisplayedItems(next, state)
        : next;
    for (const listener of listeners) listener();
  };
  // 列与排序共用一次发布，避免恢复隐藏列时短暂按不可见的列排序。
  function saveListSettings(columnConfig: ListColumnConfig, sort: WatchlistSort | null) {
    columnConfigTouched = sortTouched = true;
    publish({ columnConfig, sort });
    ports.preferences.set(COLUMN_CONFIG_PREFERENCE, columnConfig);
    ports.preferences.set(SORT_PREFERENCE, sort);
  }
  const canRun = () =>
    !disposed && users > 0 && connected && state.account !== null;
  const valid = (generation: number, signal: AbortSignal) =>
    canRun() && generation === epoch && !signal.aborted;
  const errorKind = (error: unknown) =>
    error instanceof WatchlistError ? error.kind : ("unavailable" as const);
  function cancelReads() {
    listRequest?.abort();
    listRequest = undefined;
    searchRequest?.abort();
    searchRequest = undefined;
    clearTimeout(searchTimer);
    for (const request of chartRequests.values()) request.abort();
    chartRequests.clear();
  }
  /** 只留每格都已有结果（有图或空）的小图行：加载中被中止的、出错的不进缓存，下次进来照常重拉。 */
  function settledCharts() {
    return Object.fromEntries(
      Object.entries(state.charts).filter(([, row]) =>
        chartKeys.every(
          (key) => row[key].status === "ready" || row[key].status === "empty",
        ),
      ),
    );
  }
  function stop() {
    // 先作废代际，再清资源：忽略 abort 的远端与已排队回调同样不能写回。
    epoch++;
    cancelReads();
    for (const request of writes.values()) request.abort();
    writes.clear();
    stopQuotes();
    stopQuotes = () => {};
    quoteKey = "";
    pollRequest?.abort();
    pollRequest = undefined;
    refreshRequest?.abort();
    refreshRequest = undefined;
    clearTimeout(pollTimer);
    liveMarkets = new Set();
    listStale = false;
    // 报价与已完成的小图保留到换主体（setAccount 清空）或插件停用：离开自选页再回来先显示上次的值，
    // 由后台读取、报价流与轮询刷新，不整表冷启动、不重拉小图。旧报价只会被更新的行情覆盖（按时间取新）。
    publish({
      connected,
      generation: epoch,
      pending: new Set(),
      loading: false,
      refreshing: false,
      hasRealtimeSymbols: false,
      searching: false,
      results: [],
      searchFailed: false,
      charts: settledCharts(),
      marketStatuses: {},
    });
  }
  function select(symbol: string) {
    // 撤销后 publish 不再生效，埋点也不能照发；重复点同一行不发布也不上报，symbol.select 只记真实切换。
    if (
      !disposed &&
      state.activeSymbol !== symbol &&
      state.items.some((item) => item.symbol === symbol)
    ) {
      publish({ activeSymbol: symbol });
      track("watchlist", "symbol.select", { symbol });
    }
  }
  function usableName(name: string | null | undefined): name is string {
    return typeof name === "string" && name.trim().length > 0;
  }
  function mergeItems(items: readonly WatchlistItem[]) {
    const unique = [
      ...new Map(items.map((item) => [item.symbol, item])).values(),
    ];
    publish({
      items: unique.map((item) => {
        const normalized = usableName(item.name) ? item : { ...item, name: null };
        return state.quotes[item.symbol]
          ? applyQuoteToWatchlistItem(normalized, state.quotes[item.symbol]!)
          : normalized;
      }),
    });
  }
  async function resolveMissingNames(
    items: readonly WatchlistItem[],
    signal: AbortSignal,
    generation: number,
  ): Promise<WatchlistItem[]> {
    if (!valid(generation, signal)) return [...items];
    const missing = items.filter(
      (item) => !usableName(item.name) && !resolvedNames.has(item.symbol),
    );
    const resolved = await Promise.all(
      missing.map(async (item) => {
        try {
          return [
            item.symbol,
            await ports.resolveName?.(item.symbol, signal),
          ] as const;
        } catch {
          return null;
        }
      }),
    );
    if (!valid(generation, signal)) return [...items];
    for (const entry of resolved) {
      if (entry && usableName(entry[1])) resolvedNames.set(entry[0], entry[1]);
    }
    return items.map((item) =>
      usableName(item.name)
        ? item
        : { ...item, name: resolvedNames.get(item.symbol) ?? null },
    );
  }
  function saveGroups(
    groups: WatchlistGroup[],
    patch: Partial<WatchlistState> = {},
  ) {
    groupsTouched = true;
    publish({ ...patch, groups });
    ports.preferences.set(GROUPS_PREFERENCE, groups);
  }
  /**
   * 加入时追加到组尾（组内按加入顺序显示），一只股票可在多个分组。ids 里的分组一起改、只存一次偏好；
   * 已删掉的分组 id 直接忽略（迟到的写入可能带着刚删的分组）。
   */
  function setMembers(
    ids: ReadonlySet<string>,
    symbols: readonly string[],
    member: boolean,
  ) {
    saveGroups(
      state.groups.map((group) => {
        if (!ids.has(group.id)) return group;
        const next = member
          ? [...new Set([...group.symbols, ...symbols])]
          : group.symbols.filter((value) => !symbols.includes(value));
        // 加入只会变长、移出只会变短，长度不变就是没改，保留原对象。
        return next.length === group.symbols.length
          ? group
          : { ...group, symbols: next };
      }),
    );
  }
  function setGroupMember(id: string, symbol: string, member: boolean) {
    setMembers(new Set([id]), [symbol], member);
  }
  /** 批量删分组：一次存偏好；只删分组不动自选，删掉的含当前分组时回到「全部」。 */
  function deleteGroups(ids: readonly string[]) {
    const gone = new Set(ids);
    saveGroups(
      state.groups.filter((group) => !gone.has(group.id)),
      state.activeGroupId !== null && gone.has(state.activeGroupId)
        ? { activeGroupId: null }
        : {},
    );
  }
  // 从自选删掉后也移出各组：否则日后重新加自选，它会悄悄回到旧分组。
  function forgetGroupMember(symbol: string) {
    if (state.groups.some((group) => group.symbols.includes(symbol)))
      saveGroups(
        state.groups.map((group) => ({
          ...group,
          symbols: group.symbols.filter((value) => value !== symbol),
        })),
      );
  }
  /**
   * 一批报价只替换真正换了报价的代码：没换的行、小图行与 items 数组都保留原引用，界面按引用跳过重渲染。
   * 一只都没收下（全是旧批次或无关代码）时不发布。
   */
  function applyQuotes(quotes: readonly RealtimeQuote[]) {
    if (!canRun()) return;
    const allowed = new Set([
      ...state.items.map((item) => item.symbol),
      ...(detailSymbol ? [detailSymbol] : []),
      ...marketSymbols,
    ]);
    const accepted = new Map<string, RealtimeQuote>();
    for (const quote of quotes) {
      const current = accepted.get(quote.symbol) ?? state.quotes[quote.symbol];
      if (
        allowed.has(quote.symbol) &&
        (!current || current.timeMillis <= quote.timeMillis)
      )
        accepted.set(quote.symbol, quote);
    }
    if (!accepted.size) return;
    const next = { ...state.quotes, ...Object.fromEntries(accepted) };
    let charts = state.charts;
    for (const [symbol, quote] of accepted) {
      const row = state.charts[symbol];
      if (!row) continue;
      const changed = { ...row };
      for (const key of chartKeys) {
        const cell = row[key];
        if (cell.status === "ready")
          changed[key] = {
            status: "ready",
            series: applyQuoteToSeries(cell.series, chartInterval[key], quote),
          };
      }
      if (charts === state.charts) charts = { ...state.charts };
      (charts as Record<string, RowCharts>)[symbol] = changed;
    }
    let itemsChanged = false;
    const items = state.items.map((item) => {
      const quote = accepted.get(item.symbol);
      const value = quote ? applyQuoteToWatchlistItem(item, quote) : item;
      if (value !== item) itemsChanged = true;
      return value;
    });
    publish({
      quotes: next,
      charts,
      lastSyncedAt: Date.now(),
      syncFailed: false,
      // items 换引用会重算分组与排序后的显示列表，只在有行真的变了时才换。
      ...(itemsChanged ? { items } : {}),
    });
  }
  /** 自选、详情与市场页用到的全部代码（去重）。 */
  function watchedSymbols(): string[] {
    return [
      ...new Set([
        ...state.items.map((item) => item.symbol),
        ...(detailSymbol ? [detailSymbol] : []),
        ...marketSymbols,
      ]),
    ];
  }
  /**
   * 订阅本页唯一一条报价流。只交已登记市场、格式正确的代码；哪些交易所有实时推送由宿主按行情源决定，
   * 没有源覆盖的代码宿主不订阅、只靠轮询。标题栏「实时推送 / 定时更新」按宿主报的覆盖范围算。
   */
  function subscribeQuotes() {
    const symbols = watchedSymbols()
      .filter((symbol) => parseMarketSymbol(symbol) !== null)
      .sort();
    const key = symbols.join(",");
    if (key === quoteKey) return;
    const revision = ++quoteRevision;
    stopQuotes();
    quoteKey = key;
    const generation = epoch;
    // 顺序变化不重订阅；独立编号防止 A→B→A 的同代码集合复活第一次 A 的迟到批次。
    const current = () =>
      canRun() &&
      generation === epoch &&
      quoteKey === key &&
      revision === quoteRevision;
    stopQuotes = ports.quotes(symbols, (quotes) => {
      if (current()) applyQuotes(quotes);
    });
    void (symbols.length > 0 ? ports.realtimeExchanges().catch(() => []) : Promise.resolve([])).then(
      (exchanges) => {
        if (!current()) return;
        const covered = new Set(exchanges);
        const hasRealtimeSymbols = symbols.some((symbol) =>
          covered.has(parseMarketSymbol(symbol)!.exchange.suffix),
        );
        if (hasRealtimeSymbols !== state.hasRealtimeSymbols) publish({ hasRealtimeSymbols });
      },
    );
  }
  /** 取用到的各市场的交易状态；取不到的市场没有这一项（按状态未知处理）。 */
  async function loadMarketStatuses(
    signal: AbortSignal,
  ): Promise<Partial<Record<MarketId, MarketTradingStatus>>> {
    const markets = marketsOf(watchedSymbols());
    const results = await Promise.all(
      markets.map((market) => ports.status(market.id, signal).catch(() => null)),
    );
    return Object.fromEntries(
      markets.flatMap((market, index) => (results[index] ? [[market.id, results[index]]] : [])),
    );
  }
  function cell(
    symbol: string,
    key: ChartKey,
    result: PromiseSettledResult<StockSeries | null>,
  ): ChartCell {
    if (result.status === "rejected") return { status: "error" };
    const series = result.value;
    if (
      !series ||
      (series.kind === "intraday"
        ? !series.points.length
        : !series.candles.length)
    )
      return { status: "empty" };
    const quote = state.quotes[symbol];
    return {
      status: "ready",
      series: quote
        ? applyQuoteToSeries(series, chartInterval[key], quote)
        : series,
    };
  }
  async function loadChart(
    symbol: string,
    only?: ChartKey,
    background = false,
  ) {
    if (!canRun() || !state.charts[symbol]) return;
    chartRequests.get(symbol)?.abort();
    const request = new AbortController(),
      generation = epoch;
    chartRequests.set(symbol, request);
    if (!background)
      publish({
        charts: {
          ...state.charts,
          [symbol]: only
            ? { ...state.charts[symbol]!, [only]: { status: "loading" } }
            : emptyCharts(),
        },
      });
    try {
      // 记发请求时刻：请求期间跨过的分钟由下一轮再补。
      const minute = symbolMinute(symbol);
      const capabilities = state.items.find((item) => item.symbol === symbol)?.capabilities;
      const result = await ports.series(symbol, request.signal, background, capabilities);
      if (
        !valid(generation, request.signal) ||
        chartRequests.get(symbol) !== request ||
        !state.charts[symbol]
      )
        return;
      const row = { ...state.charts[symbol]! };
      // 后台刷新只覆盖非加载中的格子且只认成功结果：已展示的格子失败时保留原图，出错的格子成功即自愈。
      for (const key of only ? [only] : chartKeys) {
        if (
          !background ||
          (row[key].status !== "loading" && result[key].status === "fulfilled")
        )
          row[key] = cell(symbol, key, result[key]);
      }
      // 只有每格都拿到结果才算这一时段已更新；有格子失败时留旧标记，下一轮轮询照常补。
      if (chartKeys.every((key) => result[key].status === "fulfilled"))
        chartMinutes.set(symbol, minute);
      publish({ charts: { ...state.charts, [symbol]: row } });
    } catch {
      if (
        valid(generation, request.signal) &&
        chartRequests.get(symbol) === request &&
        !background
      )
        publish({
          charts: {
            ...state.charts,
            [symbol]: only
              ? { ...state.charts[symbol]!, [only]: { status: "error" } }
              : (Object.fromEntries(
                  chartKeys.map((key) => [key, { status: "error" }]),
                ) as RowCharts),
          },
        });
    } finally {
      if (chartRequests.get(symbol) === request) chartRequests.delete(symbol);
    }
  }
  function syncCharts(reload = false) {
    const symbols = new Set(
        smallCharts ? state.items.map((item) => item.symbol) : [],
      ),
      charts: Record<string, RowCharts> = {};
    for (const [symbol, request] of chartRequests)
      if (!symbols.has(symbol)) {
        request.abort();
        chartRequests.delete(symbol);
      }
    // 自选页不在时只保留已缓存的行，不新建占位、不发请求；回到自选页时 show 再同步一次补齐。
    for (const symbol of symbols) {
      const row = state.charts[symbol] ?? (listShown ? emptyCharts() : undefined);
      if (row) charts[symbol] = row;
    }
    const added = listShown
      ? [...symbols].filter((symbol) => reload || !state.charts[symbol])
      : [];
    publish({
      charts,
    });
    for (const symbol of added) void loadChart(symbol);
    subscribeQuotes();
  }
  async function loadList(background = false): Promise<boolean> {
    if (!canRun()) return false;
    listRequest?.abort();
    const request = new AbortController(),
      generation = epoch;
    listRequest = request;
    if (!background) publish({ loading: true, error: null });
    try {
      const items = await ports.list(state.markets, request.signal);
      if (!valid(generation, request.signal) || listRequest !== request) return false;
      const resolvedItems = await resolveMissingNames(
        items,
        request.signal,
        generation,
      );
      if (!valid(generation, request.signal) || listRequest !== request) return false;
      mergeItems(resolvedItems);
      listStale = false;
      publish({
        loaded: true,
        error: null,
        lastSyncedAt: Date.now(),
        syncFailed: false,
        watched: new Set(items.map((item) => item.symbol)),
      });
      syncCharts(!background);
      return true;
    } catch (error) {
      if (valid(generation, request.signal) && listRequest === request) {
        if (background) {
          listStale = true;
          publish({ syncFailed: true });
        } else {
          publish({ error: errorKind(error), syncFailed: true });
        }
      }
      return false;
    } finally {
      if (listRequest === request) {
        listRequest = undefined;
        publish({ loading: false });
      }
    }
  }
  async function load(background = false): Promise<void> {
    await loadList(background);
  }
  /**
   * 手动立即刷新：重拉市场状态、列表（已有数据时走后台不闪骨架屏，首次失败时前台恢复），
   * 并推进 pollTick 带动市场页与个股详情块同步刷新。正在刷新或主体/连接失效时忽略重复触发。
   */
  async function refresh(): Promise<void> {
    if (!canRun() || state.refreshing) return;
    refreshRequest?.abort();
    const request = new AbortController(),
      generation = epoch;
    refreshRequest = request;
    publish({ refreshing: true });
    try {
      let statusOk = false;
      const statusPromise = loadMarketStatuses(request.signal).then((marketStatuses) => {
        statusOk = Object.keys(marketStatuses).length > 0;
        if (valid(generation, request.signal) && refreshRequest === request) {
          publish({ marketStatuses });
        }
        return marketStatuses;
      });
      // 推进节拍，让市场子页、详情与小窗里的块在后台同步重拉。
      publish({ pollTick: state.pollTick + 1 });
      const listOk = await loadList(state.error === null);
      await statusPromise;
      if (!valid(generation, request.signal) || refreshRequest !== request) return;
      if (listOk) {
        for (const symbol of visibleSymbols()) {
          const row = state.charts[symbol];
          if (row && chartKeys.some((key) => row[key].status !== "loading"))
            void loadChart(symbol, undefined, true);
        }
      } else if (statusOk) {
        publish({ lastSyncedAt: Date.now(), syncFailed: false });
      } else {
        publish({ syncFailed: true });
      }
    } finally {
      if (refreshRequest === request) {
        refreshRequest = undefined;
        if (!disposed && generation === epoch) publish({ refreshing: false });
      }
    }
  }
  /** 供市场子页在独立拉取行情成功时回写客户端最后同步时间。 */
  function markSynced() {
    if (!canRun()) return;
    publish({ lastSyncedAt: Date.now(), syncFailed: false });
  }
  /** groupIds：加自选时同时加入这些分组（当前分组或用户在下拉里勾选的），只在服务端加成功后才写。 */
  async function mutate(
    symbol: string,
    add: boolean,
    groupIds: readonly string[] = [],
  ) {
    if (
      !canRun() ||
      !state.loaded ||
      writes.has(symbol) ||
      state.watched.has(symbol) === add
    )
      return;
    const request = new AbortController(),
      generation = epoch;
    writes.set(symbol, request);
    publish({ pending: new Set(writes.keys()) });
    try {
      await (add ? ports.add : ports.remove)(symbol, request.signal);
      if (!valid(generation, request.signal)) return;
      track("watchlist", add ? "item.add" : "item.remove", {
        symbol,
        in_group: add && groupIds.length > 0,
      });
      // 写入确认后作废更早的 GET，删除先本地提交；后台读取失败不能恢复已删除的行。
      listRequest?.abort();
      const watched = new Set(state.watched);
      if (add) watched.add(symbol);
      else watched.delete(symbol);
      publish({ watched });
      if (add && groupIds.length) setMembers(new Set(groupIds), [symbol], true);
      if (!add) {
        forgetGroupMember(symbol);
        mergeItems(state.items.filter((item) => item.symbol !== symbol));
        syncCharts();
      }
      // 增删后都在后台刷新：前台读取会把整表换成骨架屏并重拉每行小图（加一只就整页闪一次）。
      // 后台读取失败不报错，写入已确认，新行随下一轮轮询出现（休市时由 listStale 补拉）。
      await load(true);
    } catch (error) {
      if (valid(generation, request.signal)) throw error;
    } finally {
      if (writes.get(symbol) === request) {
        writes.delete(symbol);
        publish({ pending: new Set(writes.keys()) });
      }
    }
  }
  function search(query: string) {
    if (disposed) return;
    clearTimeout(searchTimer);
    searchRequest?.abort();
    searchRequest = undefined;
    const normalizedQuery = query.trim();
    publish({
      query,
      results: [],
      searching: normalizedQuery.length > 0 && canRun(),
      searchFailed: false,
    });
    if (!normalizedQuery || !canRun()) return;
    const request = new AbortController(),
      generation = epoch;
    searchRequest = request;
    searchTimer = setTimeout(async () => {
      publish({ searching: true });
      try {
        const results = await ports.search(normalizedQuery, state.markets, request.signal);
        if (valid(generation, request.signal) && searchRequest === request)
          publish({ results });
      } catch {
        if (valid(generation, request.signal) && searchRequest === request)
          publish({ searchFailed: true });
      } finally {
        if (searchRequest === request) {
          searchRequest = undefined;
          publish({ searching: false });
        }
      }
    }, 300);
  }
  async function poll(initial = false) {
    if (!canRun() || (!initial && ports.hidden())) return;
    const request = new AbortController(),
      generation = epoch;
    pollRequest = request;
    const marketStatuses = await loadMarketStatuses(request.signal);
    if (!valid(generation, request.signal) || pollRequest !== request) return;
    publish({ marketStatuses });
    // 连续竞价中的市场要刷新；没有交易状态的市场不知道何时停，一直按间隔刷新。收盘后再刷一轮收尾。
    const live = new Set(
      (Object.entries(marketStatuses) as [MarketId, MarketTradingStatus][]).flatMap(([id, status]) =>
        status === "open" || status === "untracked" ? [id] : [],
      ),
    );
    const due = new Set([...live, ...liveMarkets]);
    liveMarkets = live;
    if (!initial && due.size > 0) publish({ pollTick: state.pollTick + 1 });
    if (!initial && (due.size > 0 || listStale) && state.loaded && !state.loading && !state.error) {
      // 先完成列表详情补全，再刷新小图，才能复用同一轮详情结果。
      await load(true);
    }
    for (const symbol of visibleSymbols()) {
      const row = state.charts[symbol];
      if (!row) continue;
      const market = parseMarketSymbol(symbol)?.market.id;
      if (!initial && market && due.has(market)) {
        // 已展示的（有图或空）与出错的格子都重拉，首次加载偶发失败的小图下一轮自愈；加载中的留给首次加载与手动重试。
        if (chartKeys.some((key) => row[key].status !== "loading"))
          void loadChart(symbol, undefined, true);
      } else if (
        // 休市的市场不重拉，只补停在更早时段的行（如周四看过、周五没进自选页，周末回来时的两日图）。
        // 首轮也做：回到自选页的后台加载只给新代码拉图，已缓存的行靠这里补。
        // 比先后而不是比相等：节假日首次拉图时交易状态可能还没取到，记下的是分钟，已晚于当天零点，不用再拉。
        // ponytail: 不接交易日历，周末与节假日里每过一个自然日多重拉一次可见行；要省时再接。
        (chartMinutes.get(symbol) ?? -Infinity) < symbolMinute(symbol) &&
        chartKeys.every((key) => row[key].status !== "loading")
      ) {
        void loadChart(symbol, undefined, true);
      }
    }
  }
  function schedule() {
    const generation = epoch;
    pollTimer = setTimeout(async () => {
      await poll();
      if (canRun() && generation === epoch) schedule();
    }, 10_000);
  }
  function start() {
    if (!canRun()) return;
    // 同一主体已加载过（离页后回来、断线重连）就在后台刷新：先显示缓存的列表与小图，不切成骨架屏。
    void load(state.loaded);
    void poll(true);
    schedule();
    if (state.query) search(state.query);
  }
  function acquire() {
    if (disposed) return () => {};
    users++;
    if (users === 1) start();
    let released = false;
    return () => {
      if (released || disposed) return;
      released = true;
      users--;
      if (users === 0) stop();
    };
  }
  void ports.preferences.get(SORT_PREFERENCE, null).then((value) => {
    const sort = normalizeWatchlistSort(value);
    if (sort && !sortTouched) publish({ sort });
  });
  void ports.preferences.get(COLUMN_CONFIG_PREFERENCE, null).then((value) => {
    const columnConfig = normalizeListColumnConfig(value);
    if (columnConfig && !columnConfigTouched) publish({ columnConfig });
  });
  void ports.preferences.get(GROUPS_PREFERENCE, []).then((value) => {
    const groups = normalizeWatchlistGroups(value);
    if (groups.length && !groupsTouched) publish({ groups });
  });
  void ports.preferences.get(MINI_SORT_PREFERENCE, null).then((value) => {
    // 小窗没有的列不认，免得排出看不出原因的顺序。
    const miniSort = normalizeWatchlistSort(value);
    if (miniSort && MINI_SORT_KEYS.includes(miniSort.key) && !miniSortTouched) publish({ miniSort });
  });
  void ports.preferences.get(MINI_INDICES_PREFERENCE, null).then((value) => {
    // 只做结构校验：后端目录新增的指数重启后仍保留，目录到达后由小窗按目录清洗失效项。
    const miniIndices = normalizeStoredMiniIndices(value);
    if (miniIndices && !miniIndicesTouched) publish({ miniIndices });
  });
  void ports.preferences.get(DEPTH_MEASURE_PREFERENCE, null).then((value) => {
    if ((value === "amount" || value === "volume") && !depthMeasureTouched) publish({ depthMeasure: value });
  });
  void ports.preferences.get(MA_INDICATORS_PREFERENCE, null).then((value) => {
    if (
      Array.isArray(value) &&
      value.length &&
      value.every((item) => typeof item === "string") &&
      !maIndicatorsTouched
    )
      publish({ maIndicators: value as StockChartIndicator[] });
  });
  void ports.preferences.get(CHART_ENGINE_PREFERENCE, null).then((value) => {
    if (isChartEngine(value) && !chartEngineTouched) publish({ chartEngine: value });
  });
  void ports.preferences.get(CHART_STYLE_PREFERENCE, null).then((value) => {
    if (isChartStyle(value) && !chartStyleTouched) publish({ chartStyle: value });
  });
  void ports.preferences.get(PRICE_SCALE_MODE_PREFERENCE, null).then((value) => {
    if (isPriceScaleMode(value) && !priceScaleModeTouched) publish({ priceScaleMode: value });
  });
  // 选择暂不开放时不读回，固定前复权；开放后同样异步读回，读回前已选过时以用户的为准，坏值忽略。
  void ports.preferences.get(DRAWING_MAGNET_PREFERENCE, null).then((value) => {
    if (isDrawingMagnet(value) && !drawingMagnetTouched) publish({ drawingMagnet: value });
  });
  if (CANDLE_ADJUST_SELECTABLE)
    void ports.preferences.get(CANDLE_ADJUST_PREFERENCE, null).then((value) => {
      const candleAdjust = CANDLE_ADJUSTS.find((option) => option === value);
      if (candleAdjust && !candleAdjustTouched) publish({ candleAdjust });
    });
  /**
   * 批量删除自选：服务端只有单只删除的接口，这里按 {@link REMOVE_CONCURRENCY} 的上限并发逐只调用。
   * 服务端按行删除，不同代码的并发请求互不覆盖；上限只为控制请求压力。与逐只 {@link mutate} 不同，
   * 成功项在全部请求结束后一次提交（分组偏好写一次、列表与小图同步一次），最后只刷新一次列表。
   * 没有全有或全无：部分失败时成功的照删，失败的代码交回界面重试。
   * @returns 实际删掉的只数、失败的代码与其中是否有未登录。跳过的代码不计入两者，界面的成功提示按
   * removed 计数；主体或连接已换代时旧结果不写回，返回 0 与空的失败列表。
   */
  async function removeMany(
    symbols: readonly string[],
  ): Promise<{ removed: number; failed: string[]; unauthorized: boolean }> {
    if (!canRun() || !state.loaded)
      return { removed: 0, failed: [...symbols], unauthorized: false };
    const generation = epoch;
    // 已不在自选或正在写的跳过：前者无需再删，后者由正在进行的那次写入负责。
    const targets = [...new Set(symbols)].filter(
      (symbol) => state.watched.has(symbol) && !writes.has(symbol),
    );
    const requests = new Map(
      targets.map((symbol) => [symbol, new AbortController()]),
    );
    for (const [symbol, request] of requests) writes.set(symbol, request);
    publish({ pending: new Set(writes.keys()) });
    const removed: string[] = [],
      failed: string[] = [];
    let unauthorized = false;
    const queue = [...targets];
    // ponytail: 固定并发上限；服务端有批量删除接口后整段换成一次请求。
    await Promise.all(
      Array.from(
        { length: Math.min(REMOVE_CONCURRENCY, queue.length) },
        async () => {
          for (let symbol = queue.shift(); symbol; symbol = queue.shift()) {
            const request = requests.get(symbol)!;
            // 换代后 stop() 已中止全部写入，剩下的不再发出。
            if (request.signal.aborted) continue;
            try {
              await ports.remove(symbol, request.signal);
              removed.push(symbol);
            } catch (error) {
              if (errorKind(error) === "unauthorized") unauthorized = true;
              failed.push(symbol);
            } finally {
              // 旧主体的 finally 不能清掉新主体同代码的 pending。
              if (writes.get(symbol) === request) writes.delete(symbol);
            }
          }
        },
      ),
    );
    if (generation !== epoch || !canRun())
      return { removed: 0, failed: [], unauthorized: false };
    publish({ pending: new Set(writes.keys()) });
    if (!removed.length) return { removed: 0, failed, unauthorized };
    // 与单个删除同一口径：换代检查之后，每个删成功的代码各报一次。
    for (const symbol of removed)
      track("watchlist", "item.remove", { symbol, in_group: false });
    // 与 mutate 相同：写入确认后作废更早的 GET，先本地提交，后台读取失败不能恢复已删除的行。
    listRequest?.abort();
    const gone = new Set(removed),
      watched = new Set(state.watched);
    for (const symbol of gone) watched.delete(symbol);
    publish({ watched });
    if (state.groups.some((group) => group.symbols.some((s) => gone.has(s))))
      saveGroups(
        state.groups.map((group) => ({
          ...group,
          symbols: group.symbols.filter((symbol) => !gone.has(symbol)),
        })),
      );
    mergeItems(state.items.filter((item) => !gone.has(item.symbol)));
    syncCharts();
    await load(true);
    return { removed: removed.length, failed, unauthorized };
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setPinned(symbol: string, pinned: boolean) {
      if (!state.account || !state.pinsReady) return;
      const pins = { ...state.pins, [symbol]: pinned };
      ports.preferences.set("pins:" + state.account, pins);
      publish({ pins });
    },
    /** 开放的市场变了（远程开关）：重拉列表，进行中的搜索按新的市场重来。 */
    setMarkets(markets: readonly MarketId[]) {
      if (disposed || markets.join() === state.markets.join()) return;
      publish({ markets });
      if (state.loaded || state.loading) void load(state.loaded);
      if (state.query) search(state.query);
    },
    setAccount(account: string | null) {
      if (disposed || account === state.account) return;
      const generation = ++accountGeneration;
      detailSymbol = null;
      stop();
      publish({
        account,
        pins: {},
        pinsReady: false,
        items: [],
        // 报价与小图缓存按主体失效。
        quotes: {},
        charts: {},
        lastSyncedAt: null,
        refreshing: false,
        syncFailed: false,
        hasRealtimeSymbols: false,
        watched: new Set(),
        activeSymbol: null,
        // 分组是本机的，换主体保留；选中哪个分组属于本次界面状态，回到「全部」。
        activeGroupId: null,
        loaded: false,
        error: null,
        query: "",
        results: [],
        searchFailed: false,
      });
      // 置顶偏好按主体隔离，旧主体的异步读取不能覆盖新主体。
      if (account) void ports.preferences.get("pins:" + account, {}).then(value => {
        if (disposed || generation !== accountGeneration) return;
        const entries = value && typeof value === "object" ? Object.entries(value) : [];
        publish({ pins: Object.fromEntries(entries.filter(([, v]) => typeof v === "boolean")), pinsReady: true });
      });
      start();
    },
    setConnected(value: boolean) {
      if (disposed || connected === value) return;
      connected = value;
      stop();
      publish({ error: value ? null : "unavailable", syncFailed: !value });
      start();
    },
    /**
     * 自选页挂载：除了 {@link acquire}，还报上列表可视区里的代码（按它重拉小图），离开时清空搜索。
     */
    show(visible: () => string[]) {
      if (disposed) return () => {};
      visibleSymbols = visible;
      listShown = true;
      const release = acquire();
      // 小窗先开着时运行时已在跑，acquire 不会重新加载：补齐只开小窗期间没拉的小图。
      if (canRun() && state.loaded) syncCharts();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        publish({ query: "" });
        visibleSymbols = () => [];
        listShown = false;
        release();
      };
    },
    /**
     * 登记一个使用者，返回撤销函数（重复调用无效）。第一个使用者到来时开始加载、轮询与行情订阅，
     * 最后一个离开时停下；所以自选页与小窗谁先关都不会停掉对方的数据。
     */
    acquire,
    /** 非自选详情也加入本页唯一一条报价流；切标签替换集合，不额外开连接。 */
    setDetailSymbol(symbol: string | null) {
      if (detailSymbol === symbol) return;
      detailSymbol = symbol;
      if (canRun()) subscribeQuotes();
    },
    /**
     * 市场页、小窗等报上来的实时代码，并进本页唯一一条报价流；集合不变时不重新订阅。
     * @param owner - 使用者的标识，各自的代码分开登记；空数组即撤掉这一方。
     */
    setMarketSymbols(symbols: readonly string[], owner: object) {
      if (symbols.length > 0) marketSymbolOwners.set(owner, symbols);
      else marketSymbolOwners.delete(owner);
      marketSymbols = [...new Set([...marketSymbolOwners.values()].flat())];
      if (canRun()) subscribeQuotes();
    },
    setMiniIndices(miniIndices: readonly string[]) {
      miniIndicesTouched = true;
      publish({ miniIndices });
      ports.preferences.set(MINI_INDICES_PREFERENCE, miniIndices);
    },
    setDrawingMagnet(drawingMagnet: WatchlistState["drawingMagnet"]) {
      drawingMagnetTouched = true;
      publish({ drawingMagnet });
      ports.preferences.set(DRAWING_MAGNET_PREFERENCE, drawingMagnet);
    },
    setDrawingsHidden(drawingsHidden: boolean) {
      publish({ drawingsHidden });
    },
    setChartEngine(chartEngine: StockChartEngine) {
      chartEngineTouched = true;
      publish({ chartEngine });
      ports.preferences.set(CHART_ENGINE_PREFERENCE, chartEngine);
    },
    setChartStyle(chartStyle: StockChartStyle) {
      chartStyleTouched = true;
      publish({ chartStyle });
      ports.preferences.set(CHART_STYLE_PREFERENCE, chartStyle);
    },
    setPriceScaleMode(priceScaleMode: StockChartPriceScaleMode) {
      priceScaleModeTouched = true;
      publish({ priceScaleMode });
      ports.preferences.set(PRICE_SCALE_MODE_PREFERENCE, priceScaleMode);
    },
    setMaIndicators(maIndicators: readonly StockChartIndicator[]) {
      maIndicatorsTouched = true;
      publish({ maIndicators });
      ports.preferences.set(MA_INDICATORS_PREFERENCE, maIndicators);
    },
    setDepthMeasure(depthMeasure: DepthMeasure) {
      depthMeasureTouched = true;
      publish({ depthMeasure });
      ports.preferences.set(DEPTH_MEASURE_PREFERENCE, depthMeasure);
    },
    setCandleAdjust(candleAdjust: StockCandleAdjust) {
      candleAdjustTouched = true;
      publish({ candleAdjust });
      ports.preferences.set(CANDLE_ADJUST_PREFERENCE, candleAdjust);
    },
    setSmallCharts(enabled: boolean) {
      if (smallCharts === enabled) return;
      smallCharts = enabled;
      if (canRun()) syncCharts();
    },
    select,
    /** 键盘上下键按显示顺序（含分组与表头排序）移动选中；到两端不回绕，尚无选中时从首项开始。 */
    selectAdjacent(step: 1 | -1) {
      const index = state.sortedItems.findIndex(
        (item) => item.symbol === state.activeSymbol,
      );
      const next =
        state.sortedItems[
          index < 0
            ? 0
            : Math.min(Math.max(index + step, 0), state.sortedItems.length - 1)
        ];
      if (next) select(next.symbol);
    },
    resetListSettings() {
      const { columnConfig, sort } = state;
      if (disposed || (!sort && !hasCustomListColumns(columnConfig))) return;
      const defaults = defaultListColumnConfig();
      const owner = accountGeneration;
      saveListSettings(defaults, null);
      return () => {
        // 撤销只对本次重置生效，不覆盖切换账号或重新编辑后的列表。
        if (disposed || owner !== accountGeneration || state.columnConfig !== defaults || state.sort) return;
        saveListSettings(columnConfig ?? defaultListColumnConfig(), sort);
      };
    },
    toggleSort(key: WatchlistSortKey) {
      sortTouched = true;
      const sort = nextWatchlistSort(state.sort, key);
      publish({ sort });
      ports.preferences.set(SORT_PREFERENCE, sort);
    },
    setLocale(locale: WatchlistLocale) {
      if (state.locale === locale) return;
      publish({ locale });
    },
    setColumnConfig(columnConfig: ListColumnConfig) {
      columnConfigTouched = true;
      const normalized = normalizeListColumnConfig(columnConfig);
      if (!normalized) return;
      const sortCleared =
        state.sort !== null && normalized.hidden.includes(state.sort.key);
      if (sortCleared) {
        // 隐藏列不再参与排序；清除排序并写回，避免显示顺序与可见表头脱节。
        sortTouched = true;
        ports.preferences.set(SORT_PREFERENCE, null);
      }
      publish({
        columnConfig: normalized,
        ...(sortCleared ? { sort: null } : {}),
      });
      ports.preferences.set(COLUMN_CONFIG_PREFERENCE, normalized);
    },
    toggleMiniSort(key: WatchlistSortKey) {
      miniSortTouched = true;
      const miniSort = nextWatchlistSort(state.miniSort, key);
      publish({ miniSort });
      ports.preferences.set(MINI_SORT_PREFERENCE, miniSort);
    },
    /**
     * 新建分组。名称由界面去掉首尾空白并保证非空。标签条的「+」建完切到新组；行右键菜单「新建分组…」带上这一行的标的、留在当前列表（select: false），
     * 用户常在「全部」里连着给多只股票分组，每建一次就被带走会打断操作。
     */
    createGroup(
      name: string,
      options: { symbol?: string; select?: boolean } = {},
    ) {
      const id = crypto.randomUUID();
      saveGroups(
        [...state.groups, { id, name, symbols: options.symbol ? [options.symbol] : [] }],
        options.select === false ? {} : { activeGroupId: id },
      );
      return id;
    },
    renameGroup(id: string, name: string) {
      saveGroups(
        state.groups.map((group) =>
          group.id === id ? { ...group, name } : group,
        ),
      );
    },
    reorderGroup(id: string, targetId: string) {
      const groups = reorderWatchlistGroup(state.groups, id, targetId);
      if (groups !== state.groups) saveGroups([...groups]);
    },
    /** 只删分组，不动自选；删的是当前分组时回到「全部」。 */
    deleteGroup: (id: string) => deleteGroups([id]),
    deleteGroups,
    selectGroup(id: string | null) {
      if (disposed) return;
      const activeGroupId =
        id !== null && state.groups.some((group) => group.id === id)
          ? id
          : null;
      // 未知分组归一成「全部」后再比较，同值不发布也不上报。
      if (activeGroupId !== state.activeGroupId) {
        publish({ activeGroupId });
        track("watchlist", "group.select", {
          scope: activeGroupId === null ? "all" : "custom",
        });
      }
    },
    setGroupMember,
    /** 批量管理：把已选的一批一起加入或移出一个分组。 */
    setGroupMembers: (id: string, symbols: readonly string[], member: boolean) =>
      setMembers(new Set([id]), symbols, member),
    isGroupMember: (id: string, symbol: string) =>
      state.groups.some(
        (group) => group.id === id && group.symbols.includes(symbol),
      ),
    load,
    refresh,
    markSynced,
    mutate,
    removeMany,
    search,
    retryChart: loadChart,
    dispose() {
      if (disposed) return;
      users = 0;
      stop();
      disposed = true;
      listeners.clear();
    },
  };
}
export type WatchlistRuntime = ReturnType<typeof createWatchlist>;
