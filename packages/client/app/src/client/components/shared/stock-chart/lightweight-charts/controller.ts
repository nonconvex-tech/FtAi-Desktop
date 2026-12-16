import type {
  AutoscaleInfoProvider,
  BarData,
  CandlestickData,
  HistogramData,
  IChartApi,
  ISeriesApi,
  ISeriesMarkersPluginApi,
  LineData,
  MouseEventParams,
  SeriesMarker,
  SeriesType,
  Time,
  UTCTimestamp,
  WhitespaceData,
} from "lightweight-charts";
import type {
  StockChartPriceScaleMode,
  StockChartStyle,
} from "@ftai/plugin-sdk/app";
import { isMinuteInterval, type StockCandlestick } from "@ftai/market-data";
import {
  calculateMacdCrosses,
  candleRangeIndices,
  calculateStockIndicators,
  type StockCandleRange,
  type StockCandleZoomRange,
  type StockIndicatorLine,
  type StockIndicatorResult,
} from "@/lib/stock-chart-data";
import type { StockChartPorts } from "../controller";
import {
  createStockChartModel,
  isCandleZoomEnabled,
  stockIndicatorLineLabel,
} from "../model";
import { MARKET_BAR_OPACITY, cssColor, lineColorVariable } from "../colors";
import { createMarkPopover } from "../mark-popover";
import {
  DRAG_DBLCLICK_GUARD_MS,
  DRAG_THRESHOLD_PX,
  KEYBOARD_ZOOM_STEP,
  MAX_BAR_SPACE_PX,
  PLOT_LEFT_PX,
  RIGHT_OFFSET_PX,
  ZOOM_REPORT_DELAY_MS,
  PRICE_AXIS_MARGIN,
  resolveStockChartInput,
  stockChartInputKeys,
  type IndicatorInfoKey,
  type ResolvedStockChartInput,
  type StockChartGeometry,
  type StockChartInput,
  type StockChartText,
} from "../types";
import {
  anchorShift,
  fromChartTime,
  logicalRangeToZoom,
  tailUpdateStart,
  toChartTime,
  zoomToLogicalRange,
  type ChartBar,
} from "./data";

type LightweightChartsModule = typeof import("lightweight-charts");

/** TradingView 风格外壳要的状态：左上图例的内容与价格轴是否自动缩放。 */
export interface TvChartState {
  /** 名称、周期与复权口径。 */
  title: readonly string[];
  ohlc: {
    open: string;
    high: string;
    low: string;
    close: string;
    change: string;
    direction: "up" | "down";
  } | null;
  /** 主图上叠加的指标（每组一行）与叠在主图底部的成交量。 */
  rows: readonly {
    key: string;
    infoKey: IndicatorInfoKey;
    items: readonly { label: string; value: string; color: string }[];
  }[];
  autoScale: boolean;
}

/**
 * Lightweight Charts 基座（界面上叫 TradingView）：和 KLineChart 一样只画详情 K 线，对外接口与另外两个控制器相同。
 *
 * 两种模式与 isCandleZoomEnabled 同一判断：
 * - 可缩放（详情页、分栏、底部面板）：整条轴装进图表，时间范围只决定初始窗口；
 * - 只读（六宫格）：只装所选范围内的 K 线并铺满，关掉拖动与缩放，不往前翻页。
 *
 * 数据流：图表只是 `series` 的投影。末尾改写或追加走 `update()`；其余变化（往前补页、轮询修正）
 * 整体 `setData()`，再按视窗左缘那根 K 线把逻辑区间平移回去（见 anchorShift），屏幕不跳。
 *
 * 外观按 TradingView：整套 `--tv-*` 配色、主图可换画法与价格轴模式、成交量叠在主图底部。
 * 头部换成 TV 式图例，由外壳按 onTvState 画在与另外两个基座同高的标题区里。
 * 不做画线与最高/最低价标注（产品约束，见需求文档）。
 */

const MIN_BAR_SPACING_PX = 0.1;
/** 视窗左缘离第一根不到这么多根时请调用方往前补页。 */
const REACH_START_BARS = 5;
/** 主图与每个副图的高度比。 */
const MAIN_PANE_STRETCH = 3;
/** 副图头部（图例）离窗格顶边的距离与行高：外壳用 leading-4、不换行的单行画它（StockChart.tsx）。 */
const PANE_HEADER_TOP_PX = 2;
const PANE_HEADER_HEIGHT_PX = 16;
// 价格轴在窗格顶部按像素让出整条图例，窄副图也不会把曲线画到图例上；改图例行高或位置时两处一起改。
const reservePaneLegend: AutoscaleInfoProvider = (baseImplementation) => {
  const info = baseImplementation();
  if (!info) return null;
  return {
    ...info,
    margins: {
      above: Math.max(info.margins?.above ?? 0, PANE_HEADER_TOP_PX + PANE_HEADER_HEIGHT_PX),
      below: info.margins?.below ?? 0,
    },
  };
};
/** 指针落在有标记的那根 K 线、最高价上方这么多像素内算悬停在标记上。 */
const MARK_HOVER_PX = 28;
const MARK_ID_PREFIX = "mark:";
/** 成交量叠在主图底部，占主图高度的这一比例；主图价格相应让出底部。 */
const VOLUME_SCALE_ID = "volume";
const VOLUME_OVERLAY_TOP = 0.8;
const MAIN_MARGINS_WITH_VOLUME = { top: PRICE_AXIS_MARGIN, bottom: 0.25 };
const MAIN_MARGINS = { top: PRICE_AXIS_MARGIN, bottom: PRICE_AXIS_MARGIN };

let modulePromise: Promise<LightweightChartsModule> | undefined;
/** 按需加载：只有用户切到这个基座时才下载这份代码。 */
function loadLightweightCharts(): Promise<LightweightChartsModule> {
  modulePromise ??= import("lightweight-charts");
  return modulePromise;
}

