import { marketStatusOf } from "./runtime.ts";
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  type StockChartCandleRange,
  type StockChartZoomRange,
  type StockChartIntradayPane,
  type StockChartIndicator,
  type StockChartPane,
  type StockChartCandle,
  type StockChartMark,
  type StockChartDrawingTool,
  type StockChartDrawingChange,
  type StockChartDrawing,
  useShellNotice,
  Button,
  cn,
  StockChart,
  stockChartOptions,
} from '@ftai/plugin-sdk/app'
import { isMinuteInterval, marketOfSymbol, supportsInterval, type SecurityCapabilities, type SecurityInfo, type StockInterval } from "@ftai/market-data";
import { formatWatchlistSymbol } from "../lib/watchlist-symbol.ts";
import { latestIntradayDay } from "../lib/multi-day-intraday.ts";
import type { WatchlistIntradayDays } from "./ui-state.ts";
import { finiteDecimal, intradayReferenceClose, isBeforeOpen, showsIntradayVwap, type IntradayQuote } from '../lib/intraday-quote.ts';
import { watchlistPriceDigits } from '../lib/watchlist-format.ts';
import {
  useEnvironment,
  useIntradaySources,
  useMessages,
  usePagedCandles,
  useRuntimeSelector,
  useSeries,
  selectionKlineIndicators,
  useMaIndicators,
  useOverlaySeries,
} from "./context.tsx";
import { overlayStore, resolveOverlays } from "../lib/chart-overlays.ts";
import { DrawingToolbar, drawingHistoryKey } from "./Drawings.tsx";
import { chartDrawingChange } from "../lib/drawing-store.ts";
import { anchorDrawing, drawingCloses, drawingForChart, drawingNeedsCandles, needsAnchor, type StoredDrawing } from "../lib/drawing-adjust.ts";
import { shallowEqual } from "./store-selector.ts";
import type { WatchlistChartSelection } from "../lib/chart-selection.ts";
import { IconRefresh } from "@tabler/icons-react";
import { Spinner } from "./status.tsx";
import type { Block } from "../components/watchlist-financials.ts";

const EMPTY: readonly never[] = [];
/** 周期到「详情」文案键后缀；其余周期（分钟线）直接用周期名。 */
const DETAIL_KLINE_KEYS: Partial<Record<StockInterval, string>> = { "1d": "day", "1w": "week", "1mo": "month" };
/**
 * 图表块的加载、出错与空态。六宫格格子（cell）的格内形态：上下留 16px、出错与空态左对齐、字号 text-sm；
 * 其余图表区居中、text-xs、不留上下内距。title 只在未就绪时显示，数据到达后由图表自己的 header 接上。
 */
