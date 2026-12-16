import {
  BarChart,
  CandlestickChart,
  LineChart,
  ScatterChart,
  type BarSeriesOption,
  type CandlestickSeriesOption,
  type LineSeriesOption,
  type ScatterSeriesOption,
} from "echarts/charts";
import {
  AxisPointerComponent,
  DataZoomComponent,
  DataZoomInsideComponent,
  GridComponent,
  MarkAreaComponent,
  MarkLineComponent,
  TooltipComponent,
  VisualMapComponent,
  type AxisPointerComponentOption,
  type DataZoomComponentOption,
  type GridComponentOption,
  type MarkAreaComponentOption,
  type MarkLineComponentOption,
  type TooltipComponentOption,
  type VisualMapComponentOption,
} from "echarts/components";
import {
  PRIORITY,
  registerLayout,
  use,
  type ComposeOption,
} from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { isMinuteInterval, type StockIntradayPoint } from "@ftai/market-data";
import type Decimal from "decimal.js";
import {
  assignCandleMarks,
  candleRangeIndices,
  candleZoomWindow,
  recentCandleIndices,
  type StockCandleZoomRange,
  buildCandlestickAxisLabels,
  candlestickAxisTickIndices,
  buildCandlestickChartData,
  buildIntradayChartData,
  intradayAxisRange,
  intradayFrameTimeTicks,
  buildIntradayFrame,
  calculateIntradayVwap,
  normalizeIntradayPoints,
  buildIntradayVolumeChartData,
  buildIntradayVolumeDirections,
  buildTwoDayChartData,
  buildMultiDayChartData,
  multiDayAxisLabelSlots,
  multiDayFrameSlotTicks,
  previousSessionClose,
  calculateRelativeChangePercent,
  calculateCandlestickAveragePrice,
  calculateCandlestickAmplitudePercent,
  calculateTurnoverRate,
  calculateRangeStats,
  type StockRangeBar,
  calculateIntradayMacd,
  calculateMacdCrosses,
  calculateIntradayIndicatorLines,
  alignIntradayIndicatorLines,
  calculateIntradayVolumeRatios,
  axisSplitNumberForHeight,
  buildLinearAxisTicks,
  buildRsiAxisTicks,
  buildSymmetricAxisTicks,
  CANDLE_INDICATOR_PERIODS,
  MACD_PERIODS,
  calculateStockIndicators,
  createCandlestickAxisFormatter,
  expandIntradayTimestamp,
  inferCandlestickAxisPeriod,
  INTRADAY_PANES,
  type IntradayPane,
  type StockIndicator,
  type StockIndicatorLine,
  type StockIndicatorResult,
} from "@/lib/stock-chart-data";

import {
  CROSSHAIR_DASH,
  MARKET_BAR_OPACITY,
  MACD_CROSS_OFFSET,
  MACD_CROSS_SIZE,
  cssColor,
  lineColorVariable,
} from "./colors";
import {
  MAX_BAR_SPACE_PX,
  PRICE_AXIS_RANGE_PAD,
  type ResolvedStockChartInput,
  type StockChartGeometry,
  type StockChartText,
} from "./types";

use([
  LineChart,
  CandlestickChart,
  BarChart,
  ScatterChart,
  GridComponent,
  MarkAreaComponent,
  MarkLineComponent,
  TooltipComponent,
  VisualMapComponent,
  AxisPointerComponent,
  DataZoomComponent,
  DataZoomInsideComponent,
  CanvasRenderer,
]);

/**
 * K 线实体以影线为中心重新对齐。ECharts 的蜡烛图布局把实体左右边与影线分别做亚像素对齐，
 * 实体两边一律往外取整，影线却单独取整，二者最多差 1px，窄柱上影线就贴到实体一侧，看起来是歪的。
 * 这里在它的布局之后，以已对齐的影线为中心，左右各取实体半宽（取整），保证线宽 1 的描边仍落在半像素上。
 * 实体本身已是偶数宽时（如列表小图）不变；奇数宽的会宽出 1px。
 * 大数据量模式与窄到只画一条线（isSimpleBox）的情况没有实体，不处理。
 */
registerLayout(PRIORITY.VISUAL.LAYOUT + 1, (ecModel) => {
  ecModel.eachSeriesByType("candlestick", (series) => {
    const data = series.getData();
    if (series.pipelineContext?.large || data.getLayout("isSimpleBox")) return;
    data.each((index) => {
      // ends：0–3 是实体四角（各两个点共享左右两条边），4–7 是上下影线的端点
      const ends = (data.getItemLayout(index) as { ends?: number[][] } | null)
        ?.ends;
      const wick = ends?.[4]?.[0];
      if (!ends || ends.length < 8 || wick === undefined || !Number.isFinite(wick))
        return;
      const xs = ends.slice(0, 4).map((point) => point[0]!);
      const left = Math.min(...xs);
      const half = Math.max(1, Math.round((Math.max(...xs) - left) / 2));
      for (const point of ends.slice(0, 4))
        point[0] = point[0] === left ? wick - half : wick + half;
    });
  });
});

export type StockChartOption = ComposeOption<
  | LineSeriesOption
  | ScatterSeriesOption
  | CandlestickSeriesOption
  | BarSeriesOption
  | GridComponentOption
  | MarkAreaComponentOption
  | MarkLineComponentOption
  | TooltipComponentOption
  | VisualMapComponentOption
  | AxisPointerComponentOption
  | DataZoomComponentOption
>;

// 列表小图的 K 线不随列宽拉伸：每根固定占 6px 槽位、柱宽 3px 并整体居中，列再宽也不会摊成矮胖粗柱。
const COMPACT_CANDLE_SLOT_WIDTH = 6;
const COMPACT_CANDLE_BAR_WIDTH = 3;
// 分时参考系左侧要放价格刻度，留白与右侧涨跌幅刻度同宽。
const INTRADAY_FRAME_GRID_LEFT = 56;
// 非 fill 的图（会话行情卡）没有 header 要对齐，沿用旧的 24px 左留白。
const LEGACY_GRID_LEFT = 24;
const FULL_CHART_GRID_RIGHT = 56;
const FULL_CHART_GRID_TOP = 12;
const FULL_CHART_GRID_BOTTOM = 18;
// 详情页主图信息密度更高，主图/成交量按约 68/32 分配；固定高度场景保留旧尺寸。
const FULL_CHART_PRICE_BASE_HEIGHT = 120;
const FULL_CHART_VOLUME_BASE_HEIGHT = 56;
const FULL_CHART_VOLUME_HEADER_HEIGHT = 16;
const FULL_CHART_PANE_HEADER_HEIGHT = 16;
const FULL_CHART_PANE_BASE_HEIGHT = 76;
// 副图间距：首个副图与上方图表隔 PANE_GAP_FIRST，其后每两个副图之间 PANE_GAP。
const PANE_GAP_FIRST = 12;
const PANE_GAP = 4;
// 容器尚未量出高度时的默认值。
const CONTAINER_DEFAULT_HEIGHT = 200;
// 多个副图同时显示时：主图至少保留副图总高度的这个比例（主图基准高度随副图个数增大，避免被副图挤成一条），
// 每个副图至少这么高（头部一行 + 约 30px 曲线），空间不够时副图先收到下限，再不够才压缩主图（不低于 PRICE_MIN）。
const FULL_CHART_PRICE_TO_PANES_RATIO = 0.8;
const FULL_CHART_PANE_MIN_HEIGHT = 48;
const FULL_CHART_PRICE_MIN_HEIGHT = 80;

/** 柱状值的涨跌色：正为涨、负为跌，零与缺失取中性色；头部数值与图上柱子共用。 */
function signedColor(
  value: number | null | undefined,
  up: string,
  down: string,
  neutral: string,
): string {
  if (value === null || value === undefined || value === 0) return neutral;
  return value > 0 ? up : down;
}

/** 指标线颜色的 CSS 变量引用；进 DOM 的颜色一律用它，主题切换时随变量更新，不缓存旧色。 */
function lineColorVar(
  indicator: StockIndicatorLine["indicator"],
  line: StockIndicatorLine["line"],
): string {
  return `var(${lineColorVariable(indicator, line)})`;
}

/** 每份输入快照单独缓存；悬浮仅取头部，不重算 Decimal 指标和序列。不是响应式依赖图。 */
function memo<T>(calculate: () => T): () => T {
  let ready = false;
  let value: T;
  return () => {
    if (!ready) {
      value = calculate();
      ready = true;
    }
    return value;
  };
}
type MainIndicatorInfoKey = "MA" | "EMA" | "BBI" | "SAR" | "ENE" | "BOLL";
/** 坐标轴标签字号；横轴标签宽度的测量与各轴配置共用。 */
const AXIS_FONT_SIZE = 10;

// 量柱（成交量、成交额）与 K 线实体同宽：ECharts 的 K 线实体取每根所占宽度的一半（最少 1px），
// 量柱按同一比例算，放大缩小时跟着 K 线变宽变窄，与 KLineChart、TradingView 基座一致。
const VOLUME_BAR_WIDTH = { barWidth: "50%", barMinWidth: 1 } as const;
/** 指标线的名称（图例与头部共用）；两个图表基座取同一份文案。 */
export function stockIndicatorLineLabel(
  t: StockChartText["t"],
  line: StockIndicatorLine,
): string {
  if (line.line !== "value")
    return t(`stockChart.indicatorLines.${line.indicator}.${line.line}`);
  if (line.indicator === "WR") {
    return t("stockChart.indicators.WR", CANDLE_INDICATOR_PERIODS.wr);
  }
  if (line.indicator === "CCI") {
    return t("stockChart.indicators.CCI", {
      period: CANDLE_INDICATOR_PERIODS.cci,
    });
  }
  if (line.indicator === "DMI") {
    return t("stockChart.indicators.DMI", {
      window: CANDLE_INDICATOR_PERIODS.dmi.direction,
    });
  }
  if (line.indicator === "DMA") {
    return t("stockChart.indicators.DMA", CANDLE_INDICATOR_PERIODS.dma);
  }
  return t(`stockChart.indicators.${line.indicator}`);
}
export const CANDLE_MARK_SERIES_ID = "candle-marks";
// 六宫格没有滚轮缩放，时间范围仍需真正裁掉轴数据；其余详情图把全部 K 线装进轴，范围只决定初始窗口。
export function isCandleZoomEnabled(props: ResolvedStockChartInput): boolean {
  return (
    props.detail &&
    !props.compact &&
    props.series.kind === "candlesticks" &&
    !props.gridNavigation
  );
}
/**
 * 十字线吸附到最近的 K 线（分时点）中心，否则竖线落在柱间隙，与头部/浮层取到的那根对不上。
 * ECharts 的分类轴默认不吸附；浮层开着时它还会把全局与 tooltip.axisPointer 上的 snap 强制改回 false，
 * 只有写在每根横轴自己的 axisPointer 上才生效，所以在出口处统一给分类横轴补上。
 */
