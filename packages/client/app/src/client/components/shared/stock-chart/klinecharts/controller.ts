import type {
  Chart,
  OverlayCreate,
  OverlayEvent,
  DeepPartial,
  IndicatorCreate,
  IndicatorFigure,
  KLineData,
  Period,
  Styles,
} from "klinecharts";
import { isMinuteInterval, type StockCandlestick, type StockInterval } from "@ftai/market-data";
import {
  candleRangeIndices,
  calculateMacdCrosses,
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
import {
  CROSSHAIR_DASH,
  MARKET_BAR_OPACITY,
  MACD_CROSS_OFFSET,
  MACD_CROSS_SIZE,
  cssColor,
  lineColorVariable,
} from "../colors";
import { createMarkPopover } from "../mark-popover";
import {
  MAX_BAR_SPACE_PX,
  PRICE_AXIS_RANGE_PAD,
  resolveStockChartInput,
  stockChartInputKeys,
  type ResolvedStockChartInput,
  type StockChartGeometry,
  type StockChartInput,
  type StockChartText,
} from "../types";

import { createDrawingLayer, registerDrawingOverlays } from "./drawings";

type KLineChartsModule = typeof import("klinecharts");

/**
 * KLineChart 基座：只画详情 K 线（分时与其他图仍走 ECharts 控制器），对外接口与 ECharts 控制器相同。
 *
 * 两种模式，与 ECharts 基座的 `isCandleZoomEnabled` 同一判断：
 * - 可缩放（详情页、分栏、底部面板）：整条轴装进图表，时间范围只决定初始窗口，可拖动、缩放、翻页；
 * - 只读（六宫格，滚轮留给外层翻页）：只装所选时间范围内的 K 线并铺满宽度，关掉拖动、缩放与坐标轴缩放，
 *   不往前翻页；十字线、顶部数据行与双击照常。
 *
 * 数据流：行情、翻页、推送与轮询都由调用方的数据层负责，图表只是 `series` 的投影，不自己请求行情。
 * KLineChart 10 的 DataLoader 是「图表向外拉数据」的模型，这里把它反过来用：
 * - init：直接把当前 `series` 交给它；
 * - 往前翻（它叫 forward）：转成 `onReachStart` 交给调用方的分页器，并立即回空数组，不挂起回调。
 *   挂起会让它在调用方退避、翻到头时一直处于「加载中」，再也不发下一次请求；
 * - 只有末尾一根被改写或末尾追加时走 `subscribeBar` 的增量推送（它只认不早于最后一根的时间戳，
 *   更早的会被静默丢掉）；其余变化（往前补页、轮询修正已收盘的 K 线）一律 `resetData()` 整体重载，
 *   重载后按重载前屏上最右一根仍在的 K 线的像素位置恢复视角，用户看不到跳动（见 resetKeepingView）。
 */

const MAIN_PANE_ID = "candle_pane";
const PANE_ID_PREFIX = "ftai_pane_";
/** 自定义指标的模板名；每个实例在创建时覆盖 figures 与 calc。 */
const INDICATOR_TEMPLATE = "ftai_indicator";
/** 外部事件标记（如除权除息）的覆盖物模板名与分组；画线（第二期）用别的分组，清除、保存画线时按分组排除它们。 */
const MARK_OVERLAY = "ftai_candle_mark";
const MARK_GROUP = "ftai_candle_marks";
/** 标记方块的边长与离最高价的上移距离，与 ECharts 基座的散点一致。 */
const MARK_SIZE_PX = 14;
const MARK_OFFSET_PX = 12;
/** 视窗变化回报给调用方的去抖时长：拖动、缩放连续触发时只在停下后存一次。 */
const ZOOM_REPORT_DELAY_MS = 150;
// 按下到松开移动超过这么多像素算拖动；拖动后这么久内的双击不算数（与 ECharts 控制器一致）。
const DRAG_THRESHOLD_PX = 4;
const DRAG_DBLCLICK_GUARD_MS = 500;
const KEYBOARD_ZOOM_STEP = 1.25;
const RIGHT_OFFSET_PX = 8;
const MIN_BAR_SPACE_PX = 0.1;

let modulePromise: Promise<KLineChartsModule> | undefined;
/** 按需加载：只有用户切到 KLineChart 时才下载这份代码；注册全局模板只做一次。 */
function loadKLineCharts(): Promise<KLineChartsModule> {
  modulePromise ??= import("klinecharts").then((lib) => {
    registerDrawingOverlays(lib);
    lib.registerIndicator({
      name: INDICATOR_TEMPLATE,
      // 真正的 figures 与 calc 在 createIndicator 时按实例覆盖。
      calc: () => [],
    });
    // 锚在那根 K 线最高价上方的事件色圆角方块，字写在方块里；颜色与文字随每个实例的 extendData 给。
    lib.registerOverlay<MarkOverlayData>({
      name: MARK_OVERLAY,
      totalStep: 2,
      needDefaultPointFigure: false,
      needDefaultXAxisFigure: false,
      needDefaultYAxisFigure: false,
      createPointFigures: ({ coordinates, overlay }) => {
        const point = coordinates[0];
        const data = overlay.extendData;
        if (!point || !data) return [];
        const centerY = point.y - MARK_OFFSET_PX;
        return [
          {
            type: "rect",
            attrs: {
              x: point.x - MARK_SIZE_PX / 2,
              y: centerY - MARK_SIZE_PX / 2,
              width: MARK_SIZE_PX,
              height: MARK_SIZE_PX,
            },
            styles: { style: "fill", color: data.color, borderRadius: 2 },
          },
          {
            type: "text",
            // 文字不能 ignoreEvent：它照样参与命中、占住悬停，只是不派发回调，指针直接落在字上时浮层打不开。
            // 方块与文字同属一个覆盖物，进出按覆盖物算，各只触发一次。
            attrs: {
              x: point.x,
              y: centerY,
              text: data.label,
              align: "center",
              baseline: "middle",
            },
            styles: {
              color: data.textColor,
              size: 10,
              weight: "bold",
              family: data.fontFamily,
              backgroundColor: "transparent",
              borderSize: 0,
              paddingLeft: 0,
              paddingRight: 0,
              paddingTop: 0,
              paddingBottom: 0,
            },
          },
        ];
      },
    });
    return lib;
  });
  return modulePromise;
}

const PERIODS: Record<StockInterval, Period> = {
  intraday: { type: "minute", span: 1 },
  "1m": { type: "minute", span: 1 },
  "5m": { type: "minute", span: 5 },
  "15m": { type: "minute", span: 15 },
  "30m": { type: "minute", span: 30 },
  "60m": { type: "minute", span: 60 },
  "90m": { type: "minute", span: 90 },
  "2h": { type: "hour", span: 2 },
  "1d": { type: "day", span: 1 },
  "1w": { type: "week", span: 1 },
  "1mo": { type: "month", span: 1 },
};

interface MarkOverlayData {
  /** 在 model.renderedMarks() 里的下标，悬停时按它取浮层内容。 */
  index: number;
  label: string;
  color: string;
  textColor: string;
  fontFamily: string;
}

function sortedCandles(input: ResolvedStockChartInput): StockCandlestick[] {
  return input.series.kind === "candlesticks"
    ? [...input.series.candles].sort(
        (left, right) => left.closeTimeMillis - right.closeTimeMillis,
      )
    : [];
}

/** 时间戳取收盘时刻，与 ECharts 基座、键盘光标及后续画图锚点的口径一致。 */
function toKLineData(candle: StockCandlestick): KLineData {
  return {
    timestamp: candle.closeTimeMillis,
    open: candle.open.toNumber(),
    high: candle.high.toNumber(),
    low: candle.low.toNumber(),
    close: candle.close.toNumber(),
    volume: candle.volume.toNumber(),
    turnover: candle.turnover.toNumber(),
  };
}

function sameBar(left: KLineData | undefined, right: KLineData | undefined) {
  return (
    !!left &&
    !!right &&
    left.timestamp === right.timestamp &&
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close &&
    left.volume === right.volume &&
    left.turnover === right.turnover
  );
}

/**
 * 副图图例（指标名与各条线的数值）的几何，与 styles() 里 indicator.tooltip 的字号及 KLineChart 的默认边距一致：
 * 左右各 8px、上下各 4px，字号 10px，整体距窗格左上角 4px、6px。
 */
const LEGEND_FONT_PX = 10;
const LEGEND_ITEM_MARGIN_X = 16;
const LEGEND_ROW_HEIGHT = LEGEND_FONT_PX + 8;
const LEGEND_OFFSET_LEFT = 4;
const LEGEND_OFFSET_TOP = 6;
/** 估宽用的样例数值：比常见的「3.26万」「-12.34」都宽，图例换行估得偏多不偏少。 */
const LEGEND_SAMPLE_VALUE = "-9999.99万";

/**
 * 副图图例占的高度（像素）：KLineChart 把图例画在窗格里、逐项排布放不下就换行。
 * itemWidths 为各项文字宽度；窗格宽度未知（≤ 0）时按一行算。
 */
export function legendHeight(itemWidths: readonly number[], paneWidth: number): number {
  let rows = 1,
    x = LEGEND_OFFSET_LEFT;
  for (const width of itemWidths) {
    const item = width + LEGEND_ITEM_MARGIN_X;
    if (paneWidth > 0 && x > LEGEND_OFFSET_LEFT && x + item > paneWidth) {
      rows += 1;
      x = LEGEND_OFFSET_LEFT;
    }
    x += item;
  }
  return LEGEND_OFFSET_TOP + rows * LEGEND_ROW_HEIGHT;
}

/** KLineChart y 轴缺省的底部留白比例。 */
const AXIS_GAP_BOTTOM = 0.1;
/** 窗格太矮时图例最多占去的高度比例，给柱线留出至少这么多。 */
const MAX_LEGEND_SHARE = 0.6;

/**
 * 要让窗格顶部空出 reserve 像素时传给 y 轴的 gap.top（像素，≥ 1）。
 * KLineChart 把 gap.top 换成比例 t 后加在数据跨度上（realTo += 跨度 × t），顶部空白只占高度的 t / (1 + t + bottom)，
 * 所以要反解 t = r(1 + bottom) / (1 − r)，r 为 reserve 占窗格高度的比例。高度未知时按 reserve 原样给。
 */
export function axisTopGap(reserve: number, paneHeight: number): number {
  if (paneHeight <= 0) return Math.max(1, reserve);
  const share = Math.min(reserve / paneHeight, MAX_LEGEND_SHARE);
  return Math.max(1, ((share * (1 + AXIS_GAP_BOTTOM)) / (1 - share)) * paneHeight);
}

/**
 * 新旧两份 K 线之间能否只靠末尾增量推送：旧序列除最后一根外都原样保留在原位，
 * 新序列只是改写了旧的最后一根、或在后面追加。返回需要推送的起始下标，不能增量时返回 null。
 */
export function tailUpdateStart(
  previous: readonly KLineData[],
  next: readonly KLineData[],
): number | null {
  if (previous.length === 0 || next.length < previous.length) return null;
  const last = previous.length - 1;
  for (let index = 0; index < last; index += 1)
    if (!sameBar(previous[index], next[index])) return null;
  if (next[last]?.timestamp !== previous[last]!.timestamp) return null;
  return sameBar(previous[last], next[last]) ? previous.length : last;
}

type IndicatorRow = Record<string, number | null>;

export function createKLineChartController(
  input: StockChartInput,
  text: StockChartText,
  ports: StockChartPorts,
) {
  let raw = input;
  let props = resolveStockChartInput(input);
  // allCandles 是完整序列（指标在它上面算，保证窗口前的预热）；candles 是交给图表的那段，
  // 从 offset 开始到末尾：可缩放时只跳过预热段，只读时再截到所选时间范围。
  let allCandles = sortedCandles(props);
  let offset = visibleStart(allCandles);
  let candles = allCandles.slice(offset);
  let bars = candles.map(toKLineData);
  let lib: KLineChartsModule | undefined;
  let chart: Chart | null = null;
  let drawings: ReturnType<typeof createDrawingLayer> | undefined;
  const drawOverlays = () =>
    drawings?.sync(
      props,
      allCandles,
      isMinuteInterval(props.candleInterval ?? "1d"),
      offset,
      `${props.description}\0${props.detailName}\0${props.candleInterval ?? ""}\0${props.detailAdjust ?? ""}`,
    );
  let container: HTMLElement | undefined;
  let disposed = false;
  let activeIndex: number | null = null;
  let pushBar: ((bar: KLineData) => void) | undefined;
  // 程序化改视窗（初始窗口、恢复视角、选范围）期间不回报缩放，免得把调用方的「未缩放」覆盖掉。
  let silent = 0;
  let zoomTimer: ReturnType<typeof setTimeout> | undefined;
  let lastReportedZoom: StockCandleZoomRange | null = null;
  let resizeObserver: ResizeObserver | undefined;
  let themeObserver: MutationObserver | undefined;
  let pointerDownAt: { x: number; y: number } | undefined;
  let lastDragAt = -Infinity;
  // 指标按数据版本缓存：同一批改动里各副图的 calc 共用一次计算。
  let dataVersion = 0;
  let indicatorCache: { version: number; result: StockIndicatorResult } | null =
    null;
  // 绘制回调逐根柱子取色，换算一次要读 computed style 与像素，按主题缓存；主题切换时清空。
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
  function compactNumber() {
    compactFormat ??= new Intl.NumberFormat(text.locale, {
      notation: "compact",
      maximumFractionDigits: 2,
    });
    return compactFormat;
  }
  const markPopover = createMarkPopover(ports);
  // 已画出的标记落点，见 drawMarks。
  let drawnMarksKey = "";
  // 浮层正显示的是第几个标记，见 markMove。
  let shownMark: number | null = null;
  const geometry: StockChartGeometry = {
    headerHeight: 0,
    paneHeaderHeights: new Map(),
  };
  let model = createStockChartModel(props, text, geometry);

  function zoomable() {
    return isCandleZoomEnabled(props);
  }
  /** 交给图表的第一根在完整序列里的下标；与 ECharts 基座模型的可见 K 线同一口径，十字线下标才对得上它的头部。 */
  function visibleStart(sorted: readonly StockCandlestick[]) {
    const indices = candleRangeIndices(
      sorted,
      Math.max(0, Math.floor(props.candleWarmup)),
      isCandleZoomEnabled(props) ? "all" : props.candleRange,
    );
    return indices[0] ?? 0;
  }

  function publish() {
    if (disposed) return;
    const view = model.view(activeIndex);
    // 副图头部按 ECharts 的网格位置排版，这里由 KLineChart 自己的图例显示，DOM 只保留主图头部。
    ports.onView({ ...view, detailPaneHeaders: [], detailVolumeHeader: null });
  }

  function indicators(): StockIndicatorResult {
    if (indicatorCache?.version !== dataVersion)
      indicatorCache = {
        version: dataVersion,
        result: calculateStockIndicators(allCandles, props.indicators),
      };
    return indicatorCache.result;
  }

  function lineKey(line: StockIndicatorLine, index: number) {
    return `l${index}_${line.indicator}_${line.line}`;
  }

  /** 指标结果逐根转成 KLineChart 的行；calc 拿到的列表与 candles 一一对应，指标值按完整序列的下标取（加 offset）。 */
  function rowsOf(lines: () => readonly StockIndicatorLine[]) {
    return (dataList: KLineData[]): IndicatorRow[] => {
      const current = lines();
      return dataList.map((_bar, index) => {
        const row: IndicatorRow = {};
        current.forEach((line, lineIndex) => {
          row[lineKey(line, lineIndex)] = line.values[index + offset] ?? null;
        });
        return row;
      });
    };
  }

  function lineFigure(
    line: StockIndicatorLine,
    index: number,
  ): IndicatorFigure<IndicatorRow> {
    const key = lineKey(line, index);
    const title = `${stockIndicatorLineLabel(text.t, line)}: `;
    // MACD 的 histogram 是柱：按正负着色，与 ECharts 基座同色同不透明度（量柱见 volumeFigure）。
    if (line.line === "histogram")
      return {
        key,
        title,
        type: "bar",
        baseValue: 0,
        styles: ({ data }) => {
          const value = data.current?.[key] ?? 0;
          const color = themeColor(
            value >= 0 ? "--market-up" : "--market-down",
            MARKET_BAR_OPACITY,
          );
          return { color, borderColor: color };
        },
      };
    return {
      key,
      title,
      type: "line",
      styles: () => ({
        color: themeColor(lineColorVariable(line.indicator, line.line)),
      }),
    };
  }

  /** 量柱按那根 K 线收盘对开盘的涨跌着色（收盘 ≥ 开盘为涨），与 ECharts 基座一致。 */
  function volumeFigure(
    line: StockIndicatorLine,
  ): IndicatorFigure<IndicatorRow> {
    const key = lineKey(line, 0);
    return {
      key,
      title: `${stockIndicatorLineLabel(text.t, line)}: `,
      type: "bar",
      baseValue: 0,
      styles: ({ data }) => {
        const bar = data.current ? barByRow.get(data.current) : undefined;
        // 不透明，与 K 线同色。
        const color = themeColor(
          bar && bar.close < bar.open ? "--market-down" : "--market-up",
        );
        return { color, borderColor: color };
      },
    };
  }
  // 量柱的 styles 回调只拿到指标行，按行找回对应的 K 线；每次计算重建。
  const barByRow = new WeakMap<IndicatorRow, KLineData>();

  /**
   * MACD 金叉、死叉的三角标注，与 ECharts 基座同形同色：金叉在 DIF 下方画涨色上三角，死叉在上方画跌色下三角。
   * 只画可见范围内的；返回 false 让 KLineChart 照常画柱和线。
   */
  function drawMacdCrosses(
    lines: () => readonly StockIndicatorLine[],
  ): NonNullable<IndicatorCreate<IndicatorRow>["draw"]> {
    return ({ ctx, chart: instance, xAxis, yAxis }) => {
      const current = lines();
      const dif = current.find((line) => line.line === "dif")?.values;
      const dea = current.find((line) => line.line === "dea")?.values;
      if (!dif || !dea) return false;
      const { from, to } = instance.getVisibleRange();
      const half = MACD_CROSS_SIZE / 2;
      calculateMacdCrosses(dif, dea).forEach(({ index, kind }) => {
        const dataIndex = index - offset;
        if (dataIndex < from || dataIndex >= to) return;
        const x = xAxis.convertToPixel(dataIndex);
        const golden = kind === "golden";
        // 三角的中心离线 MACD_CROSS_OFFSET，尖朝线：金叉朝上、死叉朝下。
        const center = yAxis.convertToPixel(dif[index]!) + (golden ? MACD_CROSS_OFFSET : -MACD_CROSS_OFFSET);
        const tip = golden ? center - half : center + half;
        const base = golden ? center + half : center - half;
        ctx.fillStyle = themeColor(golden ? "--market-up" : "--market-down");
        ctx.beginPath();
        ctx.moveTo(x, tip);
        ctx.lineTo(x - half, base);
        ctx.lineTo(x + half, base);
        ctx.closePath();
        ctx.fill();
      });
      return false;
    };
  }

  // createIndicator 的类型不带泛型，指标行的类型在这里收窄后交出去。
  function addIndicator(value: IndicatorCreate<IndicatorRow>, isStack = false) {
    chart?.createIndicator(value as unknown as IndicatorCreate, isStack);
  }

  function removeIndicators() {
    chart?.removeIndicator({ name: INDICATOR_TEMPLATE });
  }

  /** 按当前选择重建全部指标：主图一组叠加线，每个副图一个窗格。选择或文案变化时整体重建，开销只是几次计算。 */
  function createIndicators() {
    if (!chart) return;
    removeIndicators();
    const result = indicators();
    if (result.overlays.length > 0) {
      const overlayLines = () => indicators().overlays;
      addIndicator(
        {
          name: INDICATOR_TEMPLATE,
          id: "ftai_main",
          paneId: MAIN_PANE_ID,
          shortName: "",
          series: "price",
          precision: props.pricePrecision,
          figures: result.overlays.map(lineFigure),
          calc: rowsOf(overlayLines),
          // 主图叠加线的数值已在 DOM 头部显示，不再画图例。
          styles: { tooltip: { showRule: "none" } },
        },
        true,
      );
    }
    result.panes.forEach((pane, paneIndex) => {
      const paneLines = () =>
        indicators().panes.find((item) => item.indicator === pane.indicator)
          ?.lines ?? [];
      const volumeStyle =
        pane.indicator === "VOL" || pane.indicator === "AMOUNT";
      const calc = rowsOf(paneLines);
      addIndicator({
        name: INDICATOR_TEMPLATE,
        id: `ftai_${pane.indicator}`,
        paneId: `${PANE_ID_PREFIX}${pane.indicator}`,
        shortName: text.t(`stockChart.indicatorInfo.items.${pane.indicator}.name`),
        precision: volumeStyle ? 0 : 2,
        shouldFormatBigNumber: volumeStyle,
        figures: pane.lines.map((line, index) =>
          volumeStyle && index === 0
            ? volumeFigure(line)
            : lineFigure(line, index),
        ),
        calc: volumeStyle
          ? (dataList: KLineData[]) => {
              const rows = calc(dataList);
              rows.forEach((row, index) => barByRow.set(row, dataList[index]!));
              return rows;
            }
          : calc,
        zLevel: paneIndex,
        ...(pane.indicator === "MACD" ? { draw: drawMacdCrosses(paneLines) } : {}),
      });
    });
    // 只读时坐标轴上的滚轮、拖动也不许缩放；窗格随指标重建，每次重建后重设。
    if (!zoomable()) {
      chart.overrideXAxis({ scrollZoomEnabled: false });
      chart.overrideYAxis({ scrollZoomEnabled: false });
    }
    reserveLegendSpace();
  }

  let legendCanvas: CanvasRenderingContext2D | null = null;
  /**
   * 按副图当前宽度给图例留顶部空白（y 轴 gap.top，≥ 1 时 KLineChart 按像素算）。
   * 指标重建与图表尺寸变化时重算；数值按样例宽度估，十字线移动时不必重算。
   */
  function reserveLegendSpace() {
    if (!chart) return;
    legendCanvas ??= document.createElement("canvas").getContext("2d");
    if (!legendCanvas) return;
    legendCanvas.font = `${LEGEND_FONT_PX}px ${getComputedStyle(document.documentElement).fontFamily}`;
    const measure = (value: string) => legendCanvas!.measureText(value).width;
    for (const pane of indicators().panes) {
      const paneId = `${PANE_ID_PREFIX}${pane.indicator}`;
      const widths = [
        measure(text.t(`stockChart.indicatorInfo.items.${pane.indicator}.name`)),
        ...pane.lines.map((line) =>
          measure(`${stockIndicatorLineLabel(text.t, line)}: ${LEGEND_SAMPLE_VALUE}`),
        ),
      ];
      const size = chart.getSize(paneId, "main");
      chart.overrideYAxis({
        paneId,
        gap: { top: axisTopGap(legendHeight(widths, size?.width ?? 0), size?.height ?? 0) },
      });
    }
  }

  /**
   * 按当前模型重画全部标记：先删整组再逐根创建。标记、K 线（翻页、轮询）、周期或主题变化后调用；
   * 落根规则与 ECharts 基座共用 model.renderedMarks（周 K 当周、月 K 当月，分钟周期不画）。
   * 覆盖物锁定：不能拖动，按下时照常拖动图表；悬停事件不受锁定影响。
   * 盘中每个推送都会换一份 series，落点（时间、最高价、字、颜色）没变时不重画：删掉正悬停的覆盖物
   * 会让它发出离开、关掉浮层，鼠标停在标记上也会一闪一闪。
   */
  function drawMarks() {
    if (!chart) return;
    const items = model.renderedMarks();
    const color = themeColor("--market-event");
    const textColor = themeColor("--market-event-foreground");
    const key = [
      color,
      textColor,
      ...items.map(
        ({ candle, marks }) =>
          `${candle.closeTimeMillis}:${candle.high.toString()}:${marks.map((mark) => mark.label).join("")}`,
      ),
    ].join("|");
    if (key === drawnMarksKey) return;
    drawnMarksKey = key;
    // 下标随重画换了主人：收起旧浮层，免得指针停着时还显示旧标记，或同下标的新标记不再打开。
    shownMark = null;
    markPopover.close();
    chart.removeOverlay({ groupId: MARK_GROUP });
    if (items.length === 0) return;
    const fontFamily = getComputedStyle(document.documentElement).fontFamily;
    const overlays = items.map(
      ({ candle, marks }, index): OverlayCreate<MarkOverlayData> => ({
        name: MARK_OVERLAY,
        groupId: MARK_GROUP,
        paneId: MAIN_PANE_ID,
        lock: true,
        points: [
          { timestamp: candle.closeTimeMillis, value: candle.high.toNumber() },
        ],
        extendData: {
          index,
          label: [...new Set(marks.map((mark) => mark.label))].join(""),
          color,
          textColor,
          fontFamily,
        } satisfies MarkOverlayData,
        onMouseMove: markMove,
        onMouseLeave: () => markPopover.scheduleHide(),
      }),
    );
    // createOverlay 的类型不带泛型，extendData 的类型在上面收窄后交出去。
    chart.createOverlay(overlays as unknown as OverlayCreate[]);
  }

  /**
   * 指针在标记上移动时打开浮层；同一个标记已开着就不重开，免得浮层跟着指针抖。
   * 不用 onMouseEnter：指针从标记直接移出图表时它不清悬停状态，再回到同一个标记就不再触发进入。
   * 事件坐标相对主图窗格，主图排在图表容器最上方、从左缘起，即相对容器。
   */
  function markMove(event: OverlayEvent<MarkOverlayData>) {
    const data = event.overlay.extendData;
    const item = data ? model.markAt(data.index) : null;
    if (
      disposed ||
      !container ||
      !data ||
      !item ||
      event.x === undefined ||
      event.y === undefined
    )
      return;
    if (markPopover.isOpen() && shownMark === data.index) {
      markPopover.stay();
      return;
    }
    shownMark = data.index;
    markPopover.show(container, event.x, event.y, item);
  }

  /** 行情配色全部取 `--market-*` token（见 colors.ts），深浅模式切换时整套重设。 */
  function styles(): DeepPartial<Styles> {
    const up = themeColor("--market-up");
    const down = themeColor("--market-down");
    const grid = themeColor("--market-grid");
    const axis = themeColor("--market-axis");
    const axisText = themeColor("--market-axis-text");
    const crosshair = themeColor("--market-crosshair");
    const crosshairLabel = themeColor("--market-crosshair-label");
    const fontFamily = getComputedStyle(document.documentElement).fontFamily;
    const crosshairLine = {
      color: crosshair,
      style: "dashed" as const,
      dashedValue: CROSSHAIR_DASH,
      size: 1,
    };
    const crosshairText = {
      backgroundColor: crosshairLabel,
      borderColor: crosshairLabel,
      color: themeColor("--market-crosshair-label-foreground"),
      family: fontFamily,
    };
    const axisStyle = {
      axisLine: { color: axis },
      tickLine: { color: axis },
      tickText: { color: axisText, family: fontFamily, size: 10 },
    };
    return {
      grid: {
        horizontal: { color: grid },
        vertical: { color: grid },
      },
      candle: {
        type: "candle_solid",
        bar: {
          compareRule: "current_open",
          upColor: up,
          downColor: down,
          noChangeColor: up,
          upBorderColor: up,
          downBorderColor: down,
          noChangeBorderColor: up,
          upWickColor: up,
          downWickColor: down,
          noChangeWickColor: up,
        },
        priceMark: {
          high: { color: axisText, textFamily: fontFamily },
          low: { color: axisText, textFamily: fontFamily },
          last: {
            compareRule: "current_open",
            upColor: up,
            downColor: down,
            noChangeColor: up,
            text: { family: fontFamily },
          },
        },
        // 当前 K 线的数值由 DOM 头部显示，与 ECharts 基座同一处。
        tooltip: { showRule: "none" },
      },
      indicator: {
        tooltip: {
          title: { color: axisText, family: fontFamily, size: 10 },
          legend: { color: axisText, family: fontFamily, size: 10 },
        },
        lastValueMark: { show: false },
      },
      xAxis: axisStyle,
      yAxis: axisStyle,
      separator: { color: axis },
      crosshair: {
        horizontal: { line: crosshairLine, text: crosshairText },
        vertical: { line: crosshairLine, text: crosshairText },
      },
    };
  }

  function plotWidth(): number {
    return (
      chart?.getSize(MAIN_PANE_ID, "main")?.width ?? container?.clientWidth ?? 0
    );
  }

  function withSilence(action: () => void) {
    silent += 1;
    try {
      action();
    } finally {
      silent -= 1;
    }
  }

  /**
   * 按调用方的状态定初始视窗：缩放过的用保存的百分比窗口；没缩放过时 `candleInitialCount` 优先，
   * 其次按时间范围（如 recent180、今年）取最近若干根铺满绘图区，右缘贴最新一根。
   */
  /** 超出 barSpaceLimit 的 setBarSpace 会被库静默忽略（视窗原地不动），先夹到上下限内。 */
  function setBarSpace(space: number) {
    chart!.setBarSpace(Math.min(Math.max(space, MIN_BAR_SPACE_PX), MAX_BAR_SPACE_PX));
  }

  function applyInitialWindow() {
    if (!chart || bars.length === 0) return;
    const width = plotWidth();
    if (width <= 0) return;
    withSilence(() => {
      // 只读：截好的那段全部铺满，右缘留与可缩放时相同的一点空白。
      if (!zoomable()) {
        setBarSpace(
          Math.max(width - RIGHT_OFFSET_PX, 1) / Math.max(bars.length, 1),
        );
        chart!.scrollToRealTime();
        lastReportedZoom = null;
        return;
      }
      const axisEnd = Math.max(bars.length - 1, 1);
      const zoom = props.candleZoomRange;
      if (zoom) {
        const start = Math.round((zoom.start / 100) * axisEnd);
        const end = Math.round((zoom.end / 100) * axisEnd);
        setBarSpace(width / Math.max(end - start + 1, 1));
        chart!.scrollToDataIndex(end);
        lastReportedZoom = zoom;
        return;
      }
      const count =
        props.candleInitialCount ??
        candleRangeIndices(candles, 0, props.candleRange).length;
      // 扣掉右侧留白再铺：与另外两个基座一样恰好露出 count 根，切换基座时左缘对得上。
      setBarSpace(Math.max(width - RIGHT_OFFSET_PX, 1) / Math.max(count, 1));
      chart!.scrollToRealTime();
      lastReportedZoom = null;
    });
  }

  /** 视窗换算成占整条轴的百分比，与 ECharts 基座保存的缩放区间同一格式，两个基座之间切换时窗口不丢。 */
  function currentZoom(): StockCandleZoomRange | null {
    if (!chart || bars.length < 2) return null;
    const range = chart.getVisibleRange();
    const axisEnd = bars.length - 1;
    const start = Math.min(Math.max(range.from, 0), axisEnd);
    const end = Math.min(Math.max(range.to - 1, start), axisEnd);
    return { start: (start / axisEnd) * 100, end: (end / axisEnd) * 100 };
  }

  function scheduleZoomReport() {
    if (silent > 0 || disposed || !zoomable()) return;
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => {
      zoomTimer = undefined;
      const zoom = currentZoom();
      if (!zoom || disposed) return;
      lastReportedZoom = zoom;
      props = { ...props, candleZoomRange: zoom };
      ports.onZoom?.(zoom);
    }, ZOOM_REPORT_DELAY_MS);
  }

  /**
   * 整体重载并把重载前屏上最右一根「重载后仍在」的 K 线放回原来的像素位置。
   * 锚点不能直接取右缘那根：盘中最新一根的时间戳是最近成交的那一分钟，每分钟都会变，
   * 重载后旧时间戳已不存在；以它为锚会退回初始视窗，整张图跳一两根。往左退一根（如昨天）即可精确复原。
   * 屏上没有一根保留下来时才回到初始视窗。
   */
  function resetKeepingView() {
    if (!chart) return;
    const visible = chart.getDataList();
    const range = chart.getVisibleRange();
    const kept = new Set(bars.map((bar) => bar.timestamp));
    let anchor: number | undefined;
    for (
      let index = Math.min(range.to, visible.length) - 1;
      index >= Math.max(range.from, 0) && anchor === undefined;
      index -= 1
    ) {
      const timestamp = visible[index]?.timestamp;
      if (timestamp !== undefined && kept.has(timestamp)) anchor = timestamp;
    }
    const barSpace = chart.getBarSpace().bar;
    const before =
      anchor === undefined
        ? undefined
        : chart.convertToPixel({ timestamp: anchor }, { paneId: MAIN_PANE_ID });
    withSilence(() => {
      chart!.resetData();
      if (
        anchor === undefined ||
        !before ||
        Array.isArray(before) ||
        before.x === undefined
      ) {
        applyInitialWindow();
        return;
      }
      chart!.setBarSpace(barSpace);
      const after = chart!.convertToPixel(
        { timestamp: anchor },
        { paneId: MAIN_PANE_ID },
      );
      if (!Array.isArray(after) && after.x !== undefined)
        chart!.scrollByDistance(before.x - after.x);
    });
  }

  /** 把完整序列重新切片：返回切出的 K 线，不碰图表。 */
  function sliceCandles(sorted: StockCandlestick[]) {
    const previous = bars;
    allCandles = sorted;
    offset = visibleStart(sorted);
    candles = sorted.slice(offset);
    bars = candles.map(toKLineData);
    dataVersion += 1;
    return previous;
  }

  /**
   * 把新的 K 线序列交给图表：能增量就推送，不能就整体重载。
   * 可缩放时重载后保持视角；只读时截出的那段每次都铺满（如近 60 根随新 K 线整体右移一根），回到初始视窗。
   */
  function applyCandles(next: StockCandlestick[]) {
    const previous = sliceCandles(next);
    if (!chart) return;
    const start = tailUpdateStart(previous, bars);
    if (start !== null && pushBar) {
      for (let index = start; index < bars.length; index += 1)
        pushBar(bars[index]!);
      if (!zoomable() && bars.length !== previous.length) applyInitialWindow();
      return;
    }
    if (previous.length === 0 || !zoomable()) {
      withSilence(() => chart!.resetData());
      applyInitialWindow();
    } else resetKeepingView();
  }

  function crosshairChange(data?: unknown) {
    if (disposed || !chart || !props.interactive) return;
    // 回调收到的是指针坐标 {x, y, paneId}，不带 dataIndex（10.1.1 实测），按 x 换算成下标；
    // 与它自己的十字线一样，越过两端时贴到第一根或最后一根。
    const x = (data as { x?: number } | undefined)?.x;
    const point =
      typeof x === "number"
        ? (chart.convertFromPixel([{ x }], { paneId: MAIN_PANE_ID }) as {
            dataIndex?: number;
          }[])[0]
        : undefined;
    const index = point?.dataIndex;
    const next =
      typeof index === "number" && candles.length > 0
        ? Math.min(Math.max(index, 0), candles.length - 1)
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
    pointerDownAt = undefined;
  }
  /** 双击发出十字线所在的那根 K 线；刚拖动过（快速拖两下浏览器也会派发 dblclick）不算。 */
  function dblclick() {
    if (disposed || !props.interactive || drawings?.suppressDoubleClick()) return;
    if (performance.now() - lastDragAt < DRAG_DBLCLICK_GUARD_MS) return;
    const candle = activeIndex === null ? undefined : candles[activeIndex];
    if (candle) ports.onCandleDblclick?.(candle);
  }
  function mouseleave() {
    markPopover.scheduleHide();
    if (activeIndex === null) return;
    activeIndex = null;
    publish();
  }

  function setup(element: HTMLElement, klinecharts: KLineChartsModule) {
    lib = klinecharts;
    chart = lib.init(element, {
      // 库的快捷键监听 document，会同时操作所有图表；保留应用自己的容器键盘操作。
      hotkey: { enabled: false },
      locale: text.locale === "zh-CN" ? "zh-CN" : "en-US",
      timezone: "Asia/Shanghai",
      styles: styles(),
      // 大数按当前语言缩写（中文 万/亿），与 ECharts 基座的量、额刻度一致；它自带的是 K/M。
      formatter: {
        formatBigNumber: (value) =>
          compactNumber().format(Number(value)),
      },
    });
    if (!chart) return;
    drawings = createDrawingLayer(chart, element, () => themeColor("--market-drawing"), () => text.t("stockChart.drawingText"));
    // 它缺省要求每根 K 线至少 1px，更小的 setBarSpace 被静默忽略：六宫格窄格子铺不满 500 根、
    // 详情页也缩不到全貌。放到 MIN_BAR_SPACE_PX，与 ECharts 基座一样任由 K 线重叠。
    // 上限（缺省 50px）收到三个基座共用的 MAX_BAR_SPACE_PX。
    chart.setLayoutOptions({
      barSpaceLimit: { min: MIN_BAR_SPACE_PX, max: MAX_BAR_SPACE_PX },
    });
    // 时间刻度的字以刻度为中心画，贴近两端的会被绘图区裁掉半截（如「2026-11」只剩「2026-1」）；
    // 放不下整段字的刻度直接不画，与 ECharts 基座一样宁缺不截。
    chart.overrideXAxis({
      createTicks: ({ defaultTicks }) => {
        const { size, weight, family } = chart!.getStyles().xAxis.tickText;
        const width = plotWidth();
        return defaultTicks.filter((tick) => {
          const half =
            klinecharts.utils.calcTextWidth(tick.text, size, weight, family) / 2;
          return tick.coord - half >= 0 && tick.coord + half <= width;
        });
      },
    });
    // 与 ECharts 基座一样拖不出数据两端：第一根最多到左缘，最新一根最多离右缘 RIGHT_OFFSET_PX；
    // 它缺省允许把数据拖到只剩两根、其余整屏空白。上限要先设，setOffsetRightDistance 会按它截断。
    chart.setMaxOffsetLeftDistance(0);
    chart.setMaxOffsetRightDistance(RIGHT_OFFSET_PX);
    // 最新一根贴近右缘；它缺省留出约 80px。
    chart.setOffsetRightDistance(RIGHT_OFFSET_PX);
    // 主图价格轴上下留白与另外两个基座一致（它缺省上 20%、下 10%，按数据区间外扩）。
    chart.overrideYAxis({
      paneId: MAIN_PANE_ID,
      gap: { top: PRICE_AXIS_RANGE_PAD, bottom: PRICE_AXIS_RANGE_PAD },
    });
    if (!zoomable()) {
      chart.setZoomEnabled(false);
      chart.setScrollEnabled(false);
    }
    // 价格轴、十字线与最新价标签按品种位数（A 股两位、ETF 三位）。
    chart.setSymbol({ ticker: "ftai", pricePrecision: props.pricePrecision, volumePrecision: 0 });
    chart.setPeriod(PERIODS[props.candleInterval ?? "1d"]);
    createIndicators();
    chart.subscribeAction("onCrosshairChange", crosshairChange);
    chart.subscribeAction("onVisibleRangeChange", scheduleZoomReport);
    // 数据加载器最后设：设好后立刻以 init 拉一次当前数据。
    withSilence(() =>
      chart!.setDataLoader({
        getBars: ({ type, callback }) => {
          if (type === "init") {
            callback(bars.slice(), { forward: true, backward: false });
            return;
          }
          // 往前翻：交给调用方的分页器（去重、在途、退避与到头都由它判断），补进来的页经 update 整体重载。
          // 只读时截好的那段一开始就整段在屏，它会立刻要更早的数据，不能当成用户翻到了头。
          if (!zoomable()) {
            callback([], { forward: false, backward: false });
            return;
          }
          if (type === "forward") ports.onReachStart?.();
          callback([], { forward: true, backward: false });
        },
        subscribeBar: ({ callback }) => {
          pushBar = callback;
        },
        unsubscribeBar: () => {
          pushBar = undefined;
        },
      }),
    );
    applyInitialWindow();
    drawMarks();
    drawOverlays();
    element.addEventListener("mousedown", mousedown);
    window.addEventListener("mouseup", mouseup);
    element.addEventListener("dblclick", dblclick);
    element.addEventListener("mouseleave", mouseleave);
    resizeObserver = new ResizeObserver(() => {
      chart?.resize();
      reserveLegendSpace();
      // 只读时宽度一变就重新铺满。
      if (!zoomable()) applyInitialWindow();
    });
    resizeObserver.observe(element);
    themeObserver = new MutationObserver(() => {
      colorCache.clear();
      chart?.setStyles(styles());
      drawMarks();
      drawOverlays();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    publish();
  }

  return {
    view: () => model.view(activeIndex),
    mount(element: HTMLDivElement) {
      if (disposed || container) return;
      container = element;
      void loadKLineCharts().then((klinecharts) => {
        if (!disposed && container === element) setup(element, klinecharts);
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
        candleZoomRange: zoomChanged || rangeChanged
          ? resolved.candleZoomRange
          : props.candleZoomRange,
      };
      if (textChanged) compactFormat = undefined;
      if (next.pricePrecision !== previous.pricePrecision && chart)
        chart.setSymbol({ ticker: "ftai", pricePrecision: props.pricePrecision, volumePrecision: 0 });
      if (textChanged && chart)
        chart.setLocale(text.locale === "zh-CN" ? "zh-CN" : "en-US");
      const intervalChanged = next.candleInterval !== previous.candleInterval;
      if (next.series !== previous.series || intervalChanged) {
        activeIndex = null;
        if (intervalChanged && chart) {
          // 换周期是另一组 K 线：setPeriod 自带整体重载，之后回到初始视窗。
          sliceCandles(sortedCandles(props));
          withSilence(() => chart!.setPeriod(PERIODS[props.candleInterval ?? "1d"]));
          applyInitialWindow();
        } else applyCandles(sortedCandles(props));
      } else if (
        rangeChanged ||
        next.candleWarmup !== previous.candleWarmup
      )
        // 只读时范围决定装进图表的那段；可缩放时 offset 不变，这里只是重切一次。
        applyCandles(allCandles);
      if (
        textChanged ||
        next.indicators !== previous.indicators ||
        next.indicatorData !== previous.indicatorData
      ) {
        indicatorCache = null;
        createIndicators();
      }
      if ((zoomChanged || rangeChanged) && chart) applyInitialWindow();
      model = createStockChartModel(props, text, geometry);
      // 标记跟着可见 K 线落根：数据、周期、范围或标记本身变了都整组重画。
      if (
        next.series !== previous.series ||
        intervalChanged ||
        rangeChanged ||
        next.candleWarmup !== previous.candleWarmup ||
        next.candleMarks !== previous.candleMarks
      )
        drawMarks();
      drawOverlays();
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
      drawOverlays();
      publish();
      if (changed) ports.onRange?.(range);
      ports.onZoom?.(null);
    },
    /** ↑/↓ 以右缘为锚缩放，←/→ 平移一根；带修饰键的按键留给应用快捷键。 */
    keydown(event: KeyboardEvent) {
      if (drawings?.keydown(event)) return;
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
      const barSpace = chart.getBarSpace().bar;
      const actions: Partial<Record<string, () => void>> = {
        ArrowUp: () => chart!.zoomAtCoordinate(KEYBOARD_ZOOM_STEP),
        ArrowDown: () => chart!.zoomAtCoordinate(1 / KEYBOARD_ZOOM_STEP),
        ArrowLeft: () => chart!.scrollByDistance(barSpace),
        ArrowRight: () => chart!.scrollByDistance(-barSpace),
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
      markPopover.dispose();
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      if (container) {
        container.removeEventListener("mousedown", mousedown);
        container.removeEventListener("dblclick", dblclick);
        container.removeEventListener("mouseleave", mouseleave);
      }
      window.removeEventListener("mouseup", mouseup);
      drawings?.dispose();
      if (chart && lib) lib.dispose(chart);
      chart = null;
      pushBar = undefined;
      container = undefined;
    },
  };
}