export function BlockContent<T>({
  block,
  retry,
  children,
  cell = false,
  retryIcon = false,
  title,
  emptyText,
}: {
  block: Block<T>;
  retry(): void;
  children(data: T): ReactNode;
  cell?: boolean | undefined;
  retryIcon?: boolean | undefined;
  title?: ReactNode;
  /** 空态文案，默认「暂无数据」。 */
  emptyText?: string | undefined;
}) {
  const { t } = useMessages();
  const { data } = block;
  if (block.status === "ready" && data) return <>{children(data)}</>;
  return (
    <>
      {title}
      {block.status === "loading" ? (
        <Spinner className={cn("min-h-0 flex-1 justify-center", cell && "py-4")} />
      ) : block.status === "error" ? (
        <div
          role="alert"
          className={cn(
            "flex min-h-0 flex-1 flex-col justify-center",
            cell ? "py-4" : "items-center",
          )}
        >
          <p className={cn("text-destructive", cell ? "text-sm" : "text-xs")}>
            {t("detail.error")}
          </p>
          <Button
            variant="outline"
            size="xs"
            className={cell ? "mt-3" : "mt-2"}
            onClick={retry}
          >
            {retryIcon && <IconRefresh aria-hidden="true" />}
            {t("detail.retry")}
          </Button>
        </div>
      ) : (
        <div
          className={cn(
            "flex min-h-0 flex-1 items-center justify-center text-muted-foreground",
            cell ? "py-4 text-sm" : "text-xs",
          )}
        >
          {emptyText ?? t("detail.empty")}
        </div>
      )}
    </>
  );
}
export interface ChartProps {
  editDrawings?: boolean;
  symbol: string;
  name: string;
  period?: string;
  interval: StockInterval;
  selection: WatchlistChartSelection;
  range?: StockChartCandleRange | undefined;
  onRange?(value: StockChartCandleRange): void;
  zoom?: StockChartZoomRange | null | undefined;
  onZoom?(value: StockChartZoomRange | null): void;
  /**
   * 要缩放到的时间段 [start, end)（毫秒），如月 K 双击跳到日 K 的那个月：已加载的 K 线不够早时往前翻页，
   * 覆盖到或翻到头后经 onZoom 缩放到落在这段里的 K 线，再 onFocused 让调用方清掉；这段里没有 K 线时只清不缩放。
   */
  focus?: { start: number; end: number } | null | undefined;
  onFocused?(): void;
  days?: WatchlistIntradayDays;
  security?: SecurityInfo | undefined;
  quote?: IntradayQuote | undefined;
  /** 没有标的信息时（六宫格）由列表行给出有哪些数据。 */
  capabilities?: SecurityCapabilities | undefined;
  panes?: readonly StockChartPane[] | undefined;
  intradayPanes?: readonly StockChartIntradayPane[] | undefined;
  interactive?: boolean;
  grid?: boolean;
  expanded?: boolean;
  fallback?: boolean;
  detail?: boolean;
  /** 均线只画 5/10/20 日（六宫格与四周期格的小图）。 */
  compactIndicators?: boolean;
  /** 未就绪时先画与图表 header 首行同几何的「名称 + 周期 + 前复权」（四周期格）。 */
  pendingHeader?: boolean;
  /** 出错时的重试按钮带刷新图标（市场分栏与列表底部面板）。 */
  retryIcon?: boolean;
  /** 图表的读屏描述；缺省为列表通用的「名称（代码）周期图」。 */
  description?: string;
  /** 就绪后包住图表的容器 class，以及只在就绪时跟在图表后的内容（详情标签的指标按钮行）。 */
  chartClassName?: string;
  footer?: ReactNode;
  /** 详情标签：K 线按页取历史，窗口到左边界时往前翻；分时不受影响。 */
  paged?: boolean;
  candleRangeMenu?: boolean | undefined;
  candleInitialCount?: number | undefined;
  candleMarks?: readonly StockChartMark[] | undefined;
  onCandleDblclick?(candle: StockChartCandle): void;
  /** 双击图表区打开详情（列表底部、四周期、市场页的图）；详情页内的图不传，双击日 K 仍弹当日分时。 */
  onOpen?(): void;
}
/** 只管当前标的/周期的数据与图表，布局和范围所有权由父级持有；指标由图表按已加载的 K 线在本地计算。 */
export function Chart(props: ChartProps) {
  const { symbol, name, interval, selection, days = 1 } = props,
    market = marketOfSymbol(symbol),
    { runtime, drawings } = useEnvironment(),
    { showNotice } = useShellNotice(),
    { candleAdjust: adjust, marketStatus, chartEngine, chartStyle, priceScaleMode, drawingMagnet, drawingsHidden } = useRuntimeSelector(
      (state) => ({
        candleAdjust: state.candleAdjust,
        marketStatus: marketStatusOf(state, symbol),
        chartEngine: state.chartEngine,
        chartStyle: state.chartStyle,
        priceScaleMode: state.priceScaleMode,
        drawingMagnet: state.drawingMagnet,
        drawingsHidden: state.drawingsHidden,
      }),
      shallowEqual,
    ),
    { t } = useMessages(),
    maIndicators = useMaIndicators();
  const drawingEnabled = chartEngine === "klinecharts" && interval !== "intraday";
  const editable = drawingEnabled && !!props.editDrawings;
  const drawing = useSyncExternalStore(drawings.subscribe, () => drawings.snapshot(symbol));
  const [tool, setTool] = useState<StockChartDrawingTool | null>(null);
  useEffect(() => { if (drawingEnabled) void drawings.load(symbol); }, [drawings, symbol, drawingEnabled]);
  useEffect(() => { setTool(null); }, [symbol, interval, editable, drawingsHidden]);
  const earliestDrawing = useMemo(() => {
    if (!editable || drawingsHidden || isMinuteInterval(interval)) return undefined;
    // 水平线只在要按它那根 K 线换算（换了复权口径）或补比例（旧画线）时才往前翻页；同口径下直接用存的价格。
    const dates = drawing.current.flatMap(item =>
      drawingNeedsCandles(item as StoredDrawing, adjust) ? item.points.map(point => point.timeMillis) : []);
    return dates.length ? Math.min(...dates) : undefined;
  }, [drawing.current, editable, interval, drawingsHidden, adjust]);
  const selected = drawing.current.find(item => item.id === drawing.selectedDrawingId);
  function apply(change: Parameters<typeof drawings.apply>[1]) {
    void drawings.apply(symbol, change).then(saved => {
      if (saved === false) showNotice("error", t("drawings.saveError"), { page: true });
    });
  }
  function changeFromChart(next: StockChartDrawing[], reason: StockChartDrawingChange) {
    // 图表上的是换算后的图形：先和画出来的那份比出改了哪条，改动的那条（图表回传的对象）按当前口径补比例再存。
    const change = chartDrawingChange(shownDrawings, drawing.selectedDrawingId, next, reason);
    if (!change) return;
    const fromChart = new Set<StockChartDrawing>(next);
    apply(current => change(current).map(item => fromChart.has(item) ? anchorDrawing(item, adjust, drawingCloseMap) as StockChartDrawing : item));
  }
  // 详情与列表分别提供 Decimal 和原始报价，但基准及指数均价线规则必须一致。
  const quote = props.security ?? props.quote;
  // 标的没有这个周期的图时不发请求，显示「暂无数据」。
  const capabilities = props.security?.capabilities ?? props.capabilities,
    supported = supportsInterval(capabilities, interval, days);
  const intraday = interval === "intraday",
    paged = !!props.paged && !intraday,
    plain = useSeries(symbol, interval, days, props.fallback, supported && !paged, props.range),
    pages = usePagedCandles(symbol, interval, supported && paged, !!props.zoom, earliestDrawing),
    { block, retry } = paged ? pages : plain,
    candlePanes = intraday ? EMPTY : props.panes ?? (selection.candlePane ? [selection.candlePane] : EMPTY),
    indicators = useMemo<readonly StockChartIndicator[]>(
      () =>
        intraday
          ? EMPTY
          : [
              ...selectionKlineIndicators(
                { ...selection, candlePane: null },
                !!(props.grid || props.compactIndicators),
                maIndicators,
              ),
              ...candlePanes,
            ],
      [
        intraday,
        selection.overlay,
        selection.candlePane,
        props.panes?.join(","),
        props.grid,
        props.compactIndicators,
        maIndicators,
      ],
    );
  // 画线按复权口径换算（见 drawing-adjust.ts）：收盘价表取当前周期、当前口径已加载的 K 线。
  const drawingCloseMap = useMemo(
      () => drawingCloses(!intraday && block.data?.kind === "candlesticks" ? block.data.candles : []),
      [intraday, block.data],
    ),
    shownDrawings = useMemo(
      () => drawing.current.flatMap(item => drawingForChart(item as StoredDrawing, adjust, drawingCloseMap) ?? []),
      [drawing.current, adjust, drawingCloseMap],
    );
  useEffect(() => {
    if (!drawingEnabled || drawing.status !== "ready" || intraday || block.status !== "ready") return;
    if (drawing.current.some(item => needsAnchor(item as StoredDrawing, adjust, drawingCloseMap)))
      drawings.rewrite(symbol, item =>
        needsAnchor(item as StoredDrawing, adjust, drawingCloseMap)
          ? anchorDrawing(item as StoredDrawing, adjust, drawingCloseMap) as StockChartDrawing
          : item);
  }, [drawingEnabled, drawing.status, drawing.current, intraday, block.status, adjust, drawingCloseMap]);
  const overlayState = useSyncExternalStore(overlayStore.subscribe, overlayStore.getSnapshot),
    overlayItems = useMemo(
      () => resolveOverlays(overlayState, intraday ? "intraday" : "kline", symbol),
      [overlayState, intraday, symbol],
    ),
    overlays = useOverlaySeries(
      overlayItems,
      interval,
      days,
      block.data?.kind === "candlesticks" ? block.data.candles[0]?.openTimeMillis : undefined,
      intraday || chartEngine === "echarts",
    );
  useEffect(() => {
    const focus = props.focus;
    if (!focus || !paged || block.status !== "ready") return;
    if (block.data?.kind !== "candlesticks") return;
    const candles = block.data.candles;
    const zoomTo = () => {
      const first = candles.findIndex((c) => c.closeTimeMillis >= focus.start);
      const last = candles.findLastIndex((c) => c.closeTimeMillis < focus.end);
      // dataZoom 的百分比按 (根数 − 1) 取比例，与图表控制器一致。
      const axisEnd = Math.max(candles.length - 1, 1);
      if (first >= 0 && last >= first)
        props.onZoom?.({
          start: (first / axisEnd) * 100,
          end: (last / axisEnd) * 100,
        });
      props.onFocused?.();
    };
    if (candles[0] && candles[0].closeTimeMillis > focus.start) {
      // 别的翻页在途时先等它：落地后 block.data 与 loadingEarlier 都会变、重跑这里，否则会只缩放到这个月的一部分。
      if (pages.loadingEarlier) return;
      // 翻到更早的页会换掉 block.data、重跑这里；没翻出来（到头、失败）就按已有的缩放。
      let live = true;
      void pages.loadEarlier().then((more) => {
        if (live && !more) zoomTo();
      });
      return () => {
        live = false;
      };
    }
    zoomTo();
  }, [props.focus, block.status, block.data, pages.loadingEarlier]);
  const panes = useMemo(
    () =>
      intraday
        ? props.intradayPanes ??
          (selection.intradayPane ? [selection.intradayPane] : EMPTY)
        : EMPTY,
    [intraday, selection.intradayPane, props.intradayPanes?.join(",")],
  );
  // 分时副图的两份数据都由分钟 K 算出。
  const minutes = intraday && supportsInterval(capabilities, "1m"),
    needsBase = minutes && (panes.includes("volumeRatio") || props.detail),
    needsCandles =
      minutes && (panes.some((p) => p !== "volumeRatio") || props.detail);
  const { base, candles } = useIntradaySources(
    symbol,
    days,
    intraday && days > 1 && block.data?.kind === "intraday" && market
      ? latestIntradayDay(market, block.data.points)
      : null,
    stockChartOptions.volumeRatioBaseDays,
    !!needsBase,
    !!needsCandles,
  );
  const period =
    props.period ??
    (props.detail
      ? interval === "intraday"
        ? ""
        : t(`detail.kline.${DETAIL_KLINE_KEYS[interval] ?? interval}`)
      : t(`grid.intervals.${interval}`));
  // 未就绪时的标题：六宫格格内是加粗的股票名，四周期格复用图表 header 首行的几何与用词，数据到达后只在同一行后追加数值。
  const title = props.grid ? (
    <h3 className="text-sm font-semibold text-foreground">{name}</h3>
  ) : props.pendingHeader && (intraday || supported) ? (
    <h3 className="flex shrink-0 items-baseline gap-x-1.5 overflow-hidden whitespace-nowrap text-xs leading-4.5 tabular-nums">
      {intraday ? (
        <span className="font-semibold text-foreground">{name}</span>
      ) : (
        <>
          <span className="font-medium text-foreground">{period}</span>
          <span className="text-muted-foreground">{t(`detail.adjust.${adjust}`)}</span>
        </>
      )}
    </h3>
  ) : undefined;
  return (
    <BlockContent
      block={block}
      retry={retry}
      cell={props.grid}
      retryIcon={props.retryIcon}
      title={title}
      emptyText={intraday && isBeforeOpen(marketStatus) ? t("detail.beforeOpen") : undefined}
    >
      {(series) => {
        const chart = (
          <StockChart
            series={series}
            fill
            detail
            volumePane
            candleInterval={interval}
            engine={chartEngine}
            chartStyle={chartStyle}
            priceScaleMode={priceScaleMode}
            onPriceScaleModeChange={(mode) => runtime.setPriceScaleMode(mode)}
            drawings={drawingEnabled ? shownDrawings : undefined}
            drawingsEditable={editable && drawing.status === "ready"}
            drawingsHidden={drawingEnabled ? drawingsHidden : undefined}
            drawingMagnet={editable ? drawingMagnet : undefined}
            drawingTool={editable ? tool : undefined}
            selectedDrawingId={editable ? drawing.selectedDrawingId : undefined}
            {...(editable ? {
              onDrawingsChange: changeFromChart,
              onDrawingToolChange: setTool,
              onSelectedDrawingChange: (id: string | null) => drawings.select(symbol, id),
            } : {})}
            candleRange={props.range ?? (props.detail ? "recent180" : "recent60")}
            onCandleRangeChange={(range) => props.onRange?.(range)}
            candleZoomRange={props.zoom}
            onCandleZoomRangeChange={(range) => props.onZoom?.(range)}
            candleRangeMenu={props.candleRangeMenu}
            candleInitialCount={props.candleInitialCount}
            candleMarks={props.candleMarks}
            loadingEarlierCandles={pages.loadingEarlier}
            onReachStart={pages.loadEarlier}
            onCandleDblclick={(candle) => props.onCandleDblclick?.(candle)}
            intradayDays={intraday ? days : 1}
            indicators={indicators}
            intradayPanes={panes}
            intradayVolumeBasePoints={base.block.data}
            intradayIndicatorCandles={candles.block.data}
            // 列表/多栏面板在选中副图后才请求这两份数据：加载中先占位，避免版面先只有主图再插入副图。详情页随图预载，保持原样。
            intradayVolumeBaseLoading={!props.detail && base.block.status === "loading"}
            intradayIndicatorCandlesLoading={!props.detail && candles.block.status === "loading"}
            pricePrecision={watchlistPriceDigits(symbol, quote?.type)}
            previousClose={
              intraday && quote ? intradayReferenceClose(quote.close, quote.change, quote.prev_close) : null
            }
            // 六宫格从列表报价读取流通股本，详情页的分时区间统计也需要股本。
            floatShares={props.security?.float_a_shares ?? finiteDecimal(props.quote?.float_a_shares)}
            averagePrice={showsIntradayVwap(quote)}
            rangeStats={!props.grid}
            overlays={overlays}
            overlayStyle={overlayState.style ?? "line"}
            showIntradayVwap={intraday && showsIntradayVwap(quote)}
            gridNavigation={props.grid}
            interactive={props.interactive ?? true}
            expandedCandleHeader={props.expanded}
            detailName={name}
            detailPeriod={period}
            detailAdjust={intraday ? undefined : adjust}
            description={
              props.description ??
              t("grid.chartAria", {
                name,
                symbol: formatWatchlistSymbol(symbol),
                interval: t(`grid.intervals.${interval}`),
              })
            }
          />
        );
        // 没有自定义外壳时用 contents 包一层，只为接双击，不参与布局。
        const body =
          props.chartClassName || props.onOpen ? (
            <div
              className={props.chartClassName ?? "contents"}
              onDoubleClick={props.onOpen}
            >
              {editable && <DrawingToolbar
                tool={tool} pick={setTool}
                magnet={drawingMagnet} setMagnet={runtime.setDrawingMagnet}
                locked={drawingsHidden ? undefined : selected?.locked}
                toggleLock={() => {
                  if (selected) apply(current => current.map(item => item.id === selected.id ? { ...item, locked: !item.locked } : item));
                }}
                remove={() => apply(current => current.filter(item => item.id !== selected?.id))}
                hidden={drawingsHidden}
                toggleHidden={() => { setTool(null); runtime.setDrawingsHidden(!drawingsHidden); }}
                count={drawing.current.length} ready={drawing.status === "ready"}
                failed={drawing.status === "error"} retry={() => { void drawings.load(symbol); }}
                clear={() => apply(() => [])}
                canUndo={!!drawing.past.length} canRedo={!!drawing.future.length}
                history={apply}
              />}
              {editable ? <div className="flex min-h-0 min-w-0 flex-1"
                onKeyDown={event => {
                  // 图表壳本身聚焦时才让组合键影响历史，输入框和工具栏保持自己的键盘行为。
                  if (!(event.target instanceof HTMLElement) || !event.target.classList.contains("stock-chart-shell")) return;
                  const action = drawingHistoryKey(event);
                  if (!action) return;
                  event.preventDefault();
                  event.stopPropagation();
                  apply(action);
                }}>{chart}</div> : chart}
            </div>
          ) : (
            chart
          );
        return (
          <>
            {body}
            {props.footer}
          </>
        );
      }}
    </BlockContent>
  );
}
