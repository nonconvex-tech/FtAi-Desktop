import { forwardRef, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from "react";
import {
  type StockChartCandle,
  type StockChartCandleRange,
  type StockChartIndicator,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  Popover,
  PopoverContent,
  PopoverTrigger,
  stockChartOptions,
  useOpenInApp,
} from '@ftai/plugin-sdk/app'
import { IconChevronDown } from "@tabler/icons-react";
import {
  isMinuteInterval,
  marketDateKey,
  marketMonthRange,
  marketOfSymbol,
  resolveInterval,
  supportsInterval,
  type StockInterval,
} from "@ftai/market-data";
import {
  CANDLE_OVERLAY_OPTIONS,
  createDefaultChartSelection,
  type WatchlistChartSelection,
  type WatchlistChartSelectionGroup,
} from "../lib/chart-selection.ts";
import {
  allocateOptionBarWidths,
  toggleBounded,
} from "../lib/watchlist-option-bar.ts";
import { range52w } from "../components/watchlist-financials.ts";
import {
  WATCHLIST_DETAIL_LEFT_MIN_WIDTH,
  WATCHLIST_DETAIL_RIGHT_MIN_WIDTH,
  WATCHLIST_QUAD_GRID_MIN_WIDTH,
} from "../components/watchlist-layout.ts";
import {
  formatWatchlistName,
  formatWatchlistSymbol,
} from "../lib/watchlist-symbol.ts";
import { minuteInitialCandles } from "../lib/candle-pager.ts";
import { exDividendMarks } from "../lib/ex-dividend-marks.ts";
import { showsIntradayVwap } from "../lib/intraday-quote.ts";
import { watchlistPriceDigits } from "../lib/watchlist-format.ts";
import {
  useEnvironment,
  useMessages,
  useBlock,
  useRuntimeSelector,
  useSecurity,
  useSize,
  useUI,
} from "./context.tsx";
import { Chart } from "./Charts.tsx";
import { QuoteHeader, QuotePanel, DetailAside, MarketQuoteList, presetQuoteLayout } from "./Quote.tsx";
import {
  CandleAdjustMenu,
  ChartEngineMenu,
  IndicatorPanel,
  MaSettingsItems,
  OptionBar,
} from "./Controls.tsx";
import { ResetButton, Split } from "./Split.tsx";
import { ChartOverlayMenu, OverlayMenu } from "./Overlays.tsx";
import { DayIntradayDialog } from "./DayIntraday.tsx";
import { INTRADAY_DAYS } from "./ui-state.ts";

/** 把菜单传回的字符串收窄成选项联合类型；不在选项里返回 undefined。 */
function pickOption<T extends string | number>(options: readonly T[], value: string): T | undefined {
  return options.find((option) => String(option) === value);
}

/** 周期文案键：日、周、月 K 用 day、week、month，分钟周期直接用周期值。 */
function klineKey(value: StockInterval) {
  return `detail.kline.${value === "1d" ? "day" : value === "1w" ? "week" : value === "1mo" ? "month" : value}`;
}

/** 周期栏的单个按钮：选中态由 variant 与自选页的选中底共同表达，只传一个 selected。 */
const PeriodButton = forwardRef<
  HTMLButtonElement,
  { selected: boolean; compact: boolean } & Omit<ComponentProps<typeof Button>, "size" | "variant" | "ref">
>(function PeriodButton({ selected, compact, ...props }, ref) {
  return (
    <Button
      ref={ref}
      size={compact ? "xs" : "sm"}
      variant={selected ? "secondary" : "ghost"}
      className={selected ? "watchlist-chart-pane-selected" : undefined}
      aria-pressed={selected}
      {...props}
    />
  );
});

/** 去掉某个周期的缩放窗口（周期范围、复权口径变了，旧窗口作废）。 */
function withoutZoom<V extends { zooms: Record<string, unknown> }>(value: V, interval: string): V["zooms"] {
  const zooms = { ...value.zooms };
  delete zooms[interval];
  return zooms;
}

// 常用主周期常驻周期栏，7 档分钟周期统一收拢进「分钟 ▾」菜单，避免窄屏右缘裁切「周线/月线」。
const MAIN_CANDLE_INTERVALS = ["1d", "1w", "1mo"] as const;
export const INTERVALS = ["intraday", ...MAIN_CANDLE_INTERVALS] as const;
export function QuadDetail({
  symbol,
  name,
  selection,
  ranges,
  onRange,
}: {
  symbol: string;
  name: string;
  selection: WatchlistChartSelection;
  ranges: Partial<Record<StockInterval, StockChartCandleRange>>;
  onRange(interval: StockInterval, range: StockChartCandleRange): void;
}) {
  const { data, ui } = useEnvironment(),
    { t } = useMessages(),
    { ref, width } = useSize<HTMLDivElement>(),
    [stackedKline, setStackedKline] = useState<"1d" | "1w" | "1mo">("1d"),
    chartEngine = useRuntimeSelector((value) => value.chartEngine),
    info = useBlock("quad-info:" + symbol, (signal) =>
      data.loadSecurityInfo(symbol, signal),
    );
  const capabilities = info.block.data?.capabilities,
    kline = resolveInterval(capabilities, stackedKline, MAIN_CANDLE_INTERVALS) ?? stackedKline;
  // 方案 A 三段阶梯响应：宽态（≥800px，单格 ≥400px）展示 2×2 四周期同屏；中窄态（420–799px）自动降级为单列上下双图
  // （上分时 + 下可切日/周/月 K，切换器内嵌在 K 线首行右侧，不单独占行浪费纵向高度）。
  const stacked = width > 0 && width < WATCHLIST_QUAD_GRID_MIN_WIDTH;
  return (
    <div
      ref={ref}
      role="region"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      aria-label={t("detail.panelLabel", {
        name,
        symbol: formatWatchlistSymbol(symbol),
      })}
    >
      {stacked ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 p-2">
            <Chart
              onOpen={() => ui.openInterval(symbol, name, "intraday")}
              symbol={symbol}
              name={name}
              interval="intraday"
              period=""
              selection={selection}
              security={info.block.data}
              range={ranges.intraday}
              onRange={(range) => onRange("intraday", range)}
              compactIndicators
              pendingHeader
              description={t("detail.aria.intraday", { name })}
            />
          </section>
          <section className="watchlist-quad-stacked-kline relative flex min-h-0 min-w-0 flex-1 flex-col gap-1 border-t border-border-subtle p-2">
            <div
              role="group"
              aria-label={t("grid.intervalLabel")}
              // TradingView 基座在首行右侧、价格轴左边放了截图按钮（离右缘约 88–110px，随价格轴宽度变）：
              // 切换器整体让到它左边；其余基座首行右侧只有折叠箭头。
              className={cn("absolute top-2 z-10 flex items-center gap-0.5", chartEngine === "lightweightCharts" ? "right-28" : "right-8")}
              onClick={(event) => event.stopPropagation()}
            >
              {MAIN_CANDLE_INTERVALS.filter((value) => supportsInterval(capabilities, value)).map((value) => {
                const active = kline === value;
                return (
                  <Button
                    key={value}
                    size="xs"
                    variant={active ? "secondary" : "ghost"}
                    aria-pressed={active}
                    onClick={() => setStackedKline(value)}
                  >
                    {t("grid.intervals." + value)}
                  </Button>
                );
              })}
            </div>
            <Chart
              onOpen={() => ui.openInterval(symbol, name, kline)}
              symbol={symbol}
              name={name}
              interval={kline}
              period=""
              selection={selection}
              security={info.block.data}
              range={ranges[kline]}
              onRange={(range) => onRange(kline, range)}
              compactIndicators
              pendingHeader
              description={t("detail.aria.kline", {
                name,
                interval: t(klineKey(kline)),
              })}
            />
          </section>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
          <div className="min-h-0 min-w-0 flex-1">
            {/* 与六宫格共用分格表样式：四周期图表以 1px 格线分隔，格内留 8px 呼吸空间。 */}
            <div className="watchlist-grid grid h-full min-h-0 min-w-0 grid-cols-2 grid-rows-2">
              {(["intraday", "1w", "1d", "1mo"] as const).map((interval) => {
                const period =
                  interval === "intraday" ? "" : t(klineKey(interval));
                return (
                  <section
                    key={interval}
                    className="watchlist-grid-cell flex min-h-0 min-w-0 flex-col gap-1 p-2"
                  >
                    <Chart
                      onOpen={() => ui.openInterval(symbol, name, interval)}
                      symbol={symbol}
                      name={name}
                      interval={interval}
                      period={period}
                      selection={selection}
                      security={info.block.data}
                      range={ranges[interval]}
                      onRange={(range) => onRange(interval, range)}
                      compactIndicators
                      pendingHeader
                      description={
                        interval === "intraday"
                          ? t("detail.aria.intraday", { name })
                          : t("detail.aria.kline", { name, interval: period })
                      }
                    />
                  </section>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
export function MarketDetail({
  symbol,
  name,
  selection,
  ranges,
  onRange,
  onSelect,
  compactQuote = false,
}: {
  symbol: string;
  /** 名称未知时（如市场页默认选中项）用报价里的名称。 */
  name: string | null;
  selection: WatchlistChartSelection;
  ranges: Partial<Record<StockInterval, StockChartCandleRange>>;
  onRange(interval: StockInterval, range: StockChartCandleRange): void;
  onSelect(group: WatchlistChartSelectionGroup, value: string): void;
  /** 市场页看指数：行情区换成精简的一列常用数据，不要盘口。 */
  compactQuote?: boolean;
}) {
  const { t } = useMessages(),
    { ui } = useEnvironment(),
    security = useSecurity(symbol),
    [chosenInterval, setInterval] = useState<(typeof MAIN_CANDLE_INTERVALS)[number]>("1d");
  const capabilities = security.info.data?.capabilities,
    resolvedInterval = resolveInterval(capabilities, chosenInterval, MAIN_CANDLE_INTERVALS),
    interval = resolvedInterval ?? chosenInterval;
  const displayName = formatWatchlistName(name ?? security.info.data?.symbol_name ?? null),
    displaySymbol = formatWatchlistSymbol(symbol),
    klineLabel = t("grid.chartAria", {
      name: displayName,
      symbol: displaySymbol,
      interval: t("grid.intervals." + interval),
    });
  return (
    <div
      className="watchlist-market-split-view"
      role="region"
      aria-label={t("detail.panelLabel", {
        name: displayName,
        symbol: displaySymbol,
      })}
    >
      <div className="watchlist-market-split-top">
        <section
          className="watchlist-market-split-intraday"
          aria-label={t("detail.sections.intraday")}
        >
          <Chart
            onOpen={() => ui.openInterval(symbol, name, "intraday")}
            symbol={symbol}
            name={displayName}
            interval="intraday"
            period=""
            selection={createDefaultChartSelection()}
            security={security.info.data}
            retryIcon
          />
        </section>
        <section
          className="watchlist-market-split-quote"
          data-quote-layout={compactQuote ? undefined : presetQuoteLayout(security.info)}
          aria-label={t("detail.aside.label", {
            name: displayName,
            symbol: displaySymbol,
          })}
        >
          <div className="watchlist-market-split-quote-scroll">
            <QuoteHeader
              symbol={symbol}
              name={displayName}
              info={security.info}
              securityStatus={security.description.data?.status}
              compact={compactQuote}
              onRetry={security.retryInfo}
            />
            <div className="border-t border-border-subtle">
              {compactQuote ? (
                <MarketQuoteList
                  symbol={symbol}
                  info={security.info}
                  onRetry={security.retryInfo}
                />
              ) : (
                <QuotePanel
                  info={security.info}
                  detail={security.detail}
                  onRetry={security.retryInfo}
                />
              )}
            </div>
          </div>
        </section>
      </div>
      <section
        className="watchlist-market-split-kline"
        aria-label={klineLabel}
      >
        {resolvedInterval !== null && <div className="watchlist-market-split-kline-toolbar">
          <div
            className="flex min-w-0 shrink-0 items-center gap-1"
            role="group"
            aria-label={t("grid.intervalLabel")}
          >
            {MAIN_CANDLE_INTERVALS.filter((value) => supportsInterval(capabilities, value)).map((value) => (
              <Button
                key={value}
                size="sm"
                variant={value === interval ? "secondary" : "ghost"}
                aria-pressed={value === interval}
                onClick={() => setInterval(value)}
              >
                {t("grid.intervals." + value)}
              </Button>
            ))}
            <ChartOverlayMenu symbol={symbol} interval={interval} />
            <CandleAdjustMenu />
            <ChartEngineMenu />
          </div>
          {/* 与列表底部面板、主分栏一样用指标面板：按钮显示当前选择，点开再选主图叠加与 K 线副图。 */}
          <IndicatorPanel
            selection={selection}
            scope="kline"
            onSelect={onSelect}
          />
        </div>}
        <div className="flex min-h-0 flex-1 p-1">
          <Chart
            onOpen={() => ui.openInterval(symbol, name, interval)}
            symbol={symbol}
            name={displayName}
            interval={interval}
            selection={selection}
            security={security.info.data}
            range={ranges[interval]}
            onRange={(range) => onRange(interval, range)}
            retryIcon
            description={klineLabel}
          />
        </div>
      </section>
    </div>
  );
}
type OptionRowBar = {
  key: "overlay" | "pane";
} & Omit<Parameters<typeof OptionBar>[0], "maxWidth" | "onNatural">;
/**
 * 详情标签底部的指标按钮行：两组共享一行宽度，用不满的组按自然宽度显示，剩余宽度让给另一组；
 * 行宽或某组自然宽度尚未量到时不分配，按钮组先全部显示。行只在图表就绪时挂载，自己量宽。
 */
function OptionRow({ bars }: { bars: readonly OptionRowBar[] }) {
  const row = useSize<HTMLDivElement>(),
    [natural, setNatural] = useState<Partial<Record<OptionRowBar["key"], number>>>({});
  const measured = row.width > 0 && bars.every((bar) => natural[bar.key]),
    widths = measured
      ? allocateOptionBarWidths(
          bars.map((bar) => natural[bar.key]!),
          row.width,
        )
      : [];
  return (
    <div ref={row.ref} className="watchlist-detail-option-dock flex w-full shrink-0 items-center justify-between gap-2">
      {bars.map(({ key, ...bar }, index) => (
        <OptionBar
          key={key}
          {...bar}
          maxWidth={measured ? widths[index] : null}
          onNatural={(width) =>
            setNatural((value) =>
              value[key] === width ? value : { ...value, [key]: width },
            )
          }
        />
      ))}
    </div>
  );
}
const MINUTE_CANDLE_INTERVALS = [
  "1m",
  "5m",
  "15m",
  "30m",
  "60m",
  "90m",
  "2h",
] as const;
const DETAIL_INTERVALS: readonly StockInterval[] = [...INTERVALS, ...MINUTE_CANDLE_INTERVALS];
/** 标签卸载只释放请求/图表；选择、范围、缩放与按钮顺序按标的留在本代插件状态。 */
export function Detail({
  symbol,
  name,
}: {
  symbol: string;
  name: string;
}) {
  const tabsId = useId();
  const { data, ui, logger } = useEnvironment(),
    candleAdjust = useRuntimeSelector((value) => value.candleAdjust),
    chartEngine = useRuntimeSelector((value) => value.chartEngine),
    toolbarRow = useRef<HTMLDivElement>(null),
    messages = useMessages(),
    { t, n } = messages,
    openInApp = useOpenInApp(),
    state = useUI(),
    chartState = state.details[symbol] ?? ui.detail(symbol),
    security = useSecurity(symbol);
  const securityName = security.info.data?.symbol_name;
  // 标的有哪些数据：到之前为 undefined，各项资料先照常并行请求，到了以后没有的随即停下。
  const capabilities = security.info.data?.capabilities;
  useEffect(() => {
    // 先打开详情、后拿到行情时补齐标签名，避免回到其他标签时丢失名称。
    if (securityName) ui.fillDetailName(symbol, securityName);
  }, [ui, symbol, securityName]);
  const reports = useBlock(
      "reports:" + symbol,
      (signal) => data.loadFinancialReports(symbol, signal),
      { empty: (v) => !v.length, enabled: capabilities?.financialReports !== false },
    ),
    dividends = useBlock(
      "dividends:" + symbol,
      (signal) => data.loadDividends(symbol, signal),
      { empty: (v) => !v.length, enabled: capabilities?.dividends !== false },
    ),
    related = useBlock(
      "related:" + symbol,
      (signal) => data.loadRelatedSecurities(symbol, signal),
      // 相关股票与指数成分股带现价、涨跌幅：交易时段随轮询后台重拉。
      { empty: (v) => !v.length, poll: true, enabled: capabilities?.related !== false },
    );
  // 52 周区间是加载时的日 K 快照：跨交易日后缺前一日收盘前的高低、窗口也未滚动，必须重拉。
  // 轮询只在交易时段触发，开盘后首轮即后台刷新，同日不重复请求。
  const rangeDay = useRef<string | null>(null);
  const securityMarket = marketOfSymbol(symbol);
  // 标的所属市场的当地日期；代码不属于已登记市场时为 null（取不到数据，也不必按日重拉）。
  const marketToday = () => (securityMarket ? marketDateKey(securityMarket, Date.now()) : null);
  const range = useBlock(
    "range52w:" + symbol,
    async (signal) => {
      const day = marketToday();
      const series = await data.loadStockSeries(symbol, "1d", signal, {
        limit: 250,
        adjust: "None",
      });
      rangeDay.current = day;
      return series?.kind === "candlesticks" ? range52w(series.candles) : null;
    },
    {
      poll: () =>
        rangeDay.current !== null &&
        rangeDay.current !== marketToday(),
      enabled: supportsInterval(capabilities, "1d"),
    },
  );
  const { ref, width } = useSize<HTMLDivElement>(),
    [compactTab, setCompactTab] = useState<"market" | "profile">("market"),
    compact = width > 0 && width <= 800;
  // 记住的周期这只标的没有时换成有的，只影响显示、不改记住的选择；一种图都没有时不画图表区。
  const resolvedInterval = resolveInterval(capabilities, chartState.interval, DETAIL_INTERVALS),
    interval = resolvedInterval ?? chartState.interval,
    hasChart = resolvedInterval !== null,
    hasMultiDay = supportsInterval(capabilities, "intraday", 2),
    days = hasMultiDay ? chartState.days : 1,
    mainIntervals = MAIN_CANDLE_INTERVALS.filter((value) => supportsInterval(capabilities, value)),
    minuteIntervals = MINUTE_CANDLE_INTERVALS.filter((value) => supportsInterval(capabilities, value));
  const candle = interval !== "intraday",
    change = (patch: Partial<typeof chartState>) =>
      ui.updateDetail(symbol, (value) => ({ ...value, ...patch }));
  // 换复权：价格整体换口径，缩放窗口连同翻出的历史一起作废，回到默认窗口。分时不复权，不受影响。
  const previousAdjust = useRef(candleAdjust);
  useEffect(() => {
    if (previousAdjust.current === candleAdjust) return;
    previousAdjust.current = candleAdjust;
    if (!candle) return;
    ui.updateDetail(symbol, (value) => ({ ...value, zooms: withoutZoom(value, interval) }));
  }, [candleAdjust]);
  // 日 K（周 K）上双击的那一根，非 null 时弹出那一天（那一周）的分时；同时只有一个。
  // 月 K 上双击的那个月 [start, end)：切到日 K 后由图表翻页、缩放到这个月，完成即清空；离开日 K 或换标的也清空，
  // 否则翻页没完成就换标的时，旧月份会缩放新标的的图。
  const [monthFocus, setMonthFocus] = useState<{
    start: number;
    end: number;
  } | null>(null);
  const focusSymbol = useRef(symbol);
  useEffect(() => {
    if (interval !== "1d" || focusSymbol.current !== symbol) setMonthFocus(null);
    focusSymbol.current = symbol;
  }, [symbol, interval]);
  const [dayIntraday, setDayIntraday] = useState<{
    candle: StockChartCandle;
    week: boolean;
  } | null>(null);
  // 切标的、切周期、紧凑态切到资料时关掉浮层（浮层随之取消在途请求）；关 tab、切到别的自选标签或离开自选页时随本组件卸载。
  useLayoutEffect(() => {
    setDayIntraday(null);
  }, [symbol, interval, compactTab]);
  const candleMarks = useMemo(
    () =>
      dividends.block.status === "ready" && securityMarket
        ? exDividendMarks(securityMarket, dividends.block.data ?? [], messages, (url) => {
            void openInApp(url).catch((error) =>
              logger.warn("link not opened", { error }),
            );
          })
        : [],
    [securityMarket, dividends.block, messages.locale()],
  );
  const overlays = candle
      ? CANDLE_OVERLAY_OPTIONS.map((value) => ({
          value,
          label: t("detail.candleOverlays.options." + value),
        }))
      : [],
    panes = (candle ? stockChartOptions.candlePanes : stockChartOptions.intradayPanes).map((value) => ({
      value,
      label: t(
        `detail.${candle ? "candlePanes" : "intradayPanes"}.options.${value}`,
      ),
    }));
  // K 线主图叠加与副图分开控制；分时只保留副图指标。没有定义任何选项的组不渲染，也不参与宽度分配。
  const optionBars: OptionRowBar[] = [
    ...(overlays.length
      ? [
          {
            key: "overlay" as const,
            label: t("detail.candleOverlays.label"),
            options: overlays,
            selected: chartState.overlay ? [chartState.overlay] : [],
            settings: {
              value: "MA",
              label: t("detail.candleOverlays.maSettings"),
              content: <MaSettingsItems />,
            },
            order: chartState.orders.overlay,
            onOrder: (order: string[]) =>
              change({ orders: { ...chartState.orders, overlay: order } }),
            onSelect: (value: string) =>
              change({
                overlay:
                  chartState.overlay === value
                    ? null
                    : (pickOption(CANDLE_OVERLAY_OPTIONS, value) ?? chartState.overlay),
              }),
          },
        ]
      : []),
    ...(panes.length
      ? [
          {
            key: "pane" as const,
            label: t(`detail.${candle ? "candlePanes" : "intradayPanes"}.label`),
            options: panes,
            selected: candle ? chartState.candlePanes : chartState.intradayPanes,
            order: chartState.orders[candle ? "candlePane" : "intradayPane"],
            onOrder: (order: string[]) =>
              change({
                orders: {
                  ...chartState.orders,
                  [candle ? "candlePane" : "intradayPane"]: order,
                },
              }),
            onSelect: (value: string) => {
              if (candle) {
                const pane = pickOption(stockChartOptions.candlePanes, value);
                if (pane) change({ candlePanes: toggleBounded(chartState.candlePanes, pane, 5) });
              } else {
                const pane = pickOption(stockChartOptions.intradayPanes, value);
                if (pane) change({ intradayPanes: toggleBounded(chartState.intradayPanes, pane, 5) });
              }
            },
          },
        ]
      : []),
  ];
  const klineLabel = (value: StockInterval) => t(klineKey(value));
  const description = candle
    ? t("detail.aria.kline", { name, interval: klineLabel(interval) })
    : days === 1
      ? t("detail.aria.intraday", { name })
      : t("detail.aria.multiDay", { name, days });
  const activeMinute = pickOption(MINUTE_CANDLE_INTERVALS, interval) !== undefined;
  const toolSize = compact ? "xs" : "sm";
  const toolbarItems = [
    ...(!candle || chartEngine === "echarts"
      ? [<OverlayMenu key="overlay" symbol={symbol} kind={candle ? "kline" : "intraday"} size={toolSize} />]
      : []),
    ...(candle
      ? [<CandleAdjustMenu key="adjust" size={toolSize} />, <ChartEngineMenu key="engine" size={toolSize} />]
      : []),
  ];
  const collapsedTools = useToolbarOverflow(toolbarRow, toolbarItems.map((item) => item.key).join(","));
  const periodButtons = (
    <div
      ref={toolbarRow}
      role="group"
      aria-label={t("detail.periods.label")}
      className={
        "watchlist-detail-period-row scrollbar-visible flex min-w-0 shrink-0 items-center gap-1.5 overflow-x-auto overscroll-x-contain " +
        (compact ? "flex-1" : "border-b border-border-subtle px-2.5")
      }
    >
      {compact && (
        <span
          aria-hidden="true"
          className="mx-1 h-4 w-px shrink-0 bg-border-subtle"
        />
      )}
      {supportsInterval(capabilities, "intraday") && (
        <>
          <div className="flex shrink-0 items-center gap-0.5">
            <PeriodButton
              compact={compact}
              selected={!candle && days === 1}
              // 单独点击「分时」始终回到当日窗口，避免保留之前的多日范围。
              onClick={() => change({ interval: "intraday", days: 1 })}
            >
              {t("detail.periods.intraday")}
            </PeriodButton>
            {hasMultiDay && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <PeriodButton
                    compact={compact}
                    selected={!candle && days > 1}
                    aria-pressed={undefined}
                    aria-label={t("detail.periods.multiDayLabel")}
                  >
                    {days === 1
                      ? t("detail.periods.multiDay")
                      : t("detail.periods.multiDayOption", { days: n(days) }, days)}
                    <IconChevronDown aria-hidden="true" />
                  </PeriodButton>
                </DropdownMenuTrigger>
                {/* 宽度交给内容自适应（覆盖默认最小宽度），避免中英文「10 日 / 10 days」被定宽截断；
                    选项行用规范允许的紧凑档 py-1：10 行 × 28px + 内边距 8px = 288px，正好贴合公共高度上限，不出滚动条。 */}
                <DropdownMenuContent align="start" className="min-w-0">
                  <DropdownMenuRadioGroup
                    value={String(days)}
                    aria-label={t("detail.periods.multiDayLabel")}
                    onValueChange={(value) => {
                      const picked = pickOption(INTRADAY_DAYS, value);
                      if (picked) change({ interval: "intraday", days: picked });
                    }}
                  >
                    {INTRADAY_DAYS.map((option) => (
                      <DropdownMenuRadioItem
                        key={option}
                        value={String(option)}
                        className="py-1"
                      >
                        {t("detail.periods.multiDayOption", { days: n(option) }, option)}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {mainIntervals.length + minuteIntervals.length > 0 && (
            <span aria-hidden="true" className="watchlist-toolbar-divider" />
          )}
        </>
      )}
      <div className="flex shrink-0 items-center gap-0.5">
        {mainIntervals.map((value) => (
          <PeriodButton
            key={value}
            compact={compact}
            selected={value === interval}
            onClick={() => change({ interval: value })}
          >
            {klineLabel(value)}
          </PeriodButton>
        ))}
        {minuteIntervals.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <PeriodButton
                compact={compact}
                selected={activeMinute}
                aria-pressed={undefined}
                aria-label={t("detail.periods.minuteLabel")}
              >
                {activeMinute ? klineLabel(interval) : t("detail.periods.minute")}
                <IconChevronDown aria-hidden="true" />
              </PeriodButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-0">
              <DropdownMenuRadioGroup
                value={activeMinute ? interval : ""}
                aria-label={t("detail.periods.minuteLabel")}
                onValueChange={(value) => {
                  const target = pickOption(minuteIntervals, value);
                  if (target) change({ interval: target });
                }}
              >
                {minuteIntervals.map((value) => (
                  <DropdownMenuRadioItem key={value} value={value} className="py-1">
                    {klineLabel(value)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {!compact && (
        <ResetButton
          label={t("detail.aside.resetSplit")}
          restored={t("presets.panelsRestored")}
          enabled={state.panelSizes.detail !== undefined}
          reset={ui.resetDetailSplit}
        />
      )}
      {/* 复权全局一份，与自选页其他 K 线的选择器读写同一份；分时不复权，不显示。 */}
      {/* 工具栏顺序：周期 → 重置分栏 → 叠加 → 复权 → 底座。K 线只有 ECharts 基座画叠加，其他基座下藏起按钮、已加的品种保留。
          宽度不够时从右往左依次收进「更多」，收进去的还是原来的按钮、各自的菜单照常用。 */}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {toolbarItems.slice(0, toolbarItems.length - collapsedTools)}
        {collapsedTools > 0 && (
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="ghost" size={toolSize} className="shrink-0" aria-label={t("detail.toolbarMore")}>
                {t("detail.toolbarMore")}
                <IconChevronDown aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              sideOffset={4}
              collisionPadding={16}
              className="z-[60] flex w-auto flex-col items-start gap-0.5 p-1.5 !animate-none"
            >
              {toolbarItems.slice(toolbarItems.length - collapsedTools)}
            </PopoverContent>
          </Popover>
        )}
      </div>
    </div>
  );
  const market = (
    <div
      id={`${tabsId}-market-panel`}
      role={compact ? "tabpanel" : undefined}
      aria-labelledby={compact ? `${tabsId}-market-tab` : undefined}
      className="watchlist-detail-content-pane watchlist-detail-market-pane flex min-h-0 min-w-0 flex-1 flex-col"
      style={
        compact && compactTab !== "market" ? { display: "none" } : undefined
      }
    >
      {!compact && periodButtons}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col px-2.5 pt-1.5">
      <Chart
        symbol={symbol}
        name={name}
        interval={interval}
        days={days}
        selection={{
          overlay: candle ? chartState.overlay : null,
          candlePane: null,
          intradayPane: null,
        }}
        panes={candle ? chartState.candlePanes : []}
        intradayPanes={chartState.intradayPanes}
        security={security.info.data}
        detail
        expanded
        editDrawings
        fallback
        description={description}
        chartClassName="watchlist-detail-market-chart flex min-h-0 flex-1"
        footer={!!optionBars.length && <OptionRow bars={optionBars} />}
        paged
        // 分钟周期隐藏范围菜单、初始窗口按根数定，以前存下的分钟周期范围不再生效。
        range={
          isMinuteInterval(interval)
            ? "recent60"
            : (chartState.ranges[interval] ?? "recent180")
        }
        candleRangeMenu={!isMinuteInterval(interval)}
        candleInitialCount={minuteInitialCandles(interval, securityMarket)}
        candleMarks={candleMarks}
        // 日 K 弹当日分时、周 K 弹那一周的多日分时，月 K 切到日 K 并缩放到那个月；分钟周期本身已是日内，不弹。
        onCandleDblclick={(candle) => {
          // 那一天（那一周）的分时由 1 分钟 K 拼成，没有分钟 K 时不弹。
          if ((interval === "1d" || interval === "1w") && supportsInterval(capabilities, "1m"))
            setDayIntraday({ candle, week: interval === "1w" });
          if (interval === "1mo" && supportsInterval(capabilities, "1d")) {
            if (securityMarket) setMonthFocus(marketMonthRange(securityMarket, candle.closeTimeMillis));
            ui.updateDetail(symbol, (value) => ({ ...value, interval: "1d", zooms: withoutZoom(value, "1d") }));
          }
        }}
        focus={interval === "1d" ? monthFocus : null}
        onFocused={() => setMonthFocus(null)}
        zoom={chartState.zooms[interval] ?? null}
        onRange={(range) =>
          ui.updateDetail(symbol, (value) => ({
            ...value,
            ranges: { ...value.ranges, [interval]: range },
            zooms: withoutZoom(value, interval),
          }))
        }
        onZoom={(zoom) =>
          ui.updateDetail(symbol, (value) => {
            const zooms = { ...value.zooms };
            if (zoom) zooms[interval] = zoom;
            else delete zooms[interval];
            return { ...value, zooms };
          })
        }
      />
      </div>
    </div>
  );
  const profile = (
    <div
      id={`${tabsId}-profile-panel`}
      role={compact && hasChart ? "tabpanel" : undefined}
      aria-labelledby={compact && hasChart ? `${tabsId}-profile-tab` : undefined}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      style={
        compact && hasChart && compactTab !== "profile" ? { display: "none" } : undefined
      }
    >
      <DetailAside
        symbol={symbol}
        name={name}
        info={security.info}
        detail={security.detail}
        description={security.description}
        reports={reports.block}
        related={related.block}
        dividends={dividends.block}
        range52w={range.block}
        onRetry={(key) => {
          if (key === "info") {
            security.retryInfo();
            range.retry();
          } else if (key === "description") security.retryDescription();
          else ({ reports, related, dividends })[key].retry();
        }}
      />
    </div>
  );
  return (
    <div
      ref={ref}
      role="region"
      aria-label={t("detail.panelLabel", {
        name,
        symbol: formatWatchlistSymbol(symbol),
      })}
      data-compact={compact || undefined}
      className="watchlist-detail-container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {compact && hasChart && (
        <div className="flex shrink-0 items-center gap-1 border-b border-border-subtle px-2 py-1">
          <div
            role="tablist"
            aria-label={t("detail.compact.contentTabsLabel")}
            className="flex shrink-0 items-center gap-1"
          >
            {(["market", "profile"] as const).map((tab) => (
              <Button
                key={tab}
                role="tab"
                size="xs"
                variant={compactTab === tab ? "secondary" : "ghost"}
                aria-selected={compactTab === tab}
                onClick={() => setCompactTab(tab)}
              >
                {t("detail.compact." + tab)}
              </Button>
            ))}
          </div>
          {/* 紧凑态只留一条工具行：左侧「行情 / 资料」切换，右侧是周期行；资料页激活时周期行隐藏。 */}
          <div className="flex min-w-0 flex-1 items-center">
            {compactTab === "market" && periodButtons}
          </div>
        </div>
      )}
      <div className="relative flex min-h-0 min-w-0 flex-1 pb-2">
        {hasChart ? <Split
          compact={compact}
          compactSide={compactTab === "market" ? "left" : "right"}
          left={market}
          right={profile}
          minimum={WATCHLIST_DETAIL_LEFT_MIN_WIDTH}
          rightMinimum={WATCHLIST_DETAIL_RIGHT_MIN_WIDTH}
          sizeKey="detail"
          defaultRatio={0.4}
          resizeTooltip={t("layout.resizeRight")}
          handleClass="watchlist-detail-resize-handle"
        /> : profile}
      </div>
      <DayIntradayDialog
        symbol={symbol}
        name={name}
        day={dayIntraday?.candle ?? null}
        week={!!dayIntraday?.week}
        pricePrecision={watchlistPriceDigits(security.info.data?.symbol, security.info.data?.type)}
        showVwap={
          security.info.status === "ready" &&
          showsIntradayVwap(security.info.data)
        }
        panes={chartState.intradayPanes}
        paneOrder={chartState.orders.intradayPane}
        onPaneOrder={(order) =>
          change({ orders: { ...chartState.orders, intradayPane: order } })
        }
        onSelectPane={(pane) =>
          change({
            intradayPanes: toggleBounded(chartState.intradayPanes, pane, 5),
          })
        }
        onClose={() => setDayIntraday(null)}
      />
    </div>
  );
}

/**
 * 工具栏右侧要收进「更多」的个数。行放不下（内容比行宽）就多收一个，并记下收之前要的宽度；
 * 行宽回到那个宽度再放出来一个。按钮文字变长（如「叠加 2」）时会再溢出、再收，自然收敛。
 * 按钮组变了（如换底座后「叠加」藏起来）时记下的宽度对不上新组合，清零重新量。
 */
function useToolbarOverflow(ref: RefObject<HTMLElement | null>, items: string): number {
  const max = items ? items.split(",").length : 0;
  const [state, setState] = useState({ items, count: 0 }),
    needed = useRef<number[]>([]),
    count = state.items === items ? Math.min(state.count, max) : 0;
  const check = useRef(() => {});
  check.current = () => {
    const row = ref.current;
    if (!row || !row.clientWidth) return;
    if (state.items !== items) needed.current = [];
    if (row.scrollWidth > row.clientWidth + 1 && count < max) {
      needed.current[count] = row.scrollWidth;
      setState({ items, count: count + 1 });
    } else if (count > 0 && row.clientWidth >= needed.current[count - 1]!) setState({ items, count: count - 1 });
    else if (state.items !== items) setState({ items, count });
  };
  useLayoutEffect(() => check.current());
  useEffect(() => {
    const row = ref.current;
    if (!row) return;
    const observer = new ResizeObserver(() => check.current());
    observer.observe(row);
    return () => observer.disconnect();
  }, [ref]);
  return count;
}