function sortedCandles(input: ResolvedStockChartInput): StockCandlestick[] {
  return input.series.kind === "candlesticks"
    ? [...input.series.candles].sort(
        (left, right) => left.closeTimeMillis - right.closeTimeMillis,
      )
    : [];
}

/** 时间取收盘时刻，与另外两个基座、键盘光标及标记落根的口径一致。 */
function toChartBar(candle: StockCandlestick): ChartBar {
  return {
    time: toChartTime(candle.closeTimeMillis),
    open: candle.open.toNumber(),
    high: candle.high.toNumber(),
    low: candle.low.toNumber(),
    close: candle.close.toNumber(),
    volume: candle.volume.toNumber(),
  };
}

const chartTime = (time: number) => time as UTCTimestamp;
const formatPrice = (value: number | null | undefined, digits: number) =>
  value === null || value === undefined || !Number.isFinite(value)
    ? "—"
    : value.toFixed(digits);
/** 主图叠加指标按组成一行：各条均线同一行，其余指标各自一行。 */
function overlayGroup(line: StockIndicatorLine): IndicatorInfoKey {
  if (line.indicator.startsWith("EMA")) return "EMA";
  if (line.indicator.startsWith("MA")) return "MA";
  return line.indicator as IndicatorInfoKey;
}

type MainData = CandlestickData | BarData | LineData;

const EMPTY_INDICATORS: StockIndicatorResult = {
  overlays: [],
  volumeOverlays: [],
  panes: [],
};

/** 指标系列的结构指纹：K 线数量跨过预热阈值导致某条线增删时，需要重建对应系列。 */
function indicatorStructureKey(result: StockIndicatorResult): string {
  const overlays = result.overlays
    .map((line) => `${line.indicator}:${line.line}`)
    .join(",");
  const panes = result.panes
    .map(
      (pane) =>
        `${pane.indicator}(${pane.lines
          .map((line) => `${line.indicator}:${line.line}`)
          .join(",")})`,
    )
    .join(";");
  return `${overlays}|${panes}`;
}