export function snapCategoryCrosshair(option: StockChartOption): StockChartOption {
  const axes = option.xAxis;
  if (!axes) return option;
  const snap = (axis: object) =>
    "type" in axis && axis.type === "category"
      ? {
          ...axis,
          axisPointer: {
            ...("axisPointer" in axis ? (axis.axisPointer as object) : {}),
            snap: true,
          },
        }
      : axis;
  return {
    ...option,
    xAxis: (Array.isArray(axes) ? axes.map(snap) : snap(axes)) as StockChartOption["xAxis"],
  };
}
export function createStockChartModel(
  props: ResolvedStockChartInput,
  { t, locale }: StockChartText,
  geometry: StockChartGeometry,
) {
  let activeDataIndex: number | null = null;
  function mainIndicatorInfoKey(
    line: StockIndicatorLine,
  ): MainIndicatorInfoKey | null {
    if (line.indicator.startsWith("MA")) return "MA";
    if (line.indicator.startsWith("EMA")) return "EMA";
    return ["BBI", "SAR", "ENE", "BOLL"].includes(line.indicator)
      ? (line.indicator as MainIndicatorInfoKey)
      : null;
  }
  // 主分栏与双击详情都使用 detail，只有显式启用的 K 线才显示完整摘要。
  const dedicatedCandlestickDetail = memo(
    () =>
      props.detail &&
      props.expandedCandleHeader &&
      props.series.kind === "candlesticks",
  );
  const showCandleRange = memo(
    () =>
      props.detail && !props.compact && props.series.kind === "candlesticks",
  );
  // tooltip、价格轴与指标读数：至少按品种位数（ETF 三位），复权价等算出来的值最多到四位。
  const priceFormatter = memo(
    () =>
      new Intl.NumberFormat(locale, {
        minimumFractionDigits: props.pricePrecision,
        maximumFractionDigits: Math.max(4, props.pricePrecision),
      }),
  );
  // Header 的价格与分时参考系的价格刻度固定按品种位数，独立于 tooltip 的价格精度。
  const headerPriceFormatter = memo(
    () =>
      new Intl.NumberFormat(locale, {
        minimumFractionDigits: props.pricePrecision,
        maximumFractionDigits: props.pricePrecision,
      }),
  );
  // Header 里的非价格读数（指标值、量比）固定两位。
  const headerNumberFormatter = memo(
    () =>
      new Intl.NumberFormat(locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
  );
  const compactFormatter = memo(
    () =>
      new Intl.NumberFormat(locale, {
        notation: "compact",
        maximumFractionDigits: 2,
      }),
  );
  const headerCompactFormatter = memo(
    () =>
      new Intl.NumberFormat(locale, {
        notation: "compact",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
  );
  const intradayAxisFormatter = memo(
    () =>
      new Intl.DateTimeFormat(locale, {
        timeZone: "Asia/Shanghai",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }),
  );
  const intradayAxisDateFormatter = memo(
    () =>
      new Intl.DateTimeFormat(locale, {
        timeZone: "Asia/Shanghai",
        month: "2-digit",
        day: "2-digit",
      }),
  );
  const intradayTooltipFormatter = memo(
    () =>
      new Intl.DateTimeFormat(locale, {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }),
  );
  const candleTooltipFormatter = memo(
    () =>
      new Intl.DateTimeFormat(locale, {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }),
  );
  const percentFormatter = memo(
    () =>
      new Intl.NumberFormat(locale, {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
  );

  const sortedIntradayPoints = memo(() =>
    props.series.kind === "intraday"
      ? normalizeIntradayPoints(props.series.points)
      : [],
  );
  const multiDayIntraday = memo(
    () => props.series.kind === "intraday" && props.intradayDays > 1,
  );
  const multiDayChartData = memo(() =>
    multiDayIntraday()
      ? buildMultiDayChartData(sortedIntradayPoints(), props.intradayDays, true)
      : null,
  );
  const multiDayPointIndexBySlot = memo(() => {
    const result = new Map<number, number>();
    const indexByPoint = new Map(
      sortedIntradayPoints().map((point, index) => [point, index]),
    );
    multiDayChartData()?.points.forEach((point, slot) => {
      const index = point ? indexByPoint.get(point) : undefined;
      if (index !== undefined) result.set(slot, index);
    });
    return result;
  });
  // 多日分时的统一涨跌基准 = 第一个展示日的昨收（第一个展示日之前最近一个交易日的收盘），
  // 取自量比基准的历史点；基准缺失（请求失败或历史不足）时为 null，参考系与统一基准一并退化。
  const multiDayReferenceClose = memo<Decimal | null>(() => {
    if (!multiDayChartData()) return null;
    const firstPoint = multiDayChartData()!.points.find(
      (point) => point !== null,
    );
    return previousSessionClose(
      props.intradayVolumeBasePoints,
      firstPoint?.timeMillis,
    );
  });
  // 分时参考系的中轴：单日是昨收；多日是第一日的昨收，而不是最新一日的昨收。
  const intradayReferenceClose = memo<Decimal | null | undefined>(() =>
    multiDayIntraday() ? multiDayReferenceClose() : props.previousClose,
  );
  // 绘图区左缘（不含左侧 y 轴刻度）：画布 grid.left 与 DOM header 共用这一个值，二者才能对齐。
  // 只有带参考系的分时在左侧画价格刻度，需要让出刻度宽度；其余图的 y 轴都在右侧，左缘贴齐容器。
  // 首个 x 轴标签靠 alignMinLabel 左对齐起笔，不再依赖左留白防截断。
  const plotLeft = memo(() => {
    const referenceClose = intradayReferenceClose();
    const hasIntradayFrame =
      !props.compact &&
      props.series.kind === "intraday" &&
      !!referenceClose?.isFinite() &&
      referenceClose.toNumber() > 0;
    if (hasIntradayFrame) return INTRADAY_FRAME_GRID_LEFT;
    return props.fill ? 0 : LEGACY_GRID_LEFT;
  });
  const intradayPreviousCloses = memo(() => {
    if (!multiDayIntraday() || !multiDayChartData()) {
      return sortedIntradayPoints().map(() => props.previousClose);
    }
    // 多日分时所有点统一相对第一日昨收计算涨跌幅，与右轴百分比同一把尺子，头部与 tooltip 不会和坐标轴打架。
    const referenceClose = multiDayReferenceClose();
    if (referenceClose) return sortedIntradayPoints().map(() => referenceClose);
    // 缺少基准时退回逐日重置：最新一日用昨收，更早一日用上一交易日收盘。
    let previousClose = props.previousClose;
    let lastClose = props.previousClose;
    let sessionIndex = -1;
    return sortedIntradayPoints().map((point, index) => {
      const currentSession =
        multiDayChartData()!.pointSessionIndices[index] ?? -1;
      if (currentSession >= 0 && currentSession !== sessionIndex) {
        sessionIndex = currentSession;
        previousClose = lastClose;
      }
      lastClose = point.price;
      return previousClose;
    });
  });
  const vwapEnabled = memo(
    () =>
      props.showIntradayVwap &&
      props.series.kind === "intraday" &&
      !props.compact &&
      !props.twoDay,
  );
  // 图线、头部和 tooltip 共享一次 Decimal 计算，悬浮只切换索引，不重新累计。
  const intradayVwap = memo(() =>
    vwapEnabled() ? calculateIntradayVwap(sortedIntradayPoints(), true) : [],
  );
  const sortedCandles = memo(() =>
    props.series.kind === "candlesticks"
      ? [...props.series.candles].sort(
          (left, right) => left.closeTimeMillis - right.closeTimeMillis,
        )
      : [],
  );
  const candleStart = memo(() => Math.max(0, Math.floor(props.candleWarmup)));
  const candleZoomEnabled = memo(() => isCandleZoomEnabled(props));
  // 区间统计只在可交互的详情主图上开：六宫格（gridNavigation）、列表小图与两日图不加。
  const rangeStatsEnabled = memo(
    () =>
      props.rangeStats &&
      props.detail &&
      !props.compact &&
      props.interactive &&
      !props.gridNavigation &&
      !props.twoDay,
  );
  // 映射只随数据或筛选变化更新；指标继续消费完整序列，悬浮与绘图统一使用原始索引。
  const visibleCandleIndices = memo(() =>
    candleRangeIndices(
      sortedCandles(),
      candleStart(),
      showCandleRange() && !candleZoomEnabled() ? props.candleRange : "all",
    ),
  );
  // 可缩放时的初始窗口：按所选范围定位到轴内位置，滚轮缩放可以继续向外扩展到整条轴。
  const candleInitialZoom = memo(() =>
    candleZoomEnabled()
      ? candleZoomWindow(
          visibleCandleIndices(),
          props.candleInitialCount
            ? recentCandleIndices(sortedCandles(), props.candleInitialCount)
            : candleRangeIndices(
                sortedCandles(),
                candleStart(),
                props.candleRange,
              ),
        )
      : null,
  );
  const visibleCandles = memo(() =>
    visibleCandleIndices().map((index) => sortedCandles()[index]),
  );
  // 可缩放详情 K 线的键盘操作只在外壳有焦点时收键；六宫格与分时图不启用。
  const keyboardEnabled = memo(() => candleZoomEnabled() && props.interactive);
  const candleAxisPeriod = memo(() =>
    inferCandlestickAxisPeriod(
      visibleCandles().map((candle) => candle.closeTimeMillis),
    ),
  );
  const candleAxisFormatter = memo(() => {
    const timestamps = visibleCandles().map((candle) => candle.closeTimeMillis);
    const yearFormatter = new Intl.DateTimeFormat(
      "en-US-u-ca-gregory-nu-latn",
      {
        timeZone: "Asia/Shanghai",
        year: "numeric",
      },
    );
    // 日 K 通常用短标签；只有可见数据跨年时补上年份，避免同一月/日产生歧义。
    const includeYearForDay =
      candleAxisPeriod() === "day" &&
      timestamps.length > 1 &&
      yearFormatter.format(timestamps[0]) !==
        yearFormatter.format(timestamps[timestamps.length - 1]);
    return createCandlestickAxisFormatter(
      locale,
      candleAxisPeriod(),
      includeYearForDay,
    );
  });
  // 头部与十字线 X 轴标签展示当前 K 线的收盘时刻：分钟级 K 线只显示日期无法区分同日各根，补上时分；日及以上只显示日期。
  // 按请求周期判断而不按相邻 K 线间隔推断：2 小时 K 每天只有两根，间隔中位数会落在隔夜段，被误判成日 K。
  const candleTimeFormatter = memo(() =>
    props.candleInterval && isMinuteInterval(props.candleInterval)
      ? intradayTooltipFormatter()
      : candleTooltipFormatter(),
  );
  const emptyIndicatorData: StockIndicatorResult = {
    overlays: [],
    volumeOverlays: [],
    panes: [],
  };
  const indicatorData = memo(() =>
    props.indicatorData === undefined
      ? calculateStockIndicators(sortedCandles(), props.indicators)
      : props.indicatorData ?? emptyIndicatorData,
  );
  const showIntradayPane = memo(
    () => props.detail && !props.compact && props.series.kind === "intraday",
  );
  // 分时副图的计算结果，按 INTRADAY_PANES 的固定顺序排列；没有有效数据的副图（缺基准日的量比、指标 K 线不足）直接略过。
  // 但数据源还在加载时先占位（loading），版面一次排好，避免先只有主图、数据到了再插入副图造成闪烁。
  // RSI/KDJ/MACD 统一使用分钟 K；未拿到指标 K 线时仅保留 MACD 的旧分时点兜底。量比只有一条线，放在 ratio 里。
  type IntradayPaneData = {
    pane: IntradayPane;
    lines: StockIndicatorLine[];
    ratio: Array<number | null> | null;
    loading: boolean;
  };
  const intradayPaneData = memo<IntradayPaneData[]>(() => {
    if (!showIntradayPane()) return [];
    const selected = new Set(props.intradayPanes);
    return INTRADAY_PANES.filter((pane) => selected.has(pane)).flatMap(
      (pane): IntradayPaneData[] => {
        if (pane === "volumeRatio") {
          const ratio = calculateIntradayVolumeRatios(
            sortedIntradayPoints(),
            props.intradayVolumeBasePoints,
          )[pane];
          const ready = ratio.some((value) => value !== null);
          return ready || props.intradayVolumeBaseLoading
            ? [{ pane, lines: [], ratio, loading: !ready }]
            : [];
        }
        const candles = props.intradayIndicatorCandles;
        const lines =
          candles.length > 0
            ? alignIntradayIndicatorLines(
                sortedIntradayPoints(),
                candles,
                calculateIntradayIndicatorLines(candles, pane),
              )
            : pane === "MACD"
              ? calculateIntradayMacd(sortedIntradayPoints(), true)
              : [];
        return lines.length > 0 || props.intradayIndicatorCandlesLoading
          ? [{ pane, lines, ratio: null, loading: lines.length === 0 }]
          : [];
      },
    );
  });
  // VOL 独立于均线选择；DOM 与所有图表网格共用此条件，避免取消 MA 后丢失头部留白。
  const showVolumeHeader = memo(
    () =>
      props.detail &&
      !props.compact &&
      props.series.kind === "candlesticks" &&
      props.fill &&
      !props.volumePane,
  );
  // VOL 作为副图时不再有固定量柱网格：价格网格之后直接是各副图（网格序号从 1 起），其余图表保持 0=价格、1=成交量、2+=副图。
  const volumeAsPane = memo(
    () =>
      props.volumePane &&
      props.detail &&
      !props.compact &&
      props.series.kind === "candlesticks" &&
      props.fill,
  );
  // VOL 与成交额同为"量柱 + MA5/10/20"副图，头部、轴、配色走同一套逻辑。
  function isVolumePane(indicator: StockIndicator): boolean {
    return indicator === "VOL" || indicator === "AMOUNT";
  }
  const chartDataLength = memo(() =>
    props.series.kind === "intraday"
      ? sortedIntradayPoints().length
      : visibleCandles().length,
  );
  // 时间筛选后也可能为空，详情空态必须以实际绘制的数据为准。
  const showDetailEmpty = memo(
    () => props.detail && !props.compact && chartDataLength() === 0,
  );
  const resolvedDataIndex = () => {
    const length = chartDataLength();
    if (length === 0) return null;
    const index = activeDataIndex;
    return index === null
      ? length - 1
      : Math.min(Math.max(index, 0), length - 1);
  };

  function formatDecimal(value: Decimal): string {
    return priceFormatter().format(value.toNumber());
  }

  function formatCompact(value: Decimal): string {
    return compactFormatter().format(value.toNumber());
  }

  function formatHeaderDecimal(
    value: Decimal | null | undefined,
    compact = false,
  ): string {
    if (!value || !value.isFinite()) return t("stockChart.header.placeholder");
    return (
      compact ? headerCompactFormatter() : headerPriceFormatter()
    ).format(value.toNumber());
  }

  function formatHeaderNumber(value: number | null | undefined): string {
    return value === null || value === undefined || !Number.isFinite(value)
      ? t("stockChart.header.placeholder")
      : headerNumberFormatter().format(value);
  }

  function formatVolumeAverage(value: number | null | undefined): string {
    return value === null || value === undefined || !Number.isFinite(value)
      ? t("stockChart.header.placeholder")
      : headerCompactFormatter().format(value);
  }

  function formatHeaderPercent(value: number | null): string {
    return value === null || !Number.isFinite(value)
      ? t("stockChart.header.placeholder")
      : percentFormatter().format(value / 100);
  }

  function formatTurnoverRate(volume: Decimal): string {
    const rate = calculateTurnoverRate(volume, props.floatShares);
    return rate === null
      ? t("stockChart.header.placeholder")
      : percentFormatter().format(rate.toNumber());
  }

  function movementClass(value: number | null): string {
    if (value === null || value === 0 || !Number.isFinite(value))
      return "text-foreground";
    return value > 0 ? "text-market-up" : "text-market-down";
  }

  function indicatorLineColor(
    indicator: StockIndicatorLine["indicator"],
    line: StockIndicatorLine["line"],
  ): string {
    return cssColor(lineColorVariable(indicator, line));
  }

  // 量比副图只有一条线，曲线与头部数值共用调色板第 1 色。
  const INTRADAY_RATIO_COLOR = "--market-line-1";

  function indicatorLabel(line: StockIndicatorLine): string {
    return stockIndicatorLineLabel(t, line);
  }

  function headerIndicatorLabel(line: StockIndicatorLine): string {
    if (
      (line.indicator === "ENE" || line.indicator === "BOLL") &&
      line.line !== "value"
    ) {
      return t(`stockChart.header.indicatorLines.${line.line}`);
    }
    return indicatorLabel(line);
  }

  type DetailHeaderItem = {
    label?: string;
    value: string;
    className?: string;
    style?: Record<string, string>;
  };

  type DetailHeaderRow = {
    items: DetailHeaderItem[];
    /** 换行的行按完整「标签:数值」项折行；不换行的行单行裁切。 */
    wrap: boolean;
  };

  type DetailHeader = {
    rows: DetailHeaderRow[];
    mainIndicatorInfoKey?: MainIndicatorInfoKey;
  };

  function headerItem(
    label: string | undefined,
    value: string,
    className?: string,
  ): DetailHeaderItem {
    return { label, value, className };
  }

  const detailHeader: () => DetailHeader | null = () => {
    if (!props.detail || chartDataLength() === 0) return null;
    const index = resolvedDataIndex();
    if (index === null) return null;
    if (props.series.kind === "intraday") {
      const point = sortedIntradayPoints()[index];
      if (!point) return null;
      const changePercent = calculateRelativeChangePercent(
        point.price.toNumber(),
        intradayPreviousCloses()[index]?.toNumber(),
      );
      const color = movementClass(changePercent);
      return {
        rows: [
          {
            wrap: true,
            items: [
              headerItem(
                undefined,
                props.detailName || props.description,
                "font-semibold text-foreground",
              ),
              headerItem(
                t("stockChart.header.labels.price"),
                formatHeaderDecimal(point.price),
                color,
              ),
              ...(vwapEnabled()
                ? [
                    headerItem(
                      t("stockChart.header.labels.vwap"),
                      formatHeaderDecimal(intradayVwap()[index]),
                      "text-market-vwap",
                    ),
                  ]
                : []),
              headerItem(
                t("stockChart.header.labels.amplitude"),
                formatHeaderPercent(changePercent),
                color,
              ),
              headerItem(
                t("stockChart.header.labels.volume"),
                formatHeaderDecimal(point.volume, true),
              ),
              headerItem(
                t("stockChart.header.labels.turnover"),
                formatHeaderDecimal(point.turnover, true),
              ),
              ...overlayHeaderItems(index),
            ],
          },
        ],
      };
    }

    const candleIndex = visibleCandleIndices()[index];
    const candle = sortedCandles()[candleIndex];
    if (!candle) return null;
    const previous = sortedCandles()[candleIndex - 1];
    const changePercent = calculateRelativeChangePercent(
      candle.close.toNumber(),
      previous?.close.toNumber(),
    );
    const movement = movementClass(changePercent);
    // 涨跌幅后紧跟括号内的涨跌额，只在有前收可比时一起给出，避免半截数据。
    const change =
      changePercent === null || !previous
        ? t("stockChart.header.placeholder")
        : t("stockChart.header.changeWithAmount", {
            percent: formatHeaderPercent(changePercent),
            amount: formatHeaderDecimal(candle.close.minus(previous.close)),
          });
    const averagePrice = calculateCandlestickAveragePrice(candle);
    const amplitudePercent = calculateCandlestickAmplitudePercent(
      candle.high.toNumber(),
      candle.low.toNumber(),
      previous?.close.toNumber(),
    );
    // 预热不足或首根 candle 没有均线值时仍保留标签，显示占位符，避免整段 MA 文案闪现/消失导致 header 换行跳动。
    const indicators = indicatorData().overlays.map((line) => ({
      value: t("stockChart.header.metricValue", {
        label: headerIndicatorLabel(line),
        value: formatHeaderNumber(line.values[candleIndex]),
      }),
      // DOM 直接引用 token，避免主题响应先于根节点 class 更新时缓存旧色。
      style: {
        color: lineColorVar(line.indicator, line.line),
      },
    }));
    const summaryItems = dedicatedCandlestickDetail()
      ? [
          headerItem(
            t("stockChart.header.candleLabels.close"),
            formatHeaderDecimal(candle.close),
            movement,
          ),
          headerItem(
            t("stockChart.header.candleLabels.change"),
            change,
            movement,
          ),
          headerItem(
            t("stockChart.header.candleLabels.open"),
            formatHeaderDecimal(candle.open),
          ),
          headerItem(
            t("stockChart.header.candleLabels.high"),
            formatHeaderDecimal(candle.high),
          ),
          headerItem(
            t("stockChart.header.candleLabels.low"),
            formatHeaderDecimal(candle.low),
          ),
          headerItem(
            t("stockChart.header.candleLabels.average"),
            formatHeaderDecimal(averagePrice),
          ),
          headerItem(
            t("stockChart.header.candleLabels.volume"),
            formatHeaderDecimal(candle.volume, true),
          ),
          headerItem(
            t("stockChart.header.candleLabels.turnoverRate"),
            formatTurnoverRate(candle.volume),
          ),
          headerItem(
            t("stockChart.header.candleLabels.amplitude"),
            formatHeaderPercent(amplitudePercent),
          ),
          headerItem(
            t("stockChart.header.candleLabels.turnover"),
            formatHeaderDecimal(candle.turnover, true),
          ),
        ]
      : [
          headerItem(
            t("stockChart.header.labels.close"),
            formatHeaderDecimal(candle.close),
            movement,
          ),
          headerItem(t("stockChart.header.labels.amplitude"), change, movement),
          headerItem(
            t("stockChart.header.labels.volume"),
            formatHeaderDecimal(candle.volume, true),
          ),
          headerItem(
            t("stockChart.header.labels.turnoverRate"),
            formatTurnoverRate(candle.volume),
          ),
          headerItem(
            t("stockChart.header.labels.turnover"),
            formatHeaderDecimal(candle.turnover, true),
          ),
        ];
      // 详情 K 线头部按收/幅/开/高/低/均/量/换/振/额可换行排布，避免窄屏在数字中间硬切；
      // 紧凑多图（四周期格/六宫格/行情分栏）采用单行「周期 + 复权 + 收 + 幅 + 日期」，保持克制清晰、不加底色胶囊。
      const periodItems: DetailHeaderItem[] = [
        ...(props.detailPeriod
          ? [headerItem(undefined, props.detailPeriod, "font-medium text-foreground")]
          : []),
        ...(props.detailAdjust
          ? [
              headerItem(
                undefined,
                t(`stockChart.header.adjust.${props.detailAdjust}`),
                "text-muted-foreground",
              ),
            ]
          : []),
      ];
      if (dedicatedCandlestickDetail()) {
        return {
          mainIndicatorInfoKey:
            indicators.length > 0
              ? mainIndicatorInfoKey(indicatorData().overlays[0]!) ?? undefined
              : undefined,
          rows: [
            {
              wrap: true,
              items: [
                headerItem(
                  undefined,
                  candleTimeFormatter().format(candle.closeTimeMillis),
                  "text-muted-foreground",
                ),
                ...summaryItems,
              ],
            },
            {
              wrap: true,
              // 叠加品种紧跟「日线 前复权」，再接均线读数。
              items: [...periodItems, ...overlayHeaderItems(index), ...indicators],
            },
          ],
        };
      }
      const compactSecondRow: DetailHeaderItem[] = [
        ...(props.gridNavigation
          ? [
              headerItem(
                undefined,
                props.detailName || props.description,
                "font-semibold text-foreground",
              ),
            ]
          : []),
        ...overlayHeaderItems(index),
        ...indicators,
      ];
      return {
        mainIndicatorInfoKey:
          indicators.length > 0
            ? mainIndicatorInfoKey(indicatorData().overlays[0]!) ?? undefined
            : undefined,
        rows: [
          {
            wrap: false,
            items: [
              ...periodItems,
              headerItem(
                undefined,
                formatHeaderDecimal(candle.close),
                `font-semibold ${movement}`,
              ),
              headerItem(
                undefined,
                formatHeaderPercent(changePercent),
                movement,
              ),
              headerItem(
                undefined,
                candleTimeFormatter().format(candle.closeTimeMillis),
                "text-muted-foreground",
              ),
            ],
          },
          ...(compactSecondRow.length > 0
            ? [{ wrap: true, items: compactSecondRow }]
            : []),
        ],
      };
  };

  const oscillatorCount = memo(
    () =>
      props.indicators.filter(
        (indicator) => indicator === "RSI" || indicator === "MACD",
      ).length,
  );
  const chartHeightClass = memo(() =>
    props.fill
      ? "h-full min-h-0 flex-1"
      : props.compact
        ? "h-6"
        : oscillatorCount() === 2
          ? "h-96"
          : oscillatorCount() === 1 && props.indicators.includes("MACD")
            ? "h-76"
            : oscillatorCount() === 1
              ? "h-72"
              : "h-50",
  );

  function escapeTooltipHtml(value: string): string {
    return value.replace(
      /[&<>"']/g,
      (character) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[character] ?? character,
    );
  }

  function tooltipHtml(
    title: string,
    accent: string,
    rows: readonly (readonly [label: string, value: string])[],
  ): string {
    const content = rows
      .map(([label, value]) =>
        [
          `<span class="stock-tooltip__label">${escapeTooltipHtml(label)}</span>`,
          `<span class="stock-tooltip__value">${escapeTooltipHtml(value)}</span>`,
        ].join(""),
      )
      .join("");
    return [
      '<div class="stock-tooltip">',
      '<div class="stock-tooltip__header">',
      `<span class="stock-tooltip__indicator" style="background-color:${escapeTooltipHtml(accent)}"></span>`,
      `<span class="stock-tooltip__title">${escapeTooltipHtml(title)}</span>`,
      "</div>",
      `<div class="stock-tooltip__rows">${content}</div>`,
      "</div>",
    ].join("");
  }

  function tooltipDataIndex(params: unknown): number | null {
    const first = Array.isArray(params) ? params[0] : params;
    if (!first || typeof first !== "object") return null;
    const dataIndex = (first as { dataIndex?: unknown }).dataIndex;
    return typeof dataIndex === "number" ? dataIndex : null;
  }


  /** 股票价格轴不允许出现负数；保留自动缩放，仅在下限越过 0 时钳回。 */
  function nonNegativeAxisMin({ min }: { min: number; max: number }): number {
    return Math.max(0, min);
  }

  function configuredGridHeight(
    option: StockChartOption,
    index: number,
    fallback: number,
  ): number {
    const grids = Array.isArray(option.grid) ? option.grid : [option.grid];
    const height = Number(grids[index]?.height);
    return Number.isFinite(height) && height > 0 ? height : fallback;
  }

  function containerHeight(): number {
    return Math.max(
      geometry.container?.clientHeight || CONTAINER_DEFAULT_HEIGHT,
      1,
    );
  }

  /**
   * 放大时窗口至少保留的根数：由 K 线宽度上限 MAX_BAR_SPACE_PX 按当前绘图区宽度换算（category 轴每根占绘图区宽度 / 根数）。
   * 图宽变化会重新 render，跟着重算。
   */
  function minZoomCandles(): number {
    return Math.max(Math.ceil(fullChartGridWidth() / MAX_BAR_SPACE_PX), 2);
  }

  type FullChartLayout = {
    grids: GridComponentOption[];
    paneTops: number[];
    volumeHeaderTop: number;
  };

  function fullChartLayout(
    oscillatorCount: number,
    macdPaneIndex: number,
    hasVolumeHeader: boolean,
    bottomInset = FULL_CHART_GRID_BOTTOM,
    volumeGrid = true,
    // 各副图的头部实测高度按指标名索引；不传时沿用 MACD / RSI 两档的旧行为（分时、卡片）。
    paneKeys?: readonly string[],
  ): FullChartLayout {
    // 详情页每个单元格高度随面板变化；按各分区比例缩放，并把轴标签留白纳入总高度。
    const height = containerHeight();
    const paneGap =
      oscillatorCount > 1 ? PANE_GAP : oscillatorCount === 1 ? PANE_GAP_FIRST : 0;
    const volumeHeaderHeight =
      hasVolumeHeader && volumeGrid
        ? Math.max(
            FULL_CHART_VOLUME_HEADER_HEIGHT,
            geometry.paneHeaderHeights.get("volume") ?? 0,
          )
        : 0;
    // VOL 头部是固定行高的 DOM，不参与比例缩放：若把它计入基准高度，大屏放大时多分配的份额会全部沉到图表底部，
    // 小屏缩小时又会侵占轴标签留白。
    const volumeBaseHeight = volumeGrid ? FULL_CHART_VOLUME_BASE_HEIGHT : 0;
    const priceBaseHeight = Math.max(
      FULL_CHART_PRICE_BASE_HEIGHT,
      Math.round(
        oscillatorCount *
          FULL_CHART_PANE_BASE_HEIGHT *
          FULL_CHART_PRICE_TO_PANES_RATIO,
      ),
    );
    const baseHeight =
      priceBaseHeight +
      volumeBaseHeight +
      oscillatorCount * FULL_CHART_PANE_BASE_HEIGHT;
    const gapHeight =
      oscillatorCount > 0
        ? PANE_GAP_FIRST + (oscillatorCount - 1) * PANE_GAP
        : 0;
    const usable =
      height -
      FULL_CHART_GRID_TOP -
      bottomInset -
      gapHeight -
      volumeHeaderHeight;
    const scale = Math.max(usable / baseHeight, 0.1);
    const volumeHeight = volumeGrid
      ? Math.max(Math.round(FULL_CHART_VOLUME_BASE_HEIGHT * scale), 1)
      : 0;
    let priceHeight = Math.max(Math.round(priceBaseHeight * scale), 1);
    let paneHeight = Math.max(
      Math.round(FULL_CHART_PANE_BASE_HEIGHT * scale),
      1,
    );
    if (oscillatorCount > 1) {
      // 多副图：先保证每个副图不低于下限，主图让出差额；主图也到下限后，副图再按剩余空间均分。
      paneHeight = Math.max(paneHeight, FULL_CHART_PANE_MIN_HEIGHT);
      priceHeight = usable - volumeHeight - oscillatorCount * paneHeight;
      if (priceHeight < FULL_CHART_PRICE_MIN_HEIGHT) {
        priceHeight = FULL_CHART_PRICE_MIN_HEIGHT;
        paneHeight = Math.max(
          Math.floor((usable - volumeHeight - priceHeight) / oscillatorCount),
          1,
        );
      }
    }
    const volumeHeaderTop = FULL_CHART_GRID_TOP + priceHeight;
    const volumeTop = volumeHeaderTop + volumeHeaderHeight;
    const grids: GridComponentOption[] = [
      {
        left: plotLeft(),
        right: FULL_CHART_GRID_RIGHT,
        top: FULL_CHART_GRID_TOP,
        height: priceHeight,
        containLabel: false,
        outerBoundsMode: "none",
      },
      ...(volumeGrid
        ? [
            {
              left: plotLeft(),
              right: FULL_CHART_GRID_RIGHT,
              top: volumeTop,
              height: volumeHeight,
              containLabel: false,
              outerBoundsMode: "none",
            } satisfies GridComponentOption,
          ]
        : []),
    ];
    const paneTops: number[] = [];
    let cursor = volumeTop + volumeHeight + (oscillatorCount > 0 ? PANE_GAP_FIRST : 0);
    for (let index = 0; index < oscillatorCount; index += 1) {
      paneTops.push(cursor);
      // 所有副图头部共用同一基准线，实际高度由 ResizeObserver 提供，避免换行覆盖曲线。
      const isMacd = index === macdPaneIndex;
      const headerKey = paneKeys?.[index] ?? (isMacd ? "MACD" : "RSI");
      const headerHeight = geometry.paneHeaderHeights.get(headerKey) ?? FULL_CHART_PANE_HEADER_HEIGHT;
      const headerOffset = Math.min(
        Math.max(0, headerHeight),
        Math.max(paneHeight - 1, 0),
      );
      grids.push({
        left: plotLeft(),
        right: FULL_CHART_GRID_RIGHT,
        top: cursor + headerOffset,
        height: Math.max(paneHeight - headerOffset, 1),
        containLabel: false,
        outerBoundsMode: "none",
      });
      cursor += paneHeight + (index < oscillatorCount - 1 ? paneGap : 0);
    }
    return { grids, paneTops, volumeHeaderTop };
  }

  function chartBottomInset(layout: FullChartLayout): number {
    const height = containerHeight();
    const lastGrid = layout.grids[layout.grids.length - 1];
    if (!lastGrid) return FULL_CHART_GRID_BOTTOM;
    const top = Number(lastGrid.top);
    const gridHeight = Number(lastGrid.height);
    return Number.isFinite(top) && Number.isFinite(gridHeight)
      ? Math.max(0, height - top - gridHeight)
      : FULL_CHART_GRID_BOTTOM;
  }

  const detailPaneHeaders = () => {
    // 头部与 ECharts 副图共用同一套 paneTops，避免指标勾选后 DOM 与画布错位。
    if (!props.detail || props.compact || !props.fill) return [];
    const isIntraday = props.series.kind === "intraday";
    if (!isIntraday && props.series.kind !== "candlesticks") return [];
    // 分时副图与 K 线副图共用同一套头部和网格几何；量比没有指标线，头部项单独生成。
    // key 区分同一图里的各个副图（量比借用 MACD 的指标类型占位，但 key 不同，测量和 DOM key 不会撞）。
    const panes = isIntraday
      ? intradayPaneData().map((data) => ({
          key: data.pane as string,
          indicator:
            data.pane === "volumeRatio" ? ("MACD" as const) : data.pane,
          infoKey: data.pane,
          lines: data.lines,
          ratio: data.ratio,
          loading: data.loading,
        }))
      : indicatorData().panes.map((pane) => ({
          key: pane.indicator as string,
          indicator: pane.indicator,
          infoKey: pane.indicator,
          lines: pane.lines,
          ratio: null as Array<number | null> | null,
          loading: pane.loading === true,
        }));
    const macdPaneIndex = panes.findIndex((pane) => pane.key === "MACD");
    const layout = fullChartLayout(
      panes.length,
      macdPaneIndex,
      !isIntraday &&
        (showVolumeHeader() || indicatorData().volumeOverlays.length > 0),
      FULL_CHART_GRID_BOTTOM,
      !volumeAsPane(),
      panes.map((pane) => pane.key),
    );
    const index = resolvedDataIndex();
    if (index === null) return [];
    const valueIndex = isIntraday ? index : visibleCandleIndices()[index];
    const headerHeight = geometry.headerHeight;
    // 副图网格排在主图（与成交量）之后，加载中的提示占满该副图头部以下的绘图区
    const firstPaneGrid = layout.grids.length - panes.length;
    return panes.map((pane, paneIndex) => ({
      key: pane.key,
      indicator: pane.indicator,
      infoKey: pane.infoKey,
      top: headerHeight + layout.paneTops[paneIndex],
      loading: pane.loading,
      bodyTop:
        headerHeight +
        Number(layout.grids[firstPaneGrid + paneIndex]?.top ?? 0),
      bodyHeight: Number(layout.grids[firstPaneGrid + paneIndex]?.height ?? 0),
      // VOL / 成交额头部一致："VOL: 数值" 用前景色，后接按成交量均线配色的 MA5/10/20。
      items: isVolumePane(pane.indicator)
        ? pane.lines.map((line) => ({
            label: indicatorLabel(line),
            value: formatVolumeAverage(
              valueIndex === undefined ? null : line.values[valueIndex],
            ),
            style: {
              color:
                line.indicator === pane.indicator
                  ? "var(--foreground)"
                  : lineColorVar(line.indicator, line.line),
            },
          }))
        : pane.ratio
          ? [
              {
                label: t("stockChart.indicators.volumeRatio"),
                value: formatHeaderNumber(pane.ratio[index]),
                style: { color: `var(${INTRADAY_RATIO_COLOR})` },
              },
            ]
          : [
              // 各副图头部统一以指标参数开头，再展示当前曲线值。
              {
                label: undefined,
                value:
                  pane.indicator === "RSI"
                    ? t("stockChart.header.indicators.rsi")
                    : pane.indicator === "MACD"
                      ? t("stockChart.header.indicators.macd", {
                          ...MACD_PERIODS,
                        })
                      : indicatorLabel({
                          indicator: pane.indicator,
                          line: "value",
                          values: [],
                        }),
                style: { color: "var(--foreground)" },
              },
              ...pane.lines.map((line) => {
                const value =
                  valueIndex === undefined ? null : line.values[valueIndex];
                const color =
                  line.line === "histogram"
                    ? signedColor(
                        value,
                        "var(--market-up)",
                        "var(--market-down)",
                        "var(--foreground)",
                      )
                    : lineColorVar(line.indicator, line.line);
                const style = { color };
                const label =
                  pane.indicator !== "MACD"
                    ? indicatorLabel(line)
                    : line.line === "dif"
                      ? t("stockChart.header.indicators.macdDif")
                      : line.line === "dea"
                        ? t("stockChart.header.indicators.macdDea")
                        : t("stockChart.header.indicators.macdHistogram");
                return { label, value: formatHeaderNumber(value), style };
              }),
            ],
    }));
  };

  const detailVolumeHeader = () => {
    // VOL 使用与量柱一致的可见 candle，悬浮时沿用 K 线索引，不因均线关闭或窗口不足而隐藏。
    if (!showVolumeHeader()) return null;
    const volumeIndicators = indicatorData().volumeOverlays;
    const macdPaneIndex = indicatorData().panes.findIndex(
      (pane) => pane.indicator === "MACD",
    );
    const layout = fullChartLayout(
      indicatorData().panes.length,
      macdPaneIndex,
      true,
    );
    const index = resolvedDataIndex();
    if (index === null) return null;
    const candleIndex = visibleCandleIndices()[index];
    const candle = sortedCandles()[candleIndex];
    if (!candle) return null;
    const items = volumeIndicators.map((line) => ({
      label: indicatorLabel(line),
      value: formatVolumeAverage(line.values[candleIndex]),
      style: { color: lineColorVar(line.indicator, line.line) },
    }));
    items.unshift({
      label: t("stockChart.header.indicators.volume"),
      value: formatHeaderDecimal(candle.volume, true),
      style: { color: "var(--foreground)" },
    });
    const headerHeight = geometry.headerHeight;
    return {
      top: headerHeight + layout.volumeHeaderTop,
      infoKey: "VOL" as const,
      items,
    };
  };

  /** 横轴标签按 AXIS_FONT_SIZE 绘制；用 canvas 量宽度，与 ECharts 的实际排版一致。 */
  function axisLabelMeasurer(): ((label: string) => number) | null {
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return null;
    context.font = `${AXIS_FONT_SIZE}px ${getComputedStyle(document.documentElement).fontFamily}`;
    return (label) => context.measureText(label).width;
  }

  function fullChartGridWidth(): number {
    const width = geometry.container?.clientWidth ?? 0;
    return Math.max(0, width - plotLeft() - FULL_CHART_GRID_RIGHT);
  }

  /** 相邻日期标签之间至少留这么多像素，步长据此从标签宽度换算。 */
  const CANDLE_AXIS_LABEL_GAP = 16;

  /**
   * 详情 K 线横轴的刻度函数：标签与竖向刻度线共用同一组下标，窗口首尾必有、中间不贴近首尾。
   * 窗口下标是横轴 category 的原始下标（dataZoom filter 模式下轴数据不变，只改可见范围）。
   */
  function candleAxisInterval(window: {
    start: number;
    end: number;
  }): (index: number) => boolean {
    const timestamps = visibleCandles().map((candle) => candle.closeTimeMillis);
    const sample = timestamps[Math.min(window.end, timestamps.length - 1)];
    const measure = axisLabelMeasurer();
    // 标签全是等宽数字与短横，任取一根的日期就能代表整条轴的标签宽度。
    const labelWidth =
      sample !== undefined && measure
        ? measure(candleAxisFormatter().format(sample)) + CANDLE_AXIS_LABEL_GAP
        : 64;
    const ticks = new Set(
      candlestickAxisTickIndices(window, fullChartGridWidth(), labelWidth),
    );
    return (index) => ticks.has(index);
  }

  /** 把 dataZoom 的百分比窗口换算成 category 下标，取整方式与 ECharts 内部一致（四舍五入后夹到轴范围）。 */
  function candleZoomPercentToIndices(
    range: StockCandleZoomRange,
    axisLength: number,
  ): { start: number; end: number } {
    const axisEnd = Math.max(axisLength - 1, 0);
    const toIndex = (percent: number) =>
      Math.min(axisEnd, Math.max(0, Math.round((percent / 100) * axisEnd)));
    return { start: toIndex(range.start), end: toIndex(range.end) };
  }

  /** 可缩放详情图当前的窗口下标：用户缩放过按百分比窗口换算，否则是按时间范围定的初始窗口。 */
  function currentCandleWindow(): { start: number; end: number } {
    return props.candleZoomRange
      ? candleZoomPercentToIndices(
          props.candleZoomRange,
          visibleCandles().length,
        )
      : {
          start: candleInitialZoom()?.startValue ?? 0,
          end:
            candleInitialZoom()?.endValue ??
            Math.max(visibleCandles().length - 1, 0),
        };
  }

  // 散点的 dataIndex 与这里一一对应，悬停事件按下标取回这根 K 线与它的标记。
  // 外部标记按原始 K 线下标落根，与指标共用 visibleCandleIndices 映射；分钟周期不画（按日的事件落在某根分钟 K 上没有意义）。
  const renderedMarks = memo(() => {
    if (props.candleInterval && isMinuteInterval(props.candleInterval))
      return [];
    const marksByCandle = assignCandleMarks(sortedCandles(), props.candleMarks);
    return visibleCandleIndices().flatMap((candleIndex, visibleIndex) => {
      const marks = marksByCandle.get(candleIndex);
      const candle = visibleCandles()[visibleIndex];
      return marks && candle ? [{ visibleIndex, candle, marks }] : [];
    });
  });

  function commonOption(
    oscillatorCount = 0,
    macdPaneIndex = -1,
    hasVolumeHeader = false,
    bottomInset = FULL_CHART_GRID_BOTTOM,
    volumeGrid = true,
    paneKeys?: readonly string[],
  ): StockChartOption {
    const card = cssColor("--card");
    const foreground = cssColor("--foreground");
    const border = cssColor("--border");
    const crosshair = cssColor("--market-crosshair");
    const crosshairLabel = cssColor("--market-crosshair-label");
    const crosshairLabelText = cssColor("--market-crosshair-label-foreground");
    const fontFamily = getComputedStyle(document.documentElement).fontFamily;
    // RSI 与 MACD 同时显示时收窄副图步进，给主图底部留出更舒适的纵向节奏。
    const paneGapReduction = oscillatorCount === 2 ? 8 : 0;

    // 副图只追加到原有两格之后；价格/成交量沿用固定像素，避免勾选指标后被压缩。
    const grids = [
      {
        left: plotLeft(),
        right: FULL_CHART_GRID_RIGHT,
        top: 12,
        height: 102,
        containLabel: false,
        outerBoundsMode: "none" as const,
      },
      {
        left: plotLeft(),
        right: FULL_CHART_GRID_RIGHT,
        top: 114,
        height: 68,
        containLabel: false,
        outerBoundsMode: "none" as const,
      },
      ...Array.from({ length: oscillatorCount }, (_, index) => ({
        left: plotLeft(),
        right: FULL_CHART_GRID_RIGHT,
        // MACD DOM 头部位于副图顶部边界上方，网格下移后保留可读空间。
        top:
          194 +
          index * 88 -
          index * paneGapReduction +
          (index === macdPaneIndex ? 14 : 0),
        height: 76,
        containLabel: false,
        outerBoundsMode: "none" as const,
      })),
    ];
    const fullLayout = props.fill
      ? fullChartLayout(
          oscillatorCount,
          macdPaneIndex,
          hasVolumeHeader,
          bottomInset,
          volumeGrid,
          paneKeys,
        )
      : null;

    return {
      animation: false,
      backgroundColor: "transparent",
      textStyle: { color: foreground, fontFamily },
      // 完整图上下分离价格与成交量；compact 继续使用单网格，避免改变列表小图。
      grid: props.compact
        ? { left: 2, right: 2, top: 4, bottom: 4, containLabel: false }
        : fullLayout?.grids ?? grids,
      axisPointer:
        props.compact || !props.interactive
          ? undefined
          : {
              show: true,
              triggerOn: "mousemove|click",
              // 十字线与刻度标签取 KLineChart 的样式：中性色虚线（4/2），标签为中性底白字。
              lineStyle: { color: crosshair, type: CROSSHAIR_DASH },
              label: {
                show: true,
                backgroundColor: crosshairLabel,
                color: crosshairLabelText,
                formatter: ({
                  value,
                  axisDimension,
                  axisIndex,
                }: {
                  value?: unknown;
                  axisDimension?: string;
                  axisIndex?: number;
                }) => {
                  const numericValue =
                    typeof value === "number" ? value : Number(value);
                  if (!Number.isFinite(numericValue)) return "";
                  if (axisDimension === "x") {
                    if (multiDayIntraday()) {
                      const point = multiDayChartData()?.points[numericValue];
                      return point
                        ? intradayTooltipFormatter().format(point.timeMillis)
                        : "";
                    }
                    return props.series.kind === "intraday"
                      ? intradayTooltipFormatter().format(
                          expandIntradayTimestamp(numericValue),
                        )
                      : candleTimeFormatter().format(numericValue);
                  }
                  return axisIndex === 1
                    ? compactFormatter().format(numericValue)
                    : priceFormatter().format(numericValue);
                },
              },
              link: [{ xAxisIndex: "all" }],
            },
      // 详情头部已承载当前值，移除浮层；独立 axisPointer 负责同步 DOM 头部。
      tooltip: {
        show: !props.detail,
        trigger: "axis",
        renderMode: "html",
        appendTo: "body",
        className: "stock-chart-tooltip",
        confine: false,
        transitionDuration: 0,
        // 离开即刻隐藏，不留默认 100ms 的延迟窗口给相邻格子的 show/hide 交错。
        hideDelay: 0,
        // 列表格子由 handleChartMouseMove 手动 showTip，实现停留后再显示；其余模式沿用鼠标触发。
        triggerOn: props.compact ? "none" : "mousemove|click|mousewheel",
        position: (point, _params, _element, _rect, size) => {
          const gap = 12;
          const chartRect = geometry.container?.getBoundingClientRect();
          const pointerRight =
            (chartRect?.left ?? 0) + point[0] + gap + size.contentSize[0];
          const pointerBottom =
            (chartRect?.top ?? 0) + point[1] + gap + size.contentSize[1];
          // tooltip 挂到 body 后按视口判断，右侧放不下时翻到光标左侧，避免被窗口裁切。
          const left =
            pointerRight > window.innerWidth
              ? point[0] - size.contentSize[0] - gap
              : point[0] + gap;
          // 下方空间不足时翻到光标上方；左右定位沿用上面的既有逻辑。
          const top =
            pointerBottom > window.innerHeight
              ? point[1] - size.contentSize[1] - gap
              : point[1] + gap;
          return [left, top];
        },
        backgroundColor: card,
        borderColor: border,
        borderWidth: 1,
        padding: 0,
        extraCssText:
          "border-radius: var(--radius-md); box-shadow: var(--popover-shadow); overflow: hidden;",
        textStyle: { color: foreground, fontFamily, fontSize: 12 },
        axisPointer: {
          type: props.interactive ? "cross" : "none",
          lineStyle: { color: crosshair, type: CROSSHAIR_DASH },
          crossStyle: { color: crosshair, type: CROSSHAIR_DASH },
          label: { show: false },
        },
      },
    };
  }

  // —— 叠加对比 ——
  // 叠加品种换算成「主图参考价 ×（1 + 自身涨跌幅）」画在主图价格轴上，主股 K 线、均线和画线都不用动：
  // K 线的参考价是可视区首根开盘价，价格轴刻度与十字线读数再换回涨跌幅；分时的参考价是昨收，右轴本来就是涨跌幅。
  // 各品种按时间与主图逐点对齐，主图有、它没有的点（停牌、未上市、已退市）留空，线断开不连。
  /** 有可见叠加品种时的主图参考价；为 null 时不画叠加，坐标照常。 */
  const overlayReference = memo<number | null>(() => {
    if (props.compact || props.twoDay) return null;
    if (!props.overlays.some((overlay) => !overlay.hidden)) return null;
    const value =
      props.series.kind === "intraday"
        ? intradayReferenceClose()?.toNumber()
        : visibleCandles()[currentCandleWindow().start]?.open.toNumber();
    return value !== undefined && Number.isFinite(value) && value > 0
      ? value
      : null;
  });
  /** 各叠加品种与图表数据下标对齐的换算值；颜色按数组位置取，隐藏的品种占色但不画。 */
  type OverlayLine = {
    overlay: ResolvedStockChartInput["overlays"][number];
    color: string;
    values: (number | null)[];
    candles: (number | string)[][] | null;
  };
  const overlayLines = memo<OverlayLine[]>(() => {
    const reference = overlayReference();
    if (reference === null) return [];
    return props.overlays.slice(0, 6).flatMap((overlay, index): OverlayLine[] => {
      if (overlay.hidden || overlay.series.kind !== props.series.kind) return [];
      const color = cssColor(`--market-overlay-${index + 1}`);
      if (overlay.series.kind === "intraday") {
        const points = sortedIntradayPoints();
        const firstShown =
          multiDayChartData()?.points.find((point) => point !== null) ??
          points[0];
        const base = (
          multiDayIntraday()
            ? previousSessionClose(overlay.series.points, firstShown?.timeMillis)
            : overlay.previousClose
        )?.toNumber();
        if (base === undefined || !(base > 0)) return [];
        const priceAt = new Map(
          overlay.series.points.map((point) => [
            point.timeMillis,
            point.price.toNumber(),
          ]),
        );
        const values = points.map((point) => {
          const price = priceAt.get(point.timeMillis);
          return price === undefined ? null : (reference * price) / base;
        });
        return [{ overlay, color, values, candles: null }];
      }
      const candleAt = new Map(
        overlay.series.candles.map((candle) => [candle.closeTimeMillis, candle]),
      );
      const aligned = visibleCandles().map((candle) =>
        candleAt.get(candle.closeTimeMillis),
      );
      // 各品种以自己在可视区里的第一根开盘价为 0：首根缺数据（晚上市、停牌）时顺延到它第一根有数据的。
      const base = aligned
        .slice(currentCandleWindow().start)
        .find((candle) => candle?.open.gt(0))
        ?.open.toNumber();
      if (base === undefined) return [];
      const scale = (value: Decimal) => (reference * value.toNumber()) / base;
      const values = aligned.map((candle) => (candle ? scale(candle.close) : null));
      // 单色 K 线按 ECharts 的 [开, 收, 低, 高] 换算；缺数据的根用 "-" 留空。
      const candles = aligned.map((candle) =>
        candle
          ? [scale(candle.open), scale(candle.close), scale(candle.low), scale(candle.high)]
          : ["-", "-", "-", "-"],
      );
      return [{ overlay, color, values, candles }];
    });
  });
  /**
   * 叠加序列：细折线与均线同宽（撞色时靠图例的品种名称区分）；K 线可改画单色 K 线（涨空心、跌实心，同花顺画法），分时只有折线。
   * 价格轴上不挂品种标签（同花顺也没有），名称与涨跌幅看图例。
   */
  function comparisonSeries(
    xValues: readonly number[] | null,
  ): Array<LineSeriesOption | CandlestickSeriesOption> {
    return overlayLines().map(({ overlay, color, values, candles }) => {
      const common = {
        id: `overlay:${overlay.key}`,
        name: overlay.name,
        xAxisIndex: 0,
        yAxisIndex: 0,
        silent: true,
        z: 3,
      };
      if (candles && props.overlayStyle === "candle")
        return {
          ...common,
          type: "candlestick",
          data: candles,
          itemStyle: { color: "transparent", color0: color, borderColor: color, borderColor0: color },
        } satisfies CandlestickSeriesOption;
      return {
        ...common,
        type: "line",
        data: xValues
          ? values.map((value, index) => [xValues[index]!, value])
          : [...values],
        showSymbol: false,
        symbol: "none",
        connectNulls: false,
        lineStyle: { color, width: 1.5 },
        itemStyle: { color },
      } satisfies LineSeriesOption;
    });
  }
  /** 头部图例：品种名用它的线色，数值是十字线所在点相对参考价的涨跌幅。 */
  function overlayHeaderItems(index: number): DetailHeaderItem[] {
    const reference = overlayReference();
    if (reference === null) return [];
    return overlayLines().map(({ overlay, color, values }) => {
      const value = values[index];
      return {
        label: overlay.name,
        value: formatHeaderPercent(
          value === null || value === undefined
            ? null
            : (value / reference - 1) * 100,
        ),
        style: { color },
      };
    });
  }
  /** K 线叠加时价格轴读数换成相对参考价的涨跌幅。 */
  function overlayPercentLabel(value: number): string {
    const reference = overlayReference();
    return reference === null
      ? priceFormatter().format(value)
      : percentFormatter().format(value / reference - 1);
  }
  /** 叠加时十字线停在价格轴上的读数，同样换成涨跌幅。 */
  const overlayAxisPointer = {
    label: {
      formatter: ({ value }: { value?: unknown }) => overlayPercentLabel(Number(value)),
    },
  };

  function intradayOption(): StockChartOption {
    if (props.series.kind !== "intraday") return {};
    const lineColor = cssColor("--market-intraday-line");
    // 坐标轴线、网格线与坐标文字取 KLineChart 的中性色（--market-axis / grid / axis-text），不借全局边框色。
    const axis = cssColor("--market-axis");
    const grid = cssColor("--market-grid");
    const muted = cssColor("--market-axis-text");
    const foreground = cssColor("--foreground");
    const axisLabelBase = { color: muted, fontSize: AXIS_FONT_SIZE };
    const marketUp = cssColor("--market-up");
    const marketDown = cssColor("--market-down");
    const points = sortedIntradayPoints();
    const intradayPanes = intradayPaneData();
    const hasIntradayPane = intradayPanes.length > 0;
    const multiDayData = multiDayChartData();
    const slotByPoint = new Map<StockIntradayPoint, number>();
    multiDayData?.points.forEach((point, slot) => {
      if (point) slotByPoint.set(point, slot);
    });
    const data = multiDayData
      ? points.map(
          (point) =>
            [slotByPoint.get(point) ?? 0, point.price.toNumber()] as [
              number,
              number,
            ],
        )
      : buildIntradayChartData(points, true);
    const volumeData = multiDayData
      ? points.map(
          (point) =>
            [slotByPoint.get(point) ?? 0, point.volume.toNumber()] as [
              number,
              number,
            ],
        )
      : buildIntradayVolumeChartData(points, true);
    const volumeDirections = buildIntradayVolumeDirections(
      points,
      intradayReferenceClose(),
      true,
    );
    const volumeColors = {
      up: cssColor("--market-up"),
      down: cssColor("--market-down"),
      neutral: muted,
    };
    // 保留详情图底部留白；有足够数据时在成交量下追加 MACD 副图。
    const bottomInset =
      props.fill && props.detail && !props.compact
        ? chartBottomInset(fullChartLayout(1, 0, true))
        : FULL_CHART_GRID_BOTTOM;
    const option = commonOption(
      intradayPanes.length,
      intradayPanes.findIndex((data) => data.pane === "MACD"),
      false,
      bottomInset,
      true,
      intradayPanes.map((data) => data.pane),
    );
    const volumeSplitNumber = axisSplitNumberForHeight(
      configuredGridHeight(option, 1, FULL_CHART_VOLUME_BASE_HEIGHT),
      24,
    );
    const volumeValues = volumeData
      .map(([, volume]) => volume)
      .filter((volume): volume is number => Number.isFinite(volume));
    const volumeMax = volumeValues.length > 0 ? Math.max(...volumeValues) : 0;
    const volumeTicks =
      volumeMax > 0
        ? buildLinearAxisTicks(0, volumeMax, volumeSplitNumber)
        : null;
    // 完整分时以昨收为中轴组织参考系：左价格、右涨跌幅、九条等分横线加竖向分隔。
    // 单日的中轴是当日昨收；多日的中轴是第一日昨收，价格范围覆盖所有展示日。列表小图不套这一层。
    const previousClose = intradayReferenceClose()?.isFinite()
      ? intradayReferenceClose()!.toNumber()
      : null;
    const frame = !props.compact
      ? buildIntradayFrame(
          [
            ...data.map(([, price]) => price),
            ...intradayVwap().map((value) => value?.toNumber() ?? Number.NaN),
            // 叠加线也要落在参考系里：以昨收为中轴的对称范围要盖住它们。
            ...overlayLines().flatMap(({ values }) =>
              values.map((value) => value ?? Number.NaN),
            ),
          ],
          previousClose,
        )
      : null;
    const frameTimeTicks =
      frame && !multiDayData ? intradayFrameTimeTicks(points) : null;
    const multiDaySlotTicks =
      frame && multiDayData
        ? multiDayFrameSlotTicks(multiDayData.sessionStartIndices)
        : null;
    // 刻度按偏离昨收的方向着色，适当降低饱和压迫感，让分时曲线与均价线成为视觉主角。
    const frameRich = {
      up: { color: cssColor("--market-up", 0.78) },
      down: { color: cssColor("--market-down", 0.78) },
      flat: { color: muted },
    };
    const frameLabel = (text: string, offset: number) =>
      `{${Math.abs(offset) < 1e-9 ? "flat" : offset > 0 ? "up" : "down"}|${text}}`;

    const timeAxis = {
      type: "time" as const,
      // 固定完整交易时段，盘中留白；主图和量柱复用该轴范围，不为未来时刻补行情。
      ...intradayAxisRange(points),
      // 避免边缘量柱扩展 time 轴，使上下图严格对齐开收盘边界。
      containShape: false,
      axisLine: { show: !props.compact, lineStyle: { color: axis } },
      // 竖向分隔线复用 axisTick 的自定义刻度位置，刻度本身不画。
      axisTick: {
        show: false,
        ...(frameTimeTicks ? { customValues: frameTimeTicks } : {}),
      },
      axisLabel: {
        show: !props.compact,
        ...axisLabelBase,
        hideOverlap: true,
        // 标签固定在与竖线相同的五个时刻上（对齐同花顺），不走自动刻度：自动刻度给整点更高优先级，
        // 变窄时开盘 09:30 会先被 hideOverlap 隐藏。五个标签优先级相同，showMinLabel/showMaxLabel
        // 保证首尾两个始终在，放不下时隐藏的是中间的。
        ...(frameTimeTicks
          ? { customValues: frameTimeTicks, showMinLabel: true }
          : {}),
        // 首标签（开盘时刻）从绘图区左缘起笔而不是居中于刻度，不会越过画布左边界，也就不必隐藏。
        alignMinLabel: "left" as const,
        showMaxLabel: true,
        // 午休边界上 11:30 与 13:00 压成同一坐标，展开会得到 13:00；这一刻度按同花顺标 11:30。
        // 压缩坐标在午休前与真实时间相同，所以直接格式化即为 11:30。
        formatter: (value: number | string) =>
          intradayAxisFormatter().format(
            Number(value) === frameTimeTicks?.[2]
              ? Number(value)
              : expandIntradayTimestamp(Number(value)),
          ),
      },
      // 五条竖线依次是开盘、10:30、午休边界、14:00、收盘：午休边界那条加深，与昨收横线交成四象限，
      // 其余四条只做淡分隔（颜色数组按线序循环，顺序必须与 intradayFrameTimeTicks 一致）。
      splitLine: frameTimeTicks
        ? {
            show: true,
            lineStyle: {
              color: [
                grid,
                grid,
                cssColor("--market-axis-text", 0.6),
                grid,
                grid,
              ],
              width: 1,
            },
          }
        : { show: false },
    };
    const multiDayLabelSlots = multiDayAxisLabelSlots(
      multiDayData?.sessionStartIndices ?? [],
    );
    const categoryAxisLastIndex = Math.max(
      0,
      (multiDayData?.axis.length ?? 1) - 1,
    );
    const categoryAxis = {
      type: "category" as const,
      data: multiDayData?.axis ?? [],
      min: 0,
      max: categoryAxisLastIndex,
      boundaryGap: false,
      axisLine: { show: !props.compact, lineStyle: { color: axis } },
      axisTick: { show: false },
      axisLabel: {
        show: !props.compact,
        ...axisLabelBase,
        hideOverlap: true,
        alignMinLabel: "left" as const,
        // 只在每日开盘（标日期）与最新一日的 10:30、11:30、14:00、15:00 出标签；用 interval 回调
        // 精确放行这些槽位，避免 ECharts 自动间隔跳过后一日的开盘槽位。首尾槽位都在其中，强制显示。
        interval: (index: number) => multiDayLabelSlots.has(index),
        showMinLabel: true,
        showMaxLabel: true,
        formatter: (value: number | string) => {
          const label = multiDayLabelSlots.get(Number(value));
          if (!label) return "";
          const latestDate =
            multiDayData?.sessionDates[multiDayData.sessionDates.length - 1];
          if ("time" in label) {
            return latestDate
              ? intradayAxisFormatter().format(
                  Date.parse(`${latestDate}T${label.time}:00+08:00`),
                )
              : "";
          }
          const date = multiDayData?.sessionDates[label.session];
          return date
            ? intradayAxisDateFormatter().format(
                Date.parse(`${date}T12:00:00+08:00`),
              )
            : "";
        },
      },
      // 多日只画日分界与最新一日 11:30 两种竖线，样式与单日午休边界同一加深色；
      // category 轴没有自定义刻度，用 interval 回调只放行目标槽位。
      // ECharts 会强制在首尾槽位各补一条分隔线，与网格边框重合；颜色数组按线序循环取色，
      // 所以按“首槽位 + 目标槽位 + 尾槽位”的实际出线顺序生成颜色，把首尾两条设为透明。
      splitLine: multiDaySlotTicks
        ? {
            show: true,
            interval: (index: number) => multiDaySlotTicks.includes(index),
            lineStyle: {
              color: [
                ...new Set([0, ...multiDaySlotTicks, categoryAxisLastIndex]),
              ]
                .sort((left, right) => left - right)
                .map((slot) =>
                  multiDaySlotTicks.includes(slot)
                    ? cssColor("--muted-foreground", 0.6)
                    : "transparent",
                ),
              width: 1,
            },
          }
        : { show: false },
    };
    const xAxis = multiDayData ? categoryAxis : timeAxis;
    // 详情页只在最底部网格显示 X 轴 pointer 标签，主图仅保留同步线。
    option.xAxis = props.compact
      ? xAxis
      : [
          {
            ...xAxis,
            gridIndex: 0,
            // 主图底边画一条实线，与下方量柱区分开。onZero 必须关掉：ECharts 默认把横轴线画到
            // 同一网格里任一包含 0 的纵轴的零点上，分时的涨跌幅轴恰好含 0%，横轴线会跑去和昨收线重叠。
            axisLine: {
              show: true,
              onZero: false,
              lineStyle: { color: axis },
            },
            axisLabel: { ...xAxis.axisLabel, show: false },
            axisPointer: { label: { show: false } },
          },
          {
            ...xAxis,
            gridIndex: 1,
            axisLabel: {
              ...xAxis.axisLabel,
              show: !hasIntradayPane && !props.compact,
            },
            axisPointer: {
              label: { show: !hasIntradayPane && !props.compact },
            },
          },
          // 副图各占一个网格（序号从 2 起），日期标签只画在最下面一个副图上。
          ...intradayPanes.map((_, paneIndex) => {
            const isLast = paneIndex === intradayPanes.length - 1;
            return {
              ...xAxis,
              gridIndex: 2 + paneIndex,
              axisLabel: { ...xAxis.axisLabel, show: !props.compact && isLast },
              axisPointer: { label: { show: !props.compact && isLast } },
            };
          }),
        ];

    const priceAxis = frame
      ? {
          type: "value" as const,
          min: frame.min,
          max: frame.max,
          position: "left" as const,
          axisLine: { show: false },
          axisTick: { show: false, customValues: frame.priceTicks },
          axisLabel: {
            show: true,
            ...axisLabelBase,
            showMinLabel: true,
            showMaxLabel: true,
            customValues: frame.priceTicks,
            rich: frameRich,
            // 刻度由偏离量四等分得到，会出现 293.585 这类多余小数，固定按品种位数（A 股两位、ETF 三位）。
            formatter: (value: number) =>
              frameLabel(
                headerPriceFormatter().format(value),
                value - frame.previousClose,
              ),
          },
          splitLine: {
            show: true,
            showMinLine: false,
            lineStyle: { color: grid },
          },
        }
      : {
          type: "value" as const,
          scale: true,
          min: nonNegativeAxisMin,
          position: "right" as const,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            show: !props.compact,
            ...axisLabelBase,
            formatter: (value: number) => priceFormatter().format(value),
          },
          splitLine: {
            show: !props.compact,
            showMinLine: false,
            lineStyle: { color: grid },
          },
        };
    // 右轴只标涨跌幅：跌幅不带负号，颜色已经说明方向；横线由左轴统一画，避免重叠双线。
    const percentAxis = frame
      ? {
          type: "value" as const,
          gridIndex: 0,
          min: frame.percentTicks[0]!,
          max: frame.percentTicks[frame.percentTicks.length - 1]!,
          position: "right" as const,
          axisLine: { show: false },
          axisTick: { show: false, customValues: frame.percentTicks },
          axisLabel: {
            show: true,
            ...axisLabelBase,
            showMinLabel: true,
            showMaxLabel: true,
            customValues: frame.percentTicks,
            rich: frameRich,
            formatter: (value: number) =>
              frameLabel(
                percentFormatter().format(Math.abs(value) / 100),
                value,
              ),
          },
          splitLine: { show: false },
          axisPointer: {
            label: {
              formatter: ({ value }: { value?: unknown }) => {
                const numericValue =
                  typeof value === "number" ? value : Number(value);
                return Number.isFinite(numericValue)
                  ? percentFormatter().format(numericValue / 100)
                  : "";
              },
            },
          },
        }
      : null;
    const volumeAxis = {
      type: "value" as const,
      gridIndex: 1,
      // 详情分时的主图价格轴在左侧，成交量轴也放左侧便于沿同一列读取；列表/卡片保持原布局。
      position:
        props.detail && !props.compact ? ("left" as const) : ("right" as const),
      axisLine: { show: false },
      axisTick: {
        show: false,
        ...(volumeTicks ? { customValues: volumeTicks } : {}),
      },
      axisLabel: {
        show: true,
        // VOL 网格紧贴价格网格；隐藏最高标签，避免与价格轴最低标签上下相撞。
        showMaxLabel: false,
        ...axisLabelBase,
        ...(volumeTicks
          ? {
              customValues: volumeTicks,
              showMinLabel: true,
              hideOverlap: false,
            }
          : {}),
        formatter: (value: number) => compactFormatter().format(value),
      },
      // 量柱区按当前网格高度控制刻度密度，避免小图拥挤、大图浪费空间。
      splitNumber: volumeSplitNumber,
      ...(volumeTicks
        ? { min: volumeTicks[0], max: volumeTicks[volumeTicks.length - 1] }
        : {}),
      splitLine: {
        show: !props.compact,
        showMinLine: false,
        showMaxLine: false,
        lineStyle: { color: grid },
      },
    };
    const paneAxisIndex = percentAxis ? 3 : 2;
    // 副图按可用高度控制刻度密度；RSI 固定 0–100，MACD 保留 0 中轴，KDJ/量比使用当前数据边界。
    const paneAxes = intradayPanes.map((data, paneIndex) => {
      const paneSplitNumber = axisSplitNumberForHeight(
        configuredGridHeight(
          option,
          2 + paneIndex,
          FULL_CHART_PANE_BASE_HEIGHT,
        ),
        24,
      );
      const paneValues = (
        data.ratio ? [data.ratio] : data.lines.map((line) => line.values)
      )
        .flat()
        .filter(
          (value): value is number => value !== null && Number.isFinite(value),
        );
      const paneMin = paneValues.length > 0 ? Math.min(...paneValues) : 0;
      const paneMax = paneValues.length > 0 ? Math.max(...paneValues) : 0;
      const macdExtent = Math.max(Math.abs(paneMin), Math.abs(paneMax));
      const paneTicks =
        data.pane === "RSI"
          ? buildRsiAxisTicks(paneSplitNumber)
          : data.pane === "MACD"
            ? buildSymmetricAxisTicks(macdExtent, paneSplitNumber)
            : buildLinearAxisTicks(paneMin, paneMax, paneSplitNumber);
      return {
        type: "value" as const,
        gridIndex: 2 + paneIndex,
        // 与价格轴同侧：有参考系时左侧已留出价格刻度宽度，刻度与主图对齐成一列。
        position: frame ? ("left" as const) : ("right" as const),
        ...(paneTicks
          ? { min: paneTicks[0], max: paneTicks[paneTicks.length - 1] }
          : { scale: true, splitNumber: paneSplitNumber }),
        axisLine: { show: false },
        axisTick: {
          show: false,
          ...(paneTicks ? { customValues: paneTicks } : {}),
        },
        // 加载中的副图没有数据，数据到达前不画刻度与分隔线（同 K 线副图）
        axisLabel: {
          show: !props.compact && !data.loading,
          ...axisLabelBase,
          ...(paneTicks
            ? {
                customValues: paneTicks,
                showMinLabel: true,
                showMaxLabel: true,
                hideOverlap: false,
              }
            : {}),
          // 首尾标签收进网格内：左侧上方紧挨 MACD 头部，居中对齐会与头部文字重叠。
          verticalAlignMaxLabel: "top" as const,
          verticalAlignMinLabel: "bottom" as const,
          formatter: (value: number) => priceFormatter().format(value),
        },
        splitLine: {
          show: !props.compact && !data.loading,
          lineStyle: { color: grid },
        },
      };
    });
    // 详情分时的成交量与指标副图左侧已有刻度；右侧补同一组刻度，保持两侧逐档对齐但不重复绘制横线。
    const mirrorIntradayAxes = props.detail && !props.compact;
    const mirroredVolumeAxis = mirrorIntradayAxes
      ? {
          ...volumeAxis,
          position: "right" as const,
          alignTicks: true,
          splitLine: { show: false },
        }
      : null;
    const mirroredPaneAxes =
      mirrorIntradayAxes && frame
        ? paneAxes.map((axis) => ({
            ...axis,
            position: "right" as const,
            alignTicks: true,
            splitLine: { show: false },
          }))
        : [];
    option.yAxis = props.compact
      ? priceAxis
      : [
          priceAxis,
          volumeAxis,
          ...(percentAxis ? [percentAxis] : []),
          ...paneAxes,
          ...(mirroredVolumeAxis ? [mirroredVolumeAxis] : []),
          ...mirroredPaneAxes,
        ];
    option.tooltip = {
      ...option.tooltip,
      formatter: (params: unknown) => {
        const index = tooltipDataIndex(params);
        const point = index === null ? undefined : points[index];
        if (!point) return "";
        const indicatorRows = intradayPanes
          .flatMap((data) => data.lines)
          .flatMap((line) => {
            const value = index === null ? null : line.values[index];
            return value === null || value === undefined
              ? []
              : [
                  [
                    indicatorLabel(line),
                    (isVolumePane(line.indicator)
                      ? compactFormatter()
                      : priceFormatter()
                    ).format(value),
                  ] as const,
                ];
          });
        return tooltipHtml(
          intradayTooltipFormatter().format(point.timeMillis),
          lineColor,
          [
            [t("chat.stockCard.price"), formatDecimal(point.price)],
            ...(vwapEnabled() && index !== null
              ? [
                  [
                    t("stockChart.tooltip.vwap"),
                    formatHeaderDecimal(intradayVwap()[index]),
                  ] as const,
                ]
              : []),
            [t("chat.stockCard.volume"), formatCompact(point.volume)],
            [t("chat.stockCard.turnover"), formatCompact(point.turnover)],
            ...indicatorRows,
          ],
        );
      },
    };
    const priceSeries: LineSeriesOption = {
      type: "line",
      data,
      showSymbol: false,
      symbol: "none",
      smooth: false,
      connectNulls: true,
      lineStyle: { color: lineColor, width: 1 },
      itemStyle: { color: lineColor },
      // 价格线下方的渐变填充同 KLineChart 的分时：上沿 0.2、下沿 0.01 的同色。
      // 只给完整分时图；列表里的小图（compact）只画线。
      ...(props.compact
        ? {}
        : {
            areaStyle: {
              color: {
                type: "linear" as const,
                x: 0,
                y: 0,
                x2: 0,
                y2: 1,
                colorStops: [
                  { offset: 0, color: cssColor("--market-intraday-line", 0.2) },
                  { offset: 1, color: cssColor("--market-intraday-line", 0.01) },
                ],
              },
            },
          }),
      // 昨收线是参考系的横轴，实线加深；无参考系（缺昨收或多日缺基准）时不画。
      markLine:
        frame
          ? {
              silent: true,
              symbol: ["none", "none"],
              label: { show: false },
              lineStyle: {
                color: cssColor("--market-axis-text", 0.6),
                type: "solid",
                width: 1,
              },
              data: [{ yAxis: frame.previousClose }],
            }
          : undefined,
    };
    // 右轴挂一条透明的涨跌幅序列，让轴参与布局与十字光标，不额外可见。
    const percentSeries: LineSeriesOption | null =
      frame
        ? {
            type: "line",
            data: data.map(([time, price]) => [
              time,
              ((price - frame.previousClose) / frame.previousClose) * 100,
            ]),
            xAxisIndex: 0,
            yAxisIndex: 2,
            showSymbol: false,
            symbol: "none",
            silent: true,
            lineStyle: { width: 0, opacity: 0 },
            itemStyle: { opacity: 0 },
            tooltip: { show: false },
          }
        : null;
    const volumeSeries: BarSeriesOption = {
      type: "bar",
      xAxisIndex: 1,
      yAxisIndex: 1,
      data: volumeData.map((value, index) => ({
        value,
        itemStyle: { color: volumeColors[volumeDirections[index]!] },
      })),
      barMaxWidth: 8,
    };
    const vwapSeries: LineSeriesOption = {
      type: "line",
      name: t("stockChart.tooltip.vwap"),
      data: data.map(([time], index) => [
        time,
        intradayVwap()[index]?.toNumber() ?? null,
      ]),
      xAxisIndex: 0,
      yAxisIndex: 0,
      showSymbol: false,
      symbol: "none",
      smooth: false,
      connectNulls: false,
      lineStyle: { color: cssColor("--market-vwap"), width: 1 },
      itemStyle: { color: cssColor("--market-vwap") },
    };
    const indicatorSeries: Array<LineSeriesOption | BarSeriesOption> = [];
    intradayPanes.forEach((paneData, paneIndex) =>
      paneData.lines.forEach((line) => {
        const color = indicatorLineColor(line.indicator, line.line);
        const lineData = data.map(
          ([time], index) =>
            [time, line.values[index]] as [number, number | null],
        );
        if (line.line === "histogram") {
          indicatorSeries.push({
            type: "bar" as const,
            name: indicatorLabel(line),
            xAxisIndex: 2 + paneIndex,
            yAxisIndex: paneAxisIndex + paneIndex,
            data: lineData.map(([time, value]) => ({
              value: [time, value],
              itemStyle: {
                color:
                  value === null
                    ? color
                    : signedColor(value, marketUp, marketDown, foreground),
                opacity: MARKET_BAR_OPACITY,
              },
            })),
            barMaxWidth: 6,
          } satisfies BarSeriesOption);
          return;
        }
        indicatorSeries.push({
          type: "line" as const,
          name: indicatorLabel(line),
          data: lineData,
          xAxisIndex: 2 + paneIndex,
          yAxisIndex: paneAxisIndex + paneIndex,
          showSymbol: false,
          symbol: "none",
          connectNulls: false,
          lineStyle: { color, width: 1.5 },
          itemStyle: { color },
          markLine:
            line.indicator === "MACD" && line.line === "dif"
              ? {
                  silent: true,
                  symbol: ["none", "none"],
                  label: { show: false },
                  lineStyle: { color: axis, type: "dashed", width: 1 },
                  data: [{ yAxis: 0 }],
                }
              : undefined,
        } satisfies LineSeriesOption);
      }),
    );
    const ratioColor = cssColor(INTRADAY_RATIO_COLOR);
    const ratioSeries: LineSeriesOption[] = intradayPanes.flatMap(
      (paneData, paneIndex) =>
        paneData.ratio
          ? [
              {
                type: "line" as const,
                name: t("stockChart.indicators.volumeRatio"),
                data: data.map(([time], index) => [
                  time,
                  paneData.ratio?.[index] ?? null,
                ]),
                xAxisIndex: 2 + paneIndex,
                yAxisIndex: paneAxisIndex + paneIndex,
                showSymbol: false,
                symbol: "none" as const,
                // 两日分时的日界线中间存在空槽，量比线直接跨过空值连接，避免被切成两段。
                connectNulls: true,
                lineStyle: { color: ratioColor, width: 1.5 },
                itemStyle: { color: ratioColor },
              } satisfies LineSeriesOption,
            ]
          : [],
    );
    option.series = props.compact
      ? [priceSeries]
      : [
          priceSeries,
          volumeSeries,
          ...(vwapEnabled() ? [vwapSeries] : []),
          ...(percentSeries ? [percentSeries] : []),
          ...comparisonSeries(data.map(([x]) => x)),
          ...indicatorSeries,
          ...ratioSeries,
        ];
    return option;
  }

  function twoDayOption(): StockChartOption {
    if (props.series.kind !== "intraday") return {};
    const primary = cssColor("--primary");
    const data = buildTwoDayChartData(sortedIntradayPoints(), true);
    // 第二日整条线一个颜色，由最新价相对基准（第一日收盘）的涨跌决定；没有基准时沿用 primary。
    const latest =
      [...data.current].reverse().find((value) => value !== null) ?? null;
    const currentColorVar =
      data.baseline === null || latest === null
        ? "--primary"
        : latest > data.baseline
          ? "--market-up"
          : latest < data.baseline
            ? "--market-down"
            : "--foreground";
    const currentColor = cssColor(currentColorVar);
    const option = commonOption();

    option.xAxis = {
      type: "category",
      data: data.axis,
      // 使用完整交易日槽位固定边界，第二日盘中末点之后保持空白，不随有效价格范围收缩。
      min: 0,
      max: Math.max(0, data.axis.length - 1),
      boundaryGap: false,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { show: false },
      splitLine: { show: false },
    };
    option.yAxis = {
      type: "value",
      scale: true,
      min: nonNegativeAxisMin,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { show: false },
      splitLine: { show: false },
    };
    option.tooltip = {
      ...option.tooltip,
      formatter: (params: unknown) => {
        const index = tooltipDataIndex(params);
        const point = index === null ? undefined : data.points[index];
        if (!point || index === null) return "";
        const accent = index < data.currentStartIndex ? primary : currentColor;
        return tooltipHtml(
          intradayTooltipFormatter().format(point.timeMillis),
          accent,
          [
            [t("chat.stockCard.price"), formatDecimal(point.price)],
            [t("chat.stockCard.volume"), formatCompact(point.volume)],
            [t("chat.stockCard.turnover"), formatCompact(point.turnover)],
          ],
        );
      },
    };

    // 两日火花图使用稍清晰的 1.25px 圆角描边与极轻面积渐变，并画淡虚线基准，提升列表行内视觉质感。
    const line = (
      values: Array<number | null>,
      colorVar: string,
      areaTopOpacity: number,
      showBaseline: boolean,
    ): LineSeriesOption => {
      const color = cssColor(colorVar);
      return {
        type: "line",
        data: values,
        showSymbol: false,
        symbol: "none",
        smooth: false,
        connectNulls: false,
        lineStyle: { color, width: 1.25, cap: "round", join: "round" },
        itemStyle: { color },
        areaStyle: {
          color: {
            type: "linear" as const,
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: cssColor(colorVar, areaTopOpacity) },
              { offset: 1, color: cssColor(colorVar, 0) },
            ],
          },
        },
        ...(showBaseline && data.baseline !== null
          ? {
              markLine: {
                silent: true,
                symbol: ["none", "none"],
                label: { show: false },
                lineStyle: {
                  color: cssColor("--market-axis-text", 0.3),
                  type: "dashed" as const,
                  width: 1,
                },
                data: [{ yAxis: data.baseline }],
              },
            }
          : {}),
      };
    };
    option.series =
      data.currentStartIndex === 0
        ? [line(data.current, currentColorVar, 0.14, true)]
        : [
            line(data.previous, "--primary", 0.06, true),
            line(data.current, currentColorVar, 0.14, false),
          ];
    return option;
  }

  function candlestickOption(): StockChartOption {
    if (props.series.kind !== "candlesticks") return {};
    const marketUp = cssColor("--market-up");
    const marketDown = cssColor("--market-down");
    // 坐标轴线、网格线与坐标文字取 KLineChart 的中性色（--market-axis / grid / axis-text），不借全局边框色。
    const axis = cssColor("--market-axis");
    const grid = cssColor("--market-grid");
    const muted = cssColor("--market-axis-text");
    const foreground = cssColor("--foreground");
    const axisLabelBase = { color: muted, fontSize: AXIS_FONT_SIZE };
    const candles = sortedCandles();
    // 历史充足时跳过预热段，不足时保留全部；K 线与指标共享索引，未满窗口的指标值仍为 null。
    const candleIndices = visibleCandleIndices();
    const visible = visibleCandles();
    const data = buildCandlestickChartData(visible);
    const axisLabels = buildCandlestickAxisLabels(data.timestamps, locale);
    const adaptiveAxisLabels = props.detail && !props.compact;
    const indicators = indicatorData();
    const macdPaneIndex = indicators.panes.findIndex(
      (pane) => pane.indicator === "MACD",
    );
    const option = commonOption(
      indicators.panes.length,
      macdPaneIndex,
      showVolumeHeader() || indicators.volumeOverlays.length > 0,
      FULL_CHART_GRID_BOTTOM,
      !volumeAsPane(),
      indicators.panes.map((pane) => pane.indicator),
    );
    // 副图在 ECharts 网格/坐标轴数组中的起始序号：有固定量柱网格时为 2，否则紧跟价格网格为 1。
    const paneOffset = volumeAsPane() ? 1 : 2;
    const volumeSplitNumber = axisSplitNumberForHeight(
      configuredGridHeight(option, 1, FULL_CHART_VOLUME_BASE_HEIGHT),
      24,
    );
    if (candleZoomEnabled()) {
      // 用户缩放过就沿用百分比窗口；否则按所选范围的轴内下标开窗，轴外仍保留全部历史供滚轮缩出。
      const initial = candleInitialZoom() ?? {
        startValue: 0,
        endValue: Math.max(visible.length - 1, 0),
      };
      const zoomWindow = props.candleZoomRange
        ? { start: props.candleZoomRange.start, end: props.candleZoomRange.end }
        : { startValue: initial.startValue, endValue: initial.endValue };
      option.dataZoom = {
        type: "inside",
        xAxisIndex: "all",
        filterMode: "filter",
        ...zoomWindow,
        // category 窗口跨度为首尾下标之差，比根数少 1。
        minValueSpan: Math.min(
          minZoomCandles() - 1,
          Math.max(visible.length - 1, 0),
        ),
        zoomOnMouseWheel: true,
        // 开了区间统计时左键拖动留给拖选，平移改由横向滚轮、Shift+滚轮与方向键（见 controller 的 wheel）。
        moveOnMouseMove: !rangeStatsEnabled(),
        moveOnMouseWheel: false,
        // 默认节流 100ms 时，拖动中按旧轴算出的窗口会晚于补页的重绘才派发，把平移过的窗口按旧百分比覆盖回去（视野跳一页）；
        // 不节流则每次拖动当场派发，补页重绘之后的事件都按新轴计算。
        throttle: 0,
      };
    }

    // 详情图的刻度由我们按当前窗口计算，标签与竖向刻度线同源；滚轮缩放后在 datazoom 事件里重算。
    const axisInterval = adaptiveAxisLabels
      ? candleAxisInterval(
          !candleZoomEnabled()
            ? { start: 0, end: Math.max(visible.length - 1, 0) }
            : currentCandleWindow(),
        )
      : null;
    const xAxis = {
      type: "category" as const,
      containShape: false,
      boundaryGap: true,
      data: data.timestamps,
      axisLine: { show: !props.compact, lineStyle: { color: axis } },
      axisTick: { show: false },
      axisLabel: {
        show: !props.compact,
        ...axisLabelBase,
        hideOverlap: true,
        interval: axisInterval ?? 0,
        // 首标签左对齐起笔（落在第一根 K 线的刻度处），不再居中溢出左边界，详情图始终保留窗口首标签。
        alignMinLabel: "left" as const,
        showMinLabel: adaptiveAxisLabels ? true : undefined,
        showMaxLabel: adaptiveAxisLabels ? true : undefined,
        formatter: (value: string | number, index: number) => {
          if (!adaptiveAxisLabels) return axisLabels[index] ?? "";
          const timestamp = Number(value);
          return Number.isFinite(timestamp)
            ? candleAxisFormatter().format(timestamp)
            : "";
        },
      },
      // 竖向刻度线与日期标签共用同一个刻度函数（主图隐藏标签也不影响）；
      // alignWithLabel 让线穿过标签对应的那根 K 线中心而非柱间隙。会话行情卡等非详情图不画。
      splitLine: axisInterval
        ? {
            show: true,
            interval: axisInterval,
            alignWithLabel: true,
            lineStyle: { color: grid },
          }
        : { show: false },
    };
    // 多窗格共用一条 X 轴 pointer 标签，避免 K 线、成交量和指标区重复显示。
    option.xAxis = props.compact
      ? xAxis
      : [
          {
            ...xAxis,
            gridIndex: 0,
            // 主图底边画一条实线，与下方量柱区分开。onZero 必须关掉：ECharts 默认把横轴线画到
            // 同一网格里任一包含 0 的纵轴的零点上，分时的涨跌幅轴恰好含 0%，横轴线会跑去和昨收线重叠。
            axisLine: {
              show: true,
              onZero: false,
              lineStyle: { color: axis },
            },
            // 没有量柱网格也没有副图时，主图自己承担日期轴标签。
            axisLabel: {
              ...xAxis.axisLabel,
              show: volumeAsPane() && indicators.panes.length === 0,
            },
            axisPointer: {
              label: { show: volumeAsPane() && indicators.panes.length === 0 },
            },
          },
          ...(volumeAsPane()
            ? []
            : [
                {
                  ...xAxis,
                  gridIndex: 1,
                  axisLabel: {
                    ...xAxis.axisLabel,
                    show: indicators.panes.length === 0,
                  },
                  axisPointer: {
                    label: { show: indicators.panes.length === 0 },
                  },
                },
              ]),
          ...indicators.panes.map((pane, index) => ({
            ...xAxis,
            gridIndex: index + paneOffset,
            axisLabel: {
              ...xAxis.axisLabel,
              show: index === indicators.panes.length - 1,
            },
            axisPointer: {
              label: { show: index === indicators.panes.length - 1 },
            },
            // RSI 与下方图表之间保留间距，不重复绘制底部横轴线。
            axisLine:
              pane.indicator === "RSI" ? { show: false } : xAxis.axisLine,
          })),
        ];

    // 上下按 PRICE_AXIS_MARGIN 留白，与另外两个基座一致；边界不是整刻度，首尾标签不画。
    const priceAxis = {
      type: "value" as const,
      scale: true,
      min: ({ min, max }: { min: number; max: number }) =>
        Math.max(0, min - (max - min) * PRICE_AXIS_RANGE_PAD),
      max: ({ min, max }: { min: number; max: number }) =>
        max + (max - min) * PRICE_AXIS_RANGE_PAD,
      position: "right" as const,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        showMinLabel: false,
        showMaxLabel: false,
        show: !props.compact,
        ...axisLabelBase,
        // 叠加对比时刻度读涨跌幅（相对可视区首根开盘价），十字线读数同理。
        formatter: overlayPercentLabel,
      },
      ...(overlayReference() !== null ? { axisPointer: overlayAxisPointer } : {}),
      splitLine: {
        show: !props.compact,
        showMinLine: false,
        lineStyle: { color: grid },
      },
    };
    const volumeAxis = {
      type: "value" as const,
      gridIndex: 1,
      position: "right" as const,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        show: true,
        // VOL 网格紧贴价格网格；隐藏最高标签，避免与价格轴最低标签上下相撞。
        showMaxLabel: false,
        ...axisLabelBase,
        formatter: (value: number) => compactFormatter().format(value),
      },
      // 量柱区按当前网格高度控制刻度密度，避免小图拥挤、大图浪费空间。
      splitNumber: volumeSplitNumber,
      splitLine: {
        show: !props.compact,
        showMinLine: false,
        showMaxLine: false,
        lineStyle: { color: grid },
      },
    };
    const oscillatorAxes = indicators.panes.map((pane, index) => {
      const paneHeight = configuredGridHeight(
        option,
        index + paneOffset,
        FULL_CHART_PANE_BASE_HEIGHT,
      );
      const paneSplitNumber = axisSplitNumberForHeight(paneHeight, 24);
      const paneValues = pane.lines
        .flatMap((line) => line.values)
        .filter(
          (value): value is number => value !== null && Number.isFinite(value),
        );
      const paneMin = paneValues.length > 0 ? Math.min(...paneValues) : 0;
      const paneMax = paneValues.length > 0 ? Math.max(...paneValues) : 0;
      const paneExtent = Math.max(Math.abs(paneMin), Math.abs(paneMax));
      const fixedTicks =
        pane.indicator === "RSI" || pane.indicator === "DMI"
          ? buildLinearAxisTicks(0, 100, paneSplitNumber)
          : pane.indicator === "WR"
            ? buildLinearAxisTicks(-100, 0, paneSplitNumber)
            : pane.indicator === "CCI" ||
                pane.indicator === "MACD" ||
                pane.indicator === "DMA"
              ? buildSymmetricAxisTicks(paneExtent, paneSplitNumber)
              : null;
      // 成交额量级大（亿/万），轴标签用紧凑格式；与成交量一样从 0 起算。
      const isAmount = isVolumePane(pane.indicator);
      return {
        type: "value" as const,
        gridIndex: index + paneOffset,
        min: isAmount ? 0 : fixedTicks?.[0],
        max: fixedTicks?.[fixedTicks.length - 1],
        position: "right" as const,
        axisLine: { show: false },
        axisTick: {
          show: false,
          ...(fixedTicks ? { customValues: fixedTicks } : {}),
        },
        // 加载中的副图没有数据，ECharts 会画出无意义的默认刻度，数据到达前不画刻度与分隔线
        axisLabel: {
          show: !props.compact && !pane.loading,
          hideOverlap: true,
          ...axisLabelBase,
          ...(fixedTicks
            ? {
                customValues: fixedTicks,
                showMinLabel: true,
                showMaxLabel: true,
              }
            : {}),
          formatter: (value: number) =>
            (isAmount ? compactFormatter() : priceFormatter()).format(value),
        },
        splitNumber: paneSplitNumber,
        splitLine: {
          show: !props.compact && !pane.loading,
          lineStyle: { color: grid },
        },
      };
    });
    option.yAxis = props.compact
      ? priceAxis
      : [priceAxis, ...(volumeAsPane() ? [] : [volumeAxis]), ...oscillatorAxes];
    option.tooltip = {
      ...option.tooltip,
      formatter: (params: unknown) => {
        const index = tooltipDataIndex(params);
        if (index === null) return "";
        const timestamp = data.timestamps[index];
        const candleIndex = candleIndices[index];
        const candle = candles[candleIndex];
        if (!candle) return "";
        const indicatorRows = [
          ...indicators.overlays,
          // 量类副图的 MA 参考线不进悬停提示（与 VOL 均线一致）；成交量提示里已有，只保留成交额本身。
          ...indicators.panes.flatMap((pane) =>
            pane.indicator === "VOL"
              ? []
              : pane.indicator === "AMOUNT"
                ? pane.lines.slice(0, 1)
                : pane.lines,
          ),
        ].flatMap((line) => {
          const value = line.values[candleIndex];
          return value === null || value === undefined
            ? []
            : [[indicatorLabel(line), priceFormatter().format(value)] as const];
        });
        return tooltipHtml(
          candleTooltipFormatter().format(timestamp),
          candle.close.gte(candle.open) ? marketUp : marketDown,
          [
            [t("chat.stockCard.open"), formatDecimal(candle.open)],
            [t("chat.stockCard.close"), formatDecimal(candle.close)],
            [t("chat.stockCard.high"), formatDecimal(candle.high)],
            [t("chat.stockCard.low"), formatDecimal(candle.low)],
            [t("chat.stockCard.volume"), formatCompact(candle.volume)],
            ...(props.detail
              ? [
                  [
                    t("stockChart.tooltip.turnoverRate"),
                    formatTurnoverRate(candle.volume),
                  ] as const,
                ]
              : []),
            [t("chat.stockCard.turnover"), formatCompact(candle.turnover)],
            ...indicatorRows,
          ],
        );
      },
    };
    const priceSeries: CandlestickSeriesOption = {
      type: "candlestick",
      data: data.values,
      ...(props.compact ? { barWidth: COMPACT_CANDLE_BAR_WIDTH } : {}),
      itemStyle: {
        color: marketUp,
        color0: marketDown,
        borderColor: marketUp,
        borderColor0: marketDown,
      },
    };
    if (props.compact) {
      option.grid = {
        left: "center",
        width: data.values.length * COMPACT_CANDLE_SLOT_WIDTH,
        top: 4,
        bottom: 4,
        containLabel: false,
      };
    }
    const volumeSeries: BarSeriesOption = {
      type: "bar",
      xAxisIndex: 1,
      yAxisIndex: 1,
      data: data.volumes.map((value, index) => {
        const candle = visible[index];
        return {
          value,
          itemStyle: {
            color: candle?.close.gte(candle.open) ? marketUp : marketDown,
          },
        };
      }),
      ...VOLUME_BAR_WIDTH,
    };
    const overlaySeries: Array<LineSeriesOption | ScatterSeriesOption> = [];
    for (const line of indicators.overlays) {
      const color = indicatorLineColor(line.indicator, line.line);
      if (line.indicator === "SAR") {
        overlaySeries.push({
          type: "scatter",
          name: indicatorLabel(line),
          data: candleIndices.flatMap((candleIndex, visibleIndex) => {
            const value = line.values[candleIndex];
            const candle = visible[visibleIndex];
            if (value === null || !candle) return [];
            const pointColor =
              value <= candle.close.toNumber() ? marketUp : marketDown;
            return [
              {
                value: [visibleIndex, value],
                itemStyle: {
                  color: "transparent",
                  borderColor: pointColor,
                  borderWidth: 1.5,
                },
              },
            ];
          }),
          xAxisIndex: 0,
          yAxisIndex: 0,
          symbol: "circle",
          symbolSize: 7,
          itemStyle: { color: "transparent", borderWidth: 1.5 },
        } satisfies ScatterSeriesOption);
        continue;
      }
      overlaySeries.push({
        type: "line",
        name: indicatorLabel(line),
        data: candleIndices.map((index) => line.values[index]),
        xAxisIndex: 0,
        yAxisIndex: 0,
        showSymbol: false,
        symbol: "none",
        connectNulls: false,
        lineStyle: {
          color,
          width: 1.5,
          type:
            line.line === "middle"
              ? "dashed"
              : line.line === "lower"
                ? "dotted"
                : "solid",
          opacity: line.line === "lower" ? 0.55 : 1,
        },
        itemStyle: { color },
      } satisfies LineSeriesOption);
    }
    const volumeOverlaySeries: LineSeriesOption[] =
      indicators.volumeOverlays.map((line) => {
        const color = indicatorLineColor(line.indicator, line.line);
        return {
          type: "line",
          name: indicatorLabel(line),
          data: candleIndices.map((index) => line.values[index]),
          xAxisIndex: 1,
          yAxisIndex: 1,
          showSymbol: false,
          symbol: "none",
          connectNulls: false,
          lineStyle: { color, width: 1.5 },
          itemStyle: { color },
        };
      });
    const paneSeries = indicators.panes.flatMap((pane, paneIndex) =>
      pane.lines.map((line) => {
        const color = indicatorLineColor(line.indicator, line.line);
        // 成交额柱与主图 K 线、成交量柱同色（按该根 K 线涨跌着色）。
        if (isVolumePane(line.indicator)) {
          return {
            type: "bar" as const,
            name: indicatorLabel(line),
            xAxisIndex: paneIndex + paneOffset,
            yAxisIndex: paneIndex + paneOffset,
            data: candleIndices.map((index) => {
              const value = line.values[index];
              const candle = candles[index];
              return value === null || value === undefined
                ? null
                : {
                    value,
                    itemStyle: {
                      color: candle?.close.gte(candle.open)
                        ? marketUp
                        : marketDown,
                    },
                  };
            }),
            ...VOLUME_BAR_WIDTH,
          } satisfies BarSeriesOption;
        }
        if (line.line === "histogram") {
          return {
            type: "bar" as const,
            name: indicatorLabel(line),
            xAxisIndex: paneIndex + paneOffset,
            yAxisIndex: paneIndex + paneOffset,
            data: candleIndices
              .map((index) => line.values[index])
              .map((value) =>
                value === null
                  ? null
                  : {
                      value,
                      itemStyle: {
                        color: signedColor(value, marketUp, marketDown, foreground),
                        opacity: MARKET_BAR_OPACITY,
                      },
                    },
              ),
            barMaxWidth: 6,
          } satisfies BarSeriesOption;
        }
        return {
          type: "line" as const,
          name: indicatorLabel(line),
          xAxisIndex: paneIndex + paneOffset,
          yAxisIndex: paneIndex + paneOffset,
          data: candleIndices.map((index) => line.values[index]),
          showSymbol: false,
          symbol: "none",
          connectNulls: false,
          lineStyle: { color, width: 1.5 },
          itemStyle: { color },
          markLine:
            pane.indicator === "MACD" && line.line === "dif"
              ? {
                  silent: true,
                  symbol: ["none", "none"],
                  label: { show: false },
                  lineStyle: {
                    color: axis,
                    type: "dashed",
                    width: 1,
                  },
                  data: [{ yAxis: 0 }],
                }
              : undefined,
        } satisfies LineSeriesOption;
      }),
    );
    // MACD 金叉、死叉：金叉在 DIF 下方画涨色上三角，死叉在上方画跌色下三角；只是标注，不参与悬停。
    const macdCrossSeries: ScatterSeriesOption[] = indicators.panes.flatMap(
      (pane, paneIndex) => {
        if (pane.indicator !== "MACD") return [];
        const dif = pane.lines.find((line) => line.line === "dif")?.values;
        const dea = pane.lines.find((line) => line.line === "dea")?.values;
        if (!dif || !dea) return [];
        const visible = new Map(
          candleIndices.map((index, position) => [index, position]),
        );
        const crosses = calculateMacdCrosses(dif, dea).flatMap((cross) => {
          const position = visible.get(cross.index);
          return position === undefined ? [] : [{ ...cross, position }];
        });
        if (crosses.length === 0) return [];
        return [
          {
            type: "scatter" as const,
            silent: true,
            xAxisIndex: paneIndex + paneOffset,
            yAxisIndex: paneIndex + paneOffset,
            symbol: "triangle",
            symbolSize: MACD_CROSS_SIZE,
            data: crosses.map(({ position, index, kind }) => ({
              value: [position, dif[index]!],
              symbolRotate: kind === "golden" ? 0 : 180,
              symbolOffset: [
                0,
                kind === "golden" ? MACD_CROSS_OFFSET : -MACD_CROSS_OFFSET,
              ],
              itemStyle: { color: kind === "golden" ? marketUp : marketDown },
            })),
          } satisfies ScatterSeriesOption,
        ];
      },
    );
    // 标记是锚在最高价、向上偏移的事件色小方块，标签字写在方块里；悬停浮层由控制器与 StockChart.tsx 负责。
    const markSeries: ScatterSeriesOption[] =
      renderedMarks().length === 0
        ? []
        : [
            {
              id: CANDLE_MARK_SERIES_ID,
              type: "scatter",
              data: renderedMarks().map(({ visibleIndex, candle, marks }) => ({
                value: [visibleIndex, candle.high.toNumber()],
                label: {
                  formatter: [...new Set(marks.map((mark) => mark.label))].join(
                    "",
                  ),
                },
              })),
              xAxisIndex: 0,
              yAxisIndex: 0,
              symbol: "circle",
              symbolSize: 15,
              symbolOffset: [0, -12],
              itemStyle: {
                color: cssColor("--market-event", 0.16),
                borderColor: cssColor("--market-event", 0.65),
                borderWidth: 1,
              },
              emphasis: { disabled: true },
              cursor: "pointer",
              label: {
                show: true,
                position: "inside",
                fontSize: 9,
                fontWeight: "bold",
                color: cssColor("--market-event"),
              },
            },
          ];
    option.series = props.compact
      ? [priceSeries, ...markSeries]
      : volumeAsPane()
        ? [
            priceSeries,
            ...overlaySeries,
            ...comparisonSeries(null),
            ...markSeries,
            ...paneSeries,
            ...macdCrossSeries,
          ]
        : [
            priceSeries,
            ...overlaySeries,
            ...comparisonSeries(null),
            ...markSeries,
            volumeSeries,
            ...volumeOverlaySeries,
            ...paneSeries,
            ...macdCrossSeries,
          ];
    return option;
  }

  /** 横轴上第 index 个点的时间：分时点时间、可见 K 线收盘时间。区间统计按时间记选区，补页插入数据后仍对得上。 */
  const rangeTimes = memo(() =>
    props.series.kind === "intraday"
      ? sortedIntradayPoints().map((point) => point.timeMillis)
      : visibleCandles().map((candle) => candle.closeTimeMillis),
  );
  // 多日分时的横轴是槽位：点下标 → 槽位，与 multiDayPointIndexBySlot 相反。
  const multiDaySlotByPointIndex = memo(() => {
    const result = new Map<number, number>();
    multiDayPointIndexBySlot().forEach((index, slot) => result.set(index, slot));
    return result;
  });
  /** 第 index 个点在横轴上的值，给 convertToPixel 用；多日分时里不在展示日的点没有位置。 */
  function rangeAxisValue(index: number): number | null {
    if (props.series.kind === "candlesticks") return index;
    if (multiDayIntraday()) return multiDaySlotByPointIndex().get(index) ?? null;
    const point = sortedIntradayPoints()[index];
    return point ? buildIntradayChartData([point], true)[0]![0] : null;
  }
  function rangeIndexAt(axisValue: unknown): number | null {
    if (props.series.kind === "intraday") return nearestIntradayIndex(axisValue);
    const length = visibleCandles().length;
    const value = Number(axisValue);
    if (!Number.isFinite(value) || length === 0) return null;
    return Math.min(Math.max(Math.round(value), 0), length - 1);
  }
  /** 统计框标题的时间格式，按界面语言出（取 locale 的日期语序与分隔符）；只在要年份或要日期时多带这几段。 */
  const rangeFormatters = memo(() => {
    const make = (options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(locale, { timeZone: "Asia/Shanghai", hourCycle: "h23", ...options });
    const day = { month: "2-digit", day: "2-digit" } as const,
      time = { hour: "2-digit", minute: "2-digit" } as const;
    return {
      day: make(day),
      dayWithYear: make({ year: "numeric", ...day }),
      time: make(time),
      dayTime: make({ ...day, ...time }),
      dayTimeWithYear: make({ year: "numeric", ...day, ...time }),
      // 只用来判断是否同年、同日，不展示。
      key: make({ year: "numeric", ...day }),
    };
  });
  /** 统计框标题的时间：日及以上周期写月日（跨年带年），分钟级与分时写时分（跨天前面带月日，跨年再带年）。 */
  function rangeTimeLabels(start: number, end: number): [string, string] {
    const formatters = rangeFormatters();
    const year = (time: number) =>
      formatters.key.formatToParts(time).find((part) => part.type === "year")?.value;
    const sameYear = year(start) === year(end);
    const sameDay = formatters.key.format(start) === formatters.key.format(end);
    const minutes =
      props.series.kind === "intraday" ||
      (!!props.candleInterval && isMinuteInterval(props.candleInterval));
    const formatter = !minutes
      ? sameYear ? formatters.day : formatters.dayWithYear
      : sameDay ? formatters.time : sameYear ? formatters.dayTime : formatters.dayTimeWithYear;
    return [formatter.format(start), formatter.format(end)];
  }
  /**
   * 选区 [startTime, endTime] 的统计框内容。起始价取选区前一个周期的收盘：分时第一分钟之前取昨收（多日取第一日昨收）；
   * K 线前一根还没加载时先用首根开盘价，并标 needsEarlier，由控制器往前翻一页，数据到了重算（翻到上市首日就一直是首根开盘）。
   */
  function rangeStatsCard(startTime: number, endTime: number) {
    const times = rangeTimes();
    const start = times.indexOf(startTime),
      end = times.indexOf(endTime);
    if (start < 0 || end < start) return null;
    let bars: StockRangeBar[];
    let startPrice: Decimal | null | undefined;
    let needsEarlier = false;
    if (props.series.kind === "intraday") {
      const points = sortedIntradayPoints().slice(start, end + 1);
      bars = points.map((point) => ({
        high: point.price,
        low: point.price,
        close: point.price,
        volume: point.volume,
        turnover: point.turnover,
      }));
      startPrice =
        start > 0 ? sortedIntradayPoints()[start - 1]!.price : intradayReferenceClose();
    } else {
      const candles = visibleCandles().slice(start, end + 1);
      bars = candles;
      // 预热段的 K 线不在横轴上，但也是「前一根」，所以在完整序列里找。
      const all = sortedCandles();
      const previous = all[all.indexOf(candles[0]!) - 1];
      if (previous) startPrice = previous.close;
      else {
        startPrice = candles[0]!.open;
        needsEarlier = true;
      }
    }
    if (!startPrice) return null;
    const stats = calculateRangeStats(bars, startPrice, props.floatShares);
    if (!stats) return null;
    const vs = (value: Decimal) => movementClass(value.cmp(stats.startPrice));
    const price = (value: Decimal | null) => formatHeaderDecimal(value);
    const item = (key: string, value: string, className = "text-foreground") => ({
      label: t(`stockChart.rangeStats.labels.${key}`),
      value,
      className,
    });
    const [from, to] = rangeTimeLabels(startTime, endTime);
    const candles = props.series.kind === "candlesticks";
    // 均价由调用方说有没有意义（指数没有，ETF、基金与个股都有）；换手率要流通股本，拿不到（如指数）就不显示。
    const average = props.averagePrice,
      shares = !!props.floatShares;
    const items = [
      item("start", price(stats.startPrice)),
      item("end", price(stats.endPrice), vs(stats.endPrice)),
      item("change", formatHeaderDecimal(stats.change), movementClass(stats.change.toNumber())),
      item("changePercent", formatHeaderPercent(stats.changePercent), movementClass(stats.changePercent)),
      item("high", price(stats.high), vs(stats.high)),
      item("low", price(stats.low), vs(stats.low)),
      item("amplitude", formatHeaderPercent(stats.amplitudePercent)),
      ...(average ? [item("average", price(stats.averagePrice), stats.averagePrice ? vs(stats.averagePrice) : undefined)] : []),
      item("volume", formatHeaderDecimal(stats.volume, true)),
      item("turnover", formatHeaderDecimal(stats.turnover, true)),
      ...(shares
        ? [item("turnoverRate", stats.turnoverRate ? percentFormatter().format(stats.turnoverRate.toNumber()) : t("stockChart.header.placeholder"))]
        : []),
    ];
    return {
      title: t("stockChart.rangeStats.title"),
      span: t("stockChart.rangeStats.span", {
        start: from,
        end: to,
        count: t(candles ? "stockChart.rangeStats.bars" : "stockChart.rangeStats.minutes", { count: stats.count }, stats.count),
      }),
      items,
      candleCounts: candles ? { up: stats.up, down: stats.down, flat: stats.flat } : null,
      needsEarlier,
    };
  }

  function nearestIntradayIndex(axisValue: unknown): number | null {
    const target =
      typeof axisValue === "number" ? axisValue : Number(axisValue);
    if (!Number.isFinite(target) || sortedIntradayPoints().length === 0)
      return null;
    if (multiDayIntraday())
      return multiDayPointIndexBySlot().get(target) ?? null;
    const timestamps = buildIntradayChartData(sortedIntradayPoints(), true).map(
      ([timestamp]) => timestamp,
    );
    return timestamps.reduce(
      (nearest, timestamp, index) =>
        Math.abs(timestamp - target) < Math.abs(timestamps[nearest] - target)
          ? index
          : nearest,
      0,
    );
  }

  function nearestCandlestickIndex(axisValue: unknown): number | null {
    const target =
      typeof axisValue === "number" ? axisValue : Number(axisValue);
    const candles = visibleCandles();
    if (!Number.isFinite(target) || candles.length === 0) return null;
    // category 轴通常直接返回下标；若版本返回时间值，则按可见 K 线时间找最近项。
    if (Number.isInteger(target) && target >= 0 && target < candles.length)
      return target;
    return candles.reduce(
      (nearest, candle, index) =>
        Math.abs(candle.closeTimeMillis - target) <
        Math.abs(candles[nearest].closeTimeMillis - target)
          ? index
          : nearest,
      0,
    );
  }

  function axisPointerDataIndex(event: unknown): number | null {
    if (props.twoDay) return null;
    if (!event || typeof event !== "object") return null;
    const axesInfo = (
      event as {
        axesInfo?: Array<{ axisDim?: string; value?: unknown }>;
      }
    ).axesInfo;
    // updateAxisPointer 会同时返回多个轴值，只读取 X 轴才能与数据索引对齐。
    const value = axesInfo?.find((axis) => axis.axisDim === "x")?.value;
    if (value === undefined) return null;
    return props.series.kind === "intraday"
      ? nearestIntradayIndex(value)
      : nearestCandlestickIndex(value);
  }

  return {
    option: () =>
      snapCategoryCrosshair(
        props.twoDay && props.compact
          ? twoDayOption()
          : props.series.kind === "intraday"
            ? intradayOption()
            : candlestickOption(),
      ),
    axisPointerDataIndex,
    candleZoomEnabled,
    rangeStatsEnabled,
    rangeTimes,
    rangeAxisValue,
    rangeIndexAt,
    rangeStatsCard,
    keyboardEnabled,
    visibleCandles,
    currentCandleWindow,
    minZoomCandles,
    candleWindowOf(range: StockCandleZoomRange) {
      return candleZoomPercentToIndices(range, visibleCandles().length);
    },
    /** 当前画出的标记（按可见 K 线落根、分钟周期为空），下标与 markAt 一致。 */
    renderedMarks,
    markAt(dataIndex: number) {
      const item = renderedMarks()[dataIndex];
      return item
        ? {
            title: candleTooltipFormatter().format(item.candle.closeTimeMillis),
            marks: item.marks,
          }
        : null;
    },
    zoomAxisPatch(range: StockCandleZoomRange) {
      const interval = candleAxisInterval(
        candleZoomPercentToIndices(range, visibleCandles().length),
      );
      const patch = { axisLabel: { interval }, splitLine: { interval } };
      // 叠加对比以可视区首根开盘价为 0，平移、缩放后基准变了：按 id 合并叠加线的新数据，价格轴格式化换成新基准。
      const comparison =
        overlayReference() === null
          ? {}
          : {
              series: comparisonSeries(null),
              yAxis: [
                {
                  axisLabel: { formatter: overlayPercentLabel },
                  axisPointer: overlayAxisPointer,
                },
              ],
            };
      return {
        xAxis: Array.from(
          { length: (volumeAsPane() ? 1 : 2) + indicatorData().panes.length },
          () => patch,
        ),
        ...comparison,
      };
    },
    view(index: number | null) {
      activeDataIndex = index;
      return {
        chartHeightClass: chartHeightClass(),
        showCandleRange: showCandleRange(),
        candleZoomEnabled: candleZoomEnabled(),
        keyboardEnabled: keyboardEnabled(),
        showDetailEmpty: showDetailEmpty(),
        plotLeft: plotLeft(),
        plotRight: FULL_CHART_GRID_RIGHT,
        detailHeader: detailHeader(),
        detailPaneHeaders: detailPaneHeaders(),
        detailVolumeHeader: detailVolumeHeader(),
      };
    },
  };
}
export type StockChartView = ReturnType<
  ReturnType<typeof createStockChartModel>["view"]
>;