export function createLightweightChartController(
  input: StockChartInput,
  text: StockChartText,
  ports: StockChartPorts,
) {
  let raw = input;
  let props = resolveStockChartInput(input);
  // allCandles 是完整序列（指标在它上面算，保证预热）；交给图表的是从 offset 起到末尾的那段。
  let allCandles = sortedCandles(props);
  let offset = visibleStart(allCandles);
  let candles = allCandles.slice(offset);
  let bars = candles.map(toChartBar);
  let lib: LightweightChartsModule | undefined;
  let chart: IChartApi | null = null;
  let main: ISeriesApi<SeriesType> | null = null;
  let mainStyle: StockChartStyle | null = null;
  let markers: ISeriesMarkersPluginApi<Time> | null = null;
  /** 指标系列与它们对应的取值；数据随 K 线重算后按最新指标结果动态取值，避免闭包滞留旧值。 */
  let auxiliary: {
    series: ISeriesApi<"Line" | "Histogram">;
    pick: (
      result: StockIndicatorResult,
      index: number,
    ) => LineData | HistogramData | WhitespaceData;
  }[] = [];
  let auxiliaryKey = "";
  /** MACD 金叉、死叉标记挂在 DIF 线上；随指标系列一起重建，数据随 fillIndicators 刷新。 */
  let macdCrossMarkers: ISeriesMarkersPluginApi<Time> | null = null;
  /** 副图指标 → 它在图表里的窗格下标（成交量叠在主图，不占窗格）。 */
  let paneIndexOf = new Map<string, number>();
  let container: HTMLElement | undefined;
  let disposed = false;
  let activeIndex: number | null = null;
  // 视窗变化的回调在下一帧才发出：程序化改视窗时计数加一，同一帧里它的回调发完后再减回去，
  // 这期间不回报缩放，免得把调用方的「未缩放」覆盖掉（见 withSilence）。
  let silent = 0;
  let zoomTimer: ReturnType<typeof setTimeout> | undefined;
  let lastReportedZoom: StockCandleZoomRange | null = null;
  let resizeObserver: ResizeObserver | undefined;
  let themeObserver: MutationObserver | undefined;
  let pointerDownAt: { x: number; y: number } | undefined;
  let lastDragAt = -Infinity;
  let publishFrame = 0;
  let dataVersion = 0;
  let indicatorCache: { version: number; result: StockIndicatorResult } | null =
    null;
  const colorCache = new Map<string, string>();
  function themeColor(variable: string, opacity = 1) {
    const key = `${variable}|${opacity}`;
    let value = colorCache.get(key);
    if (value === undefined) {
      value = cssColor(variable, opacity);
      colorCache.set(key, value);
    }
    return value;
  }
  let compactFormat: Intl.NumberFormat | undefined;
  function compactNumber(value: number) {
    compactFormat ??= new Intl.NumberFormat(text.locale, {
      notation: "compact",
      maximumFractionDigits: 2,
    });
    return compactFormat.format(value);
  }
  const markPopover = createMarkPopover(ports);
  let shownMark: number | null = null;
  const geometry: StockChartGeometry = {
    headerHeight: 0,
    paneHeaderHeights: new Map(),
  };
  let model = createStockChartModel(props, text, geometry);

  function zoomable() {
    return isCandleZoomEnabled(props);
  }
  function minuteInterval() {
    return isMinuteInterval(props.candleInterval ?? "1d");
  }
  /** 与 ECharts 基座模型的可见 K 线同一口径，十字线下标才对得上它的头部。 */
  function visibleStart(sorted: readonly StockCandlestick[]) {
    const indices = candleRangeIndices(
      sorted,
      Math.max(0, Math.floor(props.candleWarmup)),
      isCandleZoomEnabled(props) ? "all" : props.candleRange,
    );
    return indices[0] ?? 0;
  }

  function indicators(): StockIndicatorResult {
    if (indicatorCache?.version !== dataVersion)
      indicatorCache = {
        version: dataVersion,
        result:
          props.indicatorData === undefined
            ? calculateStockIndicators(allCandles, props.indicators)
            : (props.indicatorData ?? EMPTY_INDICATORS),
      };
    return indicatorCache.result;
  }

  function lineValue(line: StockIndicatorLine | undefined, index: number) {
    const value = line?.values[index + offset];
    return value === null || value === undefined || !Number.isFinite(value)
      ? null
      : value;
  }

  /** 图例：十字线所在那根（没有时是最新一根）的 OHLC、对前一根收盘的涨跌，以及主图叠加的各组指标。 */
  function legend(): TvChartState {
    const index =
      activeIndex ?? (candles.length > 0 ? candles.length - 1 : null);
    const candle = index === null ? undefined : candles[index];
    const previous = allCandles[offset + (index ?? 0) - 1];
    let ohlc: TvChartState["ohlc"] = null;
    if (candle && index !== null) {
      const close = candle.close.toNumber();
      const base = previous ? previous.close.toNumber() : candle.open.toNumber();
      const change = close - base;
      const sign = change > 0 ? "+" : "";
      ohlc = {
        open: formatPrice(candle.open.toNumber(), props.pricePrecision),
        high: formatPrice(candle.high.toNumber(), props.pricePrecision),
        low: formatPrice(candle.low.toNumber(), props.pricePrecision),
        close: formatPrice(close, props.pricePrecision),
        change: `${sign}${change.toFixed(props.pricePrecision)} (${sign}${base === 0 ? "0.00" : ((change / base) * 100).toFixed(2)}%)`,
        direction: change < 0 ? "down" : "up",
      };
    }
    const groups = new Map<IndicatorInfoKey, TvChartState["rows"][number]["items"][number][]>();
    if (index !== null)
      for (const line of indicators().overlays) {
        const group = overlayGroup(line);
        const items = groups.get(group) ?? [];
        items.push({
          label: stockIndicatorLineLabel(text.t, line),
          value: formatPrice(lineValue(line, index), props.pricePrecision),
          color: themeColor(lineColorVariable(line.indicator, line.line)),
        });
        groups.set(group, items);
      }
    const rows: TvChartState["rows"][number][] = [...groups].map(
      ([group, items]) => ({ key: group, infoKey: group, items }),
    );
    const volume = indicators().panes.find((pane) => pane.indicator === "VOL");
    if (volume && index !== null)
      rows.push({
        key: "VOL",
        infoKey: "VOL",
        items: volume.lines.map((line, lineIndex) => {
          const value = lineValue(line, index);
          return {
            label: stockIndicatorLineLabel(text.t, line),
            value: value === null ? "—" : compactNumber(value),
            color:
              lineIndex === 0
                ? themeColor("--tv-foreground")
                : themeColor(lineColorVariable(line.indicator, line.line)),
          };
        }),
      });
    const adjust = props.detailAdjust
      ? text.t(`stockChart.header.adjust.${props.detailAdjust}`)
      : "";
    return {
      title: [props.detailName || props.description, props.detailPeriod, adjust].filter(Boolean),
      ohlc,
      rows,
      autoScale: chart?.priceScale("right").options().autoScale ?? true,
    };
  }

  /**
   * 副图头部的内容取共用模型的，位置换成本库各窗格在外壳里的实际位置（窗格由图表库排版，DOM 读出来才准）；
   * 成交量叠在主图，它的读数进图例，不画副图头部。主图头部由外壳按 TV 图例画，这里不发。
   * 图表库在下一帧才排好窗格，所以排版变化后排进下一帧发布。
   */
  function publish() {
    if (disposed) return;
    const view = model.view(activeIndex);
    const panes = chart?.panes() ?? [];
    const base = container?.getBoundingClientRect();
    const detailPaneHeaders = view.detailPaneHeaders.flatMap((header) => {
      const paneIndex = paneIndexOf.get(header.indicator);
      const element =
        paneIndex === undefined ? null : panes[paneIndex]?.getHTMLElement();
      if (!element || !base || !container) return [];
      const rect = element.getBoundingClientRect();
      const top = container.offsetTop + rect.top - base.top;
      return [{ ...header, top: top + PANE_HEADER_TOP_PX, bodyTop: top, bodyHeight: rect.height }];
    });
    ports.onView({
      ...view,
      plotLeft: PLOT_LEFT_PX,
      plotRight: chart?.priceScale("right").width() ?? 0,
      detailHeader: null,
      detailPaneHeaders,
      detailVolumeHeader: null,
    });
    ports.onTvState?.(legend());
  }
  function schedulePublish() {
    if (disposed) return;
    cancelAnimationFrame(publishFrame);
    publishFrame = requestAnimationFrame(publish);
  }

  function withSilence(action: () => void) {
    silent += 1;
    try {
      action();
    } finally {
      requestAnimationFrame(() => {
        silent -= 1;
      });
    }
  }

  /** 主图一根的数据：涨跌按收盘对开盘（平盘算涨），颜色逐根写，不依赖图表库自己的判定。 */
  function mainData(bar: ChartBar): MainData {
    const time = chartTime(bar.time);
    const style = props.chartStyle;
    if (style === "line" || style === "area" || style === "baseline")
      return { time, value: bar.close };
    const up = bar.close >= bar.open;
    const color = themeColor(up ? "--tv-up" : "--tv-down");
    const ohlc = { time, open: bar.open, high: bar.high, low: bar.low, close: bar.close };
    if (style === "bars") return { ...ohlc, color };
    return {
      ...ohlc,
      // 空心 K 线：涨的实体留空，只画边框与影线。
      color: style === "hollowCandles" && up ? "rgba(0, 0, 0, 0)" : color,
      borderColor: color,
      wickColor: color,
    };
  }

  /** 基线画法以视窗前一根（视窗从第一根起时用第一根）的收盘为基准，随拖动更新。 */
  function baselineValue() {
    const range = chart?.timeScale().getVisibleLogicalRange();
    const index = Math.max(0, Math.min(Math.floor(range?.from ?? 0) - 1, bars.length - 1));
    return bars[index]?.close ?? 0;
  }

  /** 按当前画法建主图系列；先建后删避免 0 号窗格短暂变空被回收，并置于最底层让叠加指标画在上方。 */
  function createMain() {
    if (!chart || !lib) return;
    const library = lib;
    const previousMain = main;
    const style = props.chartStyle;
    const common = {
      priceLineVisible: true,
      lastValueVisible: true,
      priceLineStyle: library.LineStyle.Dotted,
      // 价格轴刻度与最新价标签按品种位数（ETF 三位）。
      priceFormat: { type: "price" as const, precision: props.pricePrecision, minMove: 10 ** -props.pricePrecision },
    };
    const up = themeColor("--tv-up");
    const down = themeColor("--tv-down");
    const line = themeColor("--tv-line");
    const nextMain =
      style === "bars"
        ? chart.addSeries(library.BarSeries, { ...common, thinBars: false }, 0)
        : style === "line"
          ? chart.addSeries(library.LineSeries, { ...common, color: line, lineWidth: 2 }, 0)
          : style === "area"
            ? chart.addSeries(
                library.AreaSeries,
                {
                  ...common,
                  lineColor: line,
                  lineWidth: 2,
                  topColor: themeColor("--tv-line", 0.28),
                  bottomColor: themeColor("--tv-line", 0.02),
                },
                0,
              )
            : style === "baseline"
              ? chart.addSeries(
                  library.BaselineSeries,
                  {
                    ...common,
                    baseValue: { type: "price", price: baselineValue() },
                    topLineColor: up,
                    topFillColor1: themeColor("--tv-up", 0.28),
                    topFillColor2: themeColor("--tv-up", 0.05),
                    bottomLineColor: down,
                    bottomFillColor1: themeColor("--tv-down", 0.05),
                    bottomFillColor2: themeColor("--tv-down", 0.28),
                  },
                  0,
                )
              : chart.addSeries(library.CandlestickSeries, common, 0);
    nextMain.setData(bars.map(mainData));
    if (previousMain) {
      markers?.detach();
      markers = null;
      chart.removeSeries(previousMain);
    }
    // 主图始终排在 0 号窗格最底层（索引 0），防止切换画法后主图盖住均线/布林等叠加指标，并保持主图价格格式。
    nextMain.setSeriesOrder(0);
    main = nextMain;
    mainStyle = style;
    applyPriceScale();
    drawMarks();
  }

  function applyPriceScale() {
    if (!chart || !lib) return;
    const modes: Record<StockChartPriceScaleMode, number> = {
      normal: lib.PriceScaleMode.Normal,
      percentage: lib.PriceScaleMode.Percentage,
      logarithmic: lib.PriceScaleMode.Logarithmic,
    };
    const hasVolume = indicators().panes.some((pane) => pane.indicator === "VOL");
    chart.priceScale("right").applyOptions({
      mode: modes[props.priceScaleMode],
      scaleMargins: hasVolume ? MAIN_MARGINS_WITH_VOLUME : MAIN_MARGINS,
    });
    // 新建窗格的价格轴沿用主图当时的边距：从成交量（主图底部留 25% 给量柱）切到副图指标时，
    // 副图会带着这 25% 底部留白。副图边距每次单独设，不随主图是否叠加成交量变化。
    for (let index = 1; index < chart.panes().length; index++)
      chart.priceScale("right", index).applyOptions({ scaleMargins: MAIN_MARGINS });
  }

  /**
   * 按当前选择重建全部指标系列：主图叠加线；成交量（含均线）叠在主图底部、用自己的隐藏价格轴；
   * 其余每个副图一个窗格。选择、文案、主题变化或指标线结构增删时整体重建。
   */
  function createIndicators() {
    if (!chart || !lib) return;
    macdCrossMarkers?.detach();
    macdCrossMarkers = null;
    for (const item of auxiliary) chart.removeSeries(item.series);
    auxiliary = [];
    paneIndexOf = new Map();
    const library = lib;
    const result = indicators();
    auxiliaryKey = indicatorStructureKey(result);
    const quiet = {
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    };
    // 同一价格轴的系列共用刻度格式：量、额的均线也要用缩写格式。
    const volumeFormat = {
      type: "custom" as const,
      formatter: compactNumber,
      minMove: 1,
    };
    const addLine = (
      line: StockIndicatorLine,
      paneIndex: number,
      resolve: (current: StockIndicatorResult) => StockIndicatorLine | undefined,
      extra: { volumeStyle?: boolean; priceScaleId?: string; autoscaleInfoProvider?: AutoscaleInfoProvider } = {},
    ) => {
      const series = chart!.addSeries(
        library.LineSeries,
        {
          ...quiet,
          color: themeColor(lineColorVariable(line.indicator, line.line)),
          lineWidth: 1,
          ...(extra.volumeStyle ? { priceFormat: volumeFormat } : {}),
          ...(extra.priceScaleId ? { priceScaleId: extra.priceScaleId } : {}),
          ...(extra.autoscaleInfoProvider ? { autoscaleInfoProvider: extra.autoscaleInfoProvider } : {}),
        },
        paneIndex,
      );
      auxiliary.push({
        series,
        pick: (current, index) => {
          const value = lineValue(resolve(current), index);
          const time = chartTime(bars[index]!.time);
          return value === null ? { time } : { time, value };
        },
      });
      return series;
    };
    result.overlays.forEach((line, overlayIndex) =>
      addLine(line, 0, (current) => current.overlays[overlayIndex]),
    );
    let nextPane = 1;
    for (const pane of result.panes) {
      const overlay = pane.indicator === "VOL";
      const paneIndex = overlay ? 0 : nextPane++;
      if (!overlay) paneIndexOf.set(pane.indicator, paneIndex);
      const volumeStyle = overlay || pane.indicator === "AMOUNT";
      const paneOptions = overlay
        ? { priceScaleId: VOLUME_SCALE_ID }
        : { autoscaleInfoProvider: reservePaneLegend };
      pane.lines.forEach((line, lineIndex) => {
        const resolve = (current: StockIndicatorResult) =>
          current.panes.find((item) => item.indicator === pane.indicator)
            ?.lines[lineIndex];
        // 量柱按那根 K 线的涨跌着色，MACD 柱按正负着色。
        if (line.line === "histogram" || (volumeStyle && lineIndex === 0)) {
          const series = chart!.addSeries(
            library.HistogramSeries,
            {
              ...quiet,
              priceFormat: volumeStyle
                ? volumeFormat
                : { type: "price", precision: 2, minMove: 0.01 },
              ...paneOptions,
            },
            paneIndex,
          );
          auxiliary.push({
            series,
            pick: (current, index) => {
              const value = lineValue(resolve(current), index);
              const bar = bars[index]!;
              const time = chartTime(bar.time);
              if (value === null) return { time };
              const up = volumeStyle ? bar.close >= bar.open : value >= 0;
              return {
                time,
                value,
                // 量柱不透明，与 K 线同色；MACD 柱沿用指标柱的不透明度。
                color: themeColor(
                  up ? "--tv-up" : "--tv-down",
                  volumeStyle ? 1 : MARKET_BAR_OPACITY,
                ),
              };
            },
          });
        } else {
          const series = addLine(line, paneIndex, resolve, { volumeStyle, ...paneOptions });
          if (pane.indicator === "MACD" && line.line === "dif")
            macdCrossMarkers = library.createSeriesMarkers(series, []);
        }
      });
    }
    if (result.panes.some((pane) => pane.indicator === "VOL"))
      chart.priceScale(VOLUME_SCALE_ID).applyOptions({
        scaleMargins: { top: VOLUME_OVERLAY_TOP, bottom: 0 },
      });
    applyPriceScale();
    const panes = chart.panes();
    panes[0]?.setStretchFactor(MAIN_PANE_STRETCH);
    for (const pane of panes.slice(1)) pane.setStretchFactor(1);
    fillIndicators(result);
    schedulePublish();
  }

  function fillIndicators(currentResult?: StockIndicatorResult) {
    if (!chart || !lib) return;
    const result = currentResult ?? indicators();
    if (indicatorStructureKey(result) !== auxiliaryKey) {
      createIndicators();
      return;
    }
    for (const item of auxiliary)
      item.series.setData(bars.map((_bar, index) => item.pick(result, index)));
    drawMacdCrosses(result);
  }

  /**
   * MACD 金叉、死叉：与另外两个基座同一判定（calculateMacdCrosses），金叉在 DIF 下方画涨色上箭头，
   * 死叉在上方画跌色下箭头。交叉按完整序列算，只标图表上那一段（offset 之后）的。
   */
  function drawMacdCrosses(result: StockIndicatorResult) {
    if (!macdCrossMarkers) return;
    const lines = result.panes.find((pane) => pane.indicator === "MACD")?.lines;
    const dif = lines?.find((line) => line.line === "dif")?.values;
    const dea = lines?.find((line) => line.line === "dea")?.values;
    const items: SeriesMarker<Time>[] = !dif || !dea
      ? []
      : calculateMacdCrosses(dif, dea).flatMap(({ index, kind }) => {
          const bar = bars[index - offset];
          if (!bar) return [];
          const golden = kind === "golden";
          return [{
            time: chartTime(bar.time),
            position: golden ? "belowBar" : "aboveBar",
            shape: golden ? "arrowUp" : "arrowDown",
            color: themeColor(golden ? "--tv-up" : "--tv-down"),
            size: 0.5,
          }];
        });
    macdCrossMarkers.setMarkers(items);
  }

  function options() {
    const border = themeColor("--tv-border");
    const crosshair = themeColor("--tv-crosshair");
    // 十字线坐标标签与 ECharts、KLineChart 同一灰色，切换基座时不变色。
    const label = themeColor("--market-crosshair-label");
    const fontFamily = getComputedStyle(document.documentElement).fontFamily;
    const crosshairLine = {
      color: crosshair,
      width: 1 as const,
      style: lib!.LineStyle.LargeDashed,
      labelBackgroundColor: label,
    };
    const grid = themeColor("--tv-grid");
    return {
      layout: {
        background: { color: themeColor("--tv-background") },
        textColor: themeColor("--tv-foreground"),
        fontFamily,
        fontSize: 11,
        attributionLogo: true,
        panes: { separatorColor: border, enableResize: false },
      },
      grid: { vertLines: { color: grid }, horzLines: { color: grid } },
      rightPriceScale: { borderColor: border },
      timeScale: { borderColor: border },
      crosshair: {
        mode: lib!.CrosshairMode.Normal,
        vertLine: crosshairLine,
        horzLine: crosshairLine,
      },
    };
  }

  /** 坐标轴的时间已平移到上海时区（见 toChartTime），按 UTC 读出来就是交易所的钟点。 */
  function tickMark(time: Time, type: number): string {
    const date = new Date((time as number) * 1000);
    const library = lib!;
    const format = (options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(text.locale, { ...options, timeZone: "UTC" }).format(date);
    if (type === library.TickMarkType.Year) return format({ year: "numeric" });
    if (type === library.TickMarkType.Month) return format({ month: "short" });
    if (type === library.TickMarkType.DayOfMonth) return format({ day: "numeric" });
    return format({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  }
  function crosshairTime(time: Time): string {
    const date = new Date((time as number) * 1000);
    return new Intl.DateTimeFormat(text.locale, {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      ...(minuteInterval()
        ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" as const }
        : {}),
    }).format(date);
  }

  function interactionOptions() {
    const enabled = zoomable();
    return {
      handleScroll: enabled,
      handleScale: enabled,
      timeScale: {
        timeVisible: minuteInterval(),
        secondsVisible: false,
      },
      // 不设 priceFormatter：它会盖过各系列自己的 priceFormat，量、额的万/亿缩写就没了。
      localization: { locale: text.locale, timeFormatter: crosshairTime },
    };
  }

  function applyInitialWindow() {
    if (!chart || bars.length === 0) return;
    const timeScale = chart.timeScale();
    const width = timeScale.width();
    if (width <= 0) return;
    withSilence(() => {
      // 只读：截好的那段全部铺满。
      if (!zoomable()) {
        timeScale.fitContent();
        lastReportedZoom = null;
        return;
      }
      const zoom = props.candleZoomRange;
      if (zoom) {
        timeScale.setVisibleLogicalRange(zoomToLogicalRange(zoom, bars.length));
        lastReportedZoom = zoom;
        return;
      }
      const count =
        props.candleInitialCount ??
        candleRangeIndices(candles, 0, props.candleRange).length;
      // 扣掉右侧留白再铺：与另外两个基座一样恰好露出 count 根，切换基座时左缘对得上。
      const barSpacing = Math.max((width - RIGHT_OFFSET_PX) / Math.max(count, 1), MIN_BAR_SPACING_PX);
      timeScale.applyOptions({ barSpacing });
      // 不用 scrollToRealTime：它固定带 400ms 滚动动画，每次挂载、换周期图都要滑半秒才停，切基座显得慢。
      // 也不能取 rightOffset 选项：用了 rightOffsetPixels 时它仍是 0，最新一根会贴着价格轴；按 8px 换成根数一步到位。
      timeScale.scrollToPosition(RIGHT_OFFSET_PX / barSpacing, false);
      lastReportedZoom = null;
    });
  }

  function visibleRangeChange(range: { from: number; to: number } | null) {
    if (!range || disposed) return;
    if (props.chartStyle === "baseline" && main)
      main.applyOptions({ baseValue: { type: "price", price: baselineValue() } });
    // 拖动价格轴会关掉自动缩放，右下角的 auto 跟着灭。
    schedulePublish();
    if (!zoomable()) return;
    // 最新一根不能拖离右缘超过 8px。fixRightEdge 会把右侧空隙压成 0，所以不用它，在这里按当前柱宽夹回去；
    // 已有 K 线铺不满图宽时（range.from <= 0），fixLeftEdge 会把视窗顶回左缘，跳过右缘夹紧以免阻塞 onReachStart 与 onZoom。
    const timeScale = chart?.timeScale();
    const width = timeScale?.width() ?? 0;
    if (timeScale && width > 0 && range.from > 0 && range.to > range.from) {
      const visibleBars = range.to - range.from;
      const maxOffset = Math.max(
        (RIGHT_OFFSET_PX * visibleBars) / width,
        visibleBars - bars.length,
      );
      if (timeScale.scrollPosition() > maxOffset + 1e-6) {
        timeScale.scrollToPosition(maxOffset, false);
        return;
      }
    }
    // 往前翻页交给调用方的分页器（去重、在途、退避与到头都由它判断），补进来的页经 update 整体重载。
    if (range.from < REACH_START_BARS) ports.onReachStart?.();
    if (silent > 0) return;
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => {
      zoomTimer = undefined;
      const current = chart?.timeScale().getVisibleLogicalRange();
      const zoom = current ? logicalRangeToZoom(current, bars.length) : null;
      if (!zoom || disposed) return;
      lastReportedZoom = zoom;
      props = { ...props, candleZoomRange: zoom };
      ports.onZoom?.(zoom);
    }, ZOOM_REPORT_DELAY_MS);
  }

  function sliceCandles(sorted: StockCandlestick[]) {
    const previous = bars;
    allCandles = sorted;
    offset = visibleStart(sorted);
    candles = sorted.slice(offset);
    bars = candles.map(toChartBar);
    dataVersion += 1;
    return previous;
  }

  /** 把新的 K 线交给图表：能增量就 update，不能就整体重载并保持视角（只读时回到铺满）。 */
  function applyCandles(next: StockCandlestick[]) {
    const previous = sliceCandles(next);
    if (!chart || !main) return;
    const start = tailUpdateStart(previous, bars);
    if (start !== null) {
      for (let index = start; index < bars.length; index += 1)
        main.update(mainData(bars[index]!));
      const result = indicators();
      if (indicatorStructureKey(result) !== auxiliaryKey) createIndicators();
      else {
        for (let index = start; index < bars.length; index += 1)
          for (const item of auxiliary)
            item.series.update(item.pick(result, index));
      }
      if (!zoomable() && bars.length !== previous.length) applyInitialWindow();
      return;
    }
    const range = chart.timeScale().getVisibleLogicalRange();
    const shift =
      range && zoomable() && previous.length > 0
        ? anchorShift(
            previous.map((bar) => bar.time),
            bars.map((bar) => bar.time),
            range.from,
          )
        : null;
    withSilence(() => {
      main!.setData(bars.map(mainData));
      fillIndicators();
      if (range && shift !== null)
        chart!.timeScale().setVisibleLogicalRange({
          from: range.from + shift,
          to: range.to + shift,
        });
    });
    if (!range || shift === null) applyInitialWindow();
  }

  /**
   * 外部事件标记（如除权除息）：落根规则与另外两个基座共用 model.renderedMarks。
   * 用图表库自带的方块标记，字画在方块旁；悬停判断见 markHover。
   */
  function drawMarks() {
    if (!main || !lib) return;
    shownMark = null;
    markPopover.close();
    const color = themeColor("--market-event");
    const items: SeriesMarker<Time>[] = model.renderedMarks().map(
      ({ candle, marks }, index) => ({
        id: `${MARK_ID_PREFIX}${index}`,
        time: chartTime(toChartTime(candle.closeTimeMillis)),
        position: "aboveBar",
        shape: "square",
        color,
        text: [...new Set(marks.map((mark) => mark.label))].join(""),
      }),
    );
    if (markers) markers.setMarkers(items);
    else markers = lib.createSeriesMarkers(main, items);
  }

  /**
   * 指针在标记上时打开浮层。优先用图表库给的 hoveredObjectId；它没给时退回几何判断：
   * 指针所在那根 K 线有标记、且落在它最高价上方 MARK_HOVER_PX 以内。
   * 事件坐标相对主图窗格，主图排在容器最上方、从左缘起，即相对容器。
   */
  function markHover(param: MouseEventParams<Time>) {
    if (!container || !param.point || param.paneIndex !== 0) {
      if (shownMark !== null) {
        shownMark = null;
        markPopover.scheduleHide();
      }
      return;
    }
    const rendered = model.renderedMarks();
    let index: number | null = null;
    const id = param.hoveredObjectId;
    if (typeof id === "string" && id.startsWith(MARK_ID_PREFIX))
      index = Number(id.slice(MARK_ID_PREFIX.length));
    else if (typeof param.time === "number" && main) {
      const closeTime = fromChartTime(param.time);
      const found = rendered.findIndex(
        ({ candle }) => candle.closeTimeMillis === closeTime,
      );
      const item = rendered[found];
      const top = item ? main.priceToCoordinate(item.candle.high.toNumber()) : null;
      if (
        item &&
        top !== null &&
        param.point.y <= top &&
        param.point.y >= top - MARK_HOVER_PX
      )
        index = found;
    }
    const item = index === null ? null : model.markAt(index);
    if (index === null || !item) {
      if (shownMark !== null) {
        shownMark = null;
        markPopover.scheduleHide();
      }
      return;
    }
    if (markPopover.isOpen() && shownMark === index) {
      markPopover.stay();
      return;
    }
    shownMark = index;
    markPopover.show(container, param.point.x, param.point.y, item);
  }

  function crosshairMove(param: MouseEventParams<Time>) {
    if (disposed || !chart) return;
    markHover(param);
    if (!props.interactive) return;
    const logical = param.point ? param.logical : undefined;
    const next =
      typeof logical === "number" && candles.length > 0
        ? Math.min(Math.max(Math.round(logical), 0), candles.length - 1)
        : null;
    if (next === activeIndex) return;
    activeIndex = next;
    publish();
  }

  function mousedown(event: MouseEvent) {
    pointerDownAt = { x: event.clientX, y: event.clientY };
  }
  function mouseup(event: MouseEvent) {
    if (
      pointerDownAt &&
      Math.hypot(
        event.clientX - pointerDownAt.x,
        event.clientY - pointerDownAt.y,
      ) > DRAG_THRESHOLD_PX
    )
      lastDragAt = performance.now();
    // 拖价格轴松手后自动缩放可能已关掉，刷新右下角的 auto。
    if (pointerDownAt) schedulePublish();
    pointerDownAt = undefined;
  }
  /** 双击发出十字线所在的那根 K 线；刚拖动过的不算。 */
  function dblclick() {
    if (disposed || !props.interactive) return;
    if (performance.now() - lastDragAt < DRAG_DBLCLICK_GUARD_MS) return;
    const candle = activeIndex === null ? undefined : candles[activeIndex];
    if (candle) ports.onCandleDblclick?.(candle);
  }
  function mouseleave() {
    markPopover.scheduleHide();
    shownMark = null;
    if (activeIndex === null) return;
    activeIndex = null;
    publish();
  }

  function restyle() {
    colorCache.clear();
    if (!chart) return;
    chart.applyOptions(options());
    createMain();
    createIndicators();
  }

  function setup(element: HTMLElement, library: LightweightChartsModule) {
    lib = library;
    const baseOptions = options();
    const interaction = interactionOptions();
    chart = library.createChart(element, {
      autoSize: true,
      ...baseOptions,
      ...interaction,
      timeScale: {
        ...baseOptions.timeScale,
        ...interaction.timeScale,
        rightOffsetPixels: RIGHT_OFFSET_PX,
        minBarSpacing: MIN_BAR_SPACING_PX,
        // 缺省上限是图宽的一半（详情页能放到只剩两根），收到三个基座共用的上限。
        maxBarSpacing: MAX_BAR_SPACE_PX,
        fixLeftEdge: true,
        tickMarkFormatter: tickMark,
      },
    });
    createMain();
    createIndicators();
    chart.subscribeCrosshairMove(crosshairMove);
    chart.subscribeDblClick(dblclick);
    chart.timeScale().subscribeVisibleLogicalRangeChange(visibleRangeChange);
    element.addEventListener("mousedown", mousedown);
    window.addEventListener("mouseup", mouseup);
    element.addEventListener("mouseleave", mouseleave);
    resizeObserver = new ResizeObserver(() => {
      // autoSize 自己跟随容器；只读时宽度一变重新铺满，副图头部跟着窗格挪。
      if (!zoomable()) applyInitialWindow();
      schedulePublish();
    });
    resizeObserver.observe(element);
    themeObserver = new MutationObserver(restyle);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    // autoSize 在下一帧才量到宽度，初始视窗随后设。
    requestAnimationFrame(() => {
      if (disposed) return;
      applyInitialWindow();
      publish();
    });
  }

  return {
    view: () => model.view(activeIndex),
    mount(element: HTMLDivElement) {
      if (disposed || container) return;
      container = element;
      void loadLightweightCharts().then((library) => {
        if (!disposed && container === element) setup(element, library);
      });
      publish();
    },
    update(next: StockChartInput, nextText: StockChartText) {
      if (disposed) return;
      const textChanged =
        text.locale !== nextText.locale || text.t !== nextText.t;
      if (stockChartInputKeys.every((key) => raw[key] === next[key]) && !textChanged)
        return;
      const previous = raw;
      raw = next;
      text = nextText;
      const resolved = resolveStockChartInput(next);
      // 时间范围与缩放窗口以图上的当前状态为准；调用方回传的是刚报上去的同一值时不重设视窗。
      const rangeChanged = next.candleRange !== previous.candleRange;
      const zoomChanged =
        next.candleZoomRange !== previous.candleZoomRange &&
        next.candleZoomRange !== lastReportedZoom;
      props = {
        ...resolved,
        candleRange: rangeChanged ? resolved.candleRange : props.candleRange,
        candleZoomRange:
          zoomChanged || rangeChanged
            ? resolved.candleZoomRange
            : props.candleZoomRange,
      };
      if (textChanged) compactFormat = undefined;
      const intervalChanged = next.candleInterval !== previous.candleInterval;
      const indicatorsChanged =
        textChanged ||
        next.indicators !== previous.indicators ||
        next.indicatorData !== previous.indicatorData;
      if (indicatorsChanged) indicatorCache = null;
      if (chart && (textChanged || intervalChanged))
        chart.applyOptions(interactionOptions());
      if (next.series !== previous.series || intervalChanged) {
        activeIndex = null;
        if (intervalChanged && chart && main) {
          // 换周期是另一组 K 线：整体重载后回到初始视窗。
          sliceCandles(sortedCandles(props));
          withSilence(() => {
            main!.setData(bars.map(mainData));
            if (!indicatorsChanged) fillIndicators();
          });
          applyInitialWindow();
        } else applyCandles(sortedCandles(props));
      } else if (rangeChanged || next.candleWarmup !== previous.candleWarmup)
        applyCandles(allCandles);
      if (indicatorsChanged) createIndicators();
      if ((zoomChanged || rangeChanged) && chart) applyInitialWindow();
      model = createStockChartModel(props, text, geometry);
      // 价格位数随品种变化时重建主图系列，价格轴与最新价标签才换精度。
      if (chart && (props.chartStyle !== mainStyle || next.pricePrecision !== previous.pricePrecision)) createMain();
      else if (
        next.series !== previous.series ||
        intervalChanged ||
        rangeChanged ||
        next.candleWarmup !== previous.candleWarmup ||
        next.candleMarks !== previous.candleMarks
      )
        drawMarks();
      if (next.priceScaleMode !== previous.priceScaleMode) applyPriceScale();
      publish();
    },
    selectRange(range: StockCandleRange) {
      if (disposed) return;
      const changed = range !== props.candleRange;
      props = { ...props, candleRange: range, candleZoomRange: null };
      model = createStockChartModel(props, text, geometry);
      if (zoomable()) applyInitialWindow();
      else applyCandles(allCandles);
      drawMarks();
      publish();
      if (changed) ports.onRange?.(range);
      ports.onZoom?.(null);
    },
    /** 右下角 auto：拖过价格轴后恢复自动缩放。 */
    resetAutoScale() {
      chart?.priceScale("right").applyOptions({ autoScale: true });
      publish();
    },
    /** 整张图（含副图与坐标轴）的截图，图表还没建好时为 null。 */
    screenshot(): HTMLCanvasElement | null {
      return chart?.takeScreenshot() ?? null;
    },
    /** ↑/↓ 以右缘为锚缩放，←/→ 平移一根；带修饰键的按键留给应用快捷键。 */
    keydown(event: KeyboardEvent) {
      if (
        disposed ||
        !chart ||
        !model.keyboardEnabled() ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      const timeScale = chart.timeScale();
      const spacing = timeScale.options().barSpacing;
      const actions: Partial<Record<string, () => void>> = {
        ArrowUp: () =>
          timeScale.applyOptions({ barSpacing: spacing * KEYBOARD_ZOOM_STEP }),
        ArrowDown: () =>
          timeScale.applyOptions({ barSpacing: spacing / KEYBOARD_ZOOM_STEP }),
        ArrowLeft: () =>
          timeScale.scrollToPosition(timeScale.scrollPosition() - 1, false),
        ArrowRight: () =>
          timeScale.scrollToPosition(timeScale.scrollPosition() + 1, false),
      };
      const action = actions[event.key];
      if (!action) return;
      event.preventDefault();
      action();
    },
    keepMarkPopover: markPopover.enterPopover,
    scheduleMarkHide: markPopover.leavePopover,
    openMarkLink: markPopover.openLink,
    range: () => props.candleRange,
    syncHeaders() {},
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(zoomTimer);
      cancelAnimationFrame(publishFrame);
      markPopover.dispose();
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      if (container) {
        container.removeEventListener("mousedown", mousedown);
        container.removeEventListener("mouseleave", mouseleave);
      }
      window.removeEventListener("mouseup", mouseup);
      chart?.remove();
      chart = null;
      main = null;
      markers = null;
      macdCrossMarkers = null;
      auxiliary = [];
      auxiliaryKey = "";
      container = undefined;
    },
  };
}
