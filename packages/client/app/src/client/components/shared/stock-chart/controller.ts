import { init, type EChartsType } from "echarts/core";
import type { StockCandlestick, StockSeries } from "@ftai/market-data";
import { overlayLabelAt, type OverlayLabel } from "./overlay-hover";
import { createMarkPopover } from "./mark-popover";
import {
  CANDLE_MARK_SERIES_ID,
  createStockChartModel,
  isCandleZoomEnabled,
  type StockChartOption,
  type StockChartView,
} from "./model";
import {
  DRAG_DBLCLICK_GUARD_MS,
  DRAG_THRESHOLD_PX,
  resolveStockChartInput,
  stockChartInputKeys,
  type ResolvedStockChartInput,
  type StockChartInput,
  type StockChartText,
  type StockChartGeometry,
} from "./types";
import {
  candleChartKeyStep,
  shiftCandleZoomRange,
  type CandleChartKey,
  type StockCandleRange,
  type StockCandleZoomRange,
  type StockChartMark,
} from "@/lib/stock-chart-data";

// 多个列表格子的 tooltip 挂在 body：接管前收起上一实例，只共享悬浮所有权，不共享图表状态。
let activeTooltipHide: (() => void) | undefined;
const CANDLE_CHART_KEYS: Partial<Record<string, CandleChartKey>> = {
  ArrowUp: "zoomIn",
  ArrowDown: "zoomOut",
  ArrowLeft: "left",
  ArrowRight: "right",
};

export interface StockChartMarkPopover {
  left: number;
  top: number;
  // 标记在图的右半边或下半边时，浮层翻到标记的左侧或上方，免得伸出图外。
  flipX: boolean;
  flipY: boolean;
  title: string;
  marks: readonly StockChartMark[];
}
type RangeStatsCard = NonNullable<
  ReturnType<ReturnType<typeof createStockChartModel>["rangeStatsCard"]>
>;
/** 区间统计：选区在图上的像素矩形（只盖主图），松手后才有统计框内容。 */
export interface StockChartRangeStats {
  rect: { left: number; top: number; width: number; height: number };
  card: RangeStatsCard | null;
}
type GridRect = { x: number; y: number; width: number; height: number };
export interface StockChartPorts {
  onView(view: StockChartView): void;
  onRange?(range: StockCandleRange): void;
  onZoom?(range: StockCandleZoomRange | null): void;
  onReachStart?(): void;
  onCandleDblclick?(candle: StockCandlestick): void;
  onMarkPopover?(popover: StockChartMarkPopover | null): void;
  onOverlayLabel?(label: OverlayLabel | null): void;
  onRangeStats?(state: StockChartRangeStats | null): void;
  /** 只有 Lightweight Charts 基座发：TradingView 风格的图例与价格轴状态。 */
  onTvState?(state: import("./lightweight-charts/controller").TvChartState): void;
}

/** 网格、坐标轴与各系列的种类：两次重绘的形状相同时，按下标合并就能完整替换数据。 */
function optionShape(option: StockChartOption): string {
  const count = (value: unknown) =>
    Array.isArray(value) ? value.length : value ? 1 : 0;
  const series = (
    Array.isArray(option.series)
      ? option.series
      : option.series
        ? [option.series]
        : []
  ).map((item) => `${item.type}:${String(item.name ?? "")}`);
  return JSON.stringify([
    count(option.grid),
    count(option.xAxis),
    count(option.yAxis),
    count(option.dataZoom),
    series,
  ]);
}

/**
 * 调用方往前补进 n 根 K 线时，把百分比窗口按 n 根平移，视野停在原来的 K 线上；不平移的话同一百分比会落到更早的位置。
 * 只处理最早一根变早的情况：轮询改写或追加尾部时轴的前段不变，窗口照旧。
 */
function shiftZoomForPrepended(
  next: ResolvedStockChartInput,
  previous: StockSeries,
): StockCandleZoomRange | null {
  const range = next.candleZoomRange;
  if (
    !range ||
    !isCandleZoomEnabled(next) ||
    next.series.kind !== "candlesticks" ||
    previous.kind !== "candlesticks"
  )
    return null;
  const previousFirst = previous.candles.reduce(
    (time, candle) => Math.min(time, candle.closeTimeMillis),
    Infinity,
  );
  if (!Number.isFinite(previousFirst)) return null;
  const prepended = next.series.candles.filter(
    (candle) => candle.closeTimeMillis < previousFirst,
  ).length;
  if (prepended === 0) return null;
  return shiftCandleZoomRange(
    range,
    previous.candles.length,
    next.series.candles.length,
    prepended,
  );
}

/** 一次组件挂载拥有一个控制器；没有 React 状态或宿主 IO，唯一的模块级共享是 tooltip 悬浮所有权（activeTooltipHide）。 */
export function createStockChartController(
  input: StockChartInput,
  text: StockChartText,
  ports: StockChartPorts,
) {
  let raw = input;
  let props = resolveStockChartInput(input);
  let chart: EChartsType | undefined;
  let shell: HTMLElement | undefined;
  let disposed = false;
  let activeIndex: number | null = null;
  let frame: number | undefined;
  let tooltipTimer: ReturnType<typeof setTimeout> | undefined;
  let tooltipVisible = false;
  let tooltipPoint: { x: number; y: number } | undefined;
  let resizeObserver: ResizeObserver | undefined;
  let themeObserver: MutationObserver | undefined;
  let dark = false;
  // 键盘放下的十字光标，记那根 K 线的收盘时间而不是下标：补页往前插入、交易时段轮询的整体重绘都不会让它错位或丢失。
  // ECharts 的十字线只跟指针，每次重绘后按这根补画；鼠标移动或离开即清空，交还给指针。
  let keyboardCursorTime: number | null = null;
  const markPopover = createMarkPopover(ports);
  let pointerDownAt: { x: number; y: number } | undefined;
  let lastDragAt = -Infinity;
  // 鼠标在图上按着（可能正在拖动）时的重绘方式，见 render。
  let pointerHeld = false;
  let mergedWhileHeld = false;
  let renderedShape = "";
  // 区间统计的选区按起止时间记（补页往前插入数据后下标会变）。按下时记点下标，拖过 DRAG_THRESHOLD_PX 才算拖选；
  // 拖动中只画选区，松手才出统计框。
  let rangeSelection: { start: number; end: number } | null = null;
  let rangeDragFrom: number | null = null;
  let rangeDragging = false;
  let rangeCardOpen = false;
  // 这次按下是否落在图表画布上（含成交量、副图与坐标轴）：没拖成选区时算点空白处，收起统计框。
  let rangePressed = false;
  let publishedRange = "null";
  // 横向滚轮平移时不足一根的余量，攒够一根再动。
  let wheelCarry = 0;
  const observed = new Set<Element>();
  let geometry: StockChartGeometry = {
    headerHeight: 0,
    paneHeaderHeights: new Map(),
  };
  let model = createStockChartModel(props, text, geometry);

  // 一个图表快照只投影一次。缩放、换品种或重绘后，按新坐标重新命中。
  function projectOverlays(instance: EChartsType) {
    const lines = model.overlayLines();
    if (!lines.length) return [];
    const { start, end } = props.series.kind === "candlesticks"
      ? model.currentCandleWindow()
      : { start: 0, end: lines[0]!.values.length - 1 };
    const xs = Array.from({ length: end - start + 1 }, (_, i) => axisPixel(start + i));
    const pricePixel = (price: number) => instance.convertToPixel({ yAxisIndex: 0 }, price);
    return lines.map(({ overlay, color, values, candles }) => ({
      name: overlay.name,
      color,
      points: xs.map((x, i) => {
        const value = values[start + i];
        if (x === null || value == null) return null;
        const y = pricePixel(value);
        const bar = props.overlayStyle === "candle" && candles?.[start + i];
        return bar && typeof bar[2] === "number" && typeof bar[3] === "number"
          ? { x, y, low: pricePixel(bar[2]), high: pricePixel(bar[3]) }
          : { x, y };
      }),
    }));
  }
  let projected: ReturnType<typeof projectOverlays> | undefined;
  let lastLabel: OverlayLabel | null = null;
  let hoverPoint: { offsetX: number; offsetY: number } | undefined;
  function updateOverlayLabel(point?: typeof hoverPoint) {
    hoverPoint = point;
    let next: OverlayLabel | null = null;
    if (point && chart && props.overlays.length && !pointerHeld) {
      const { offsetX: x, offsetY: y } = point;
      const grid = mainGridRect();
      if (grid && x >= grid.x && x <= grid.x + grid.width && y >= grid.y && y <= grid.y + grid.height) {
        projected ??= projectOverlays(chart);
        next = overlayLabelAt(projected, x, y);
        if (next && (next.y < grid.y || next.y > grid.y + grid.height)) next = null;
      }
    }
    if (disposed || (lastLabel?.name === next?.name && lastLabel?.color === next?.color &&
        lastLabel?.x === next?.x && lastLabel?.y === next?.y)) return;
    lastLabel = next;
    ports.onOverlayLabel?.(next);
  }

  function publish() {
    if (!disposed) ports.onView(model.view(activeIndex));
  }
  function hideTooltip(keepOverlayPointer = false) {
    if (!keepOverlayPointer) updateOverlayLabel();
    clearTimeout(tooltipTimer);
    tooltipTimer = undefined;
    tooltipVisible = false;
    if (!chart || chart.isDisposed()) return;
    chart.dispatchAction({ type: "updateAxisPointer", currTrigger: "leave" });
    chart.dispatchAction({ type: "hideTip" });
  }
  function markHover(event: {
    seriesId?: string;
    dataIndex?: number;
    event?: { offsetX: number; offsetY: number };
  }) {
    const element = geometry.container;
    const item =
      event.dataIndex === undefined ? null : model.markAt(event.dataIndex);
    if (
      disposed ||
      event.seriesId !== CANDLE_MARK_SERIES_ID ||
      !item ||
      !event.event ||
      !element
    )
      return;
    markPopover.show(element, event.event.offsetX, event.event.offsetY, item);
  }
  function markOut(event: { seriesId?: string }) {
    if (event.seriesId === CANDLE_MARK_SERIES_ID) markPopover.scheduleHide();
  }
  function mainGridRect(): GridRect | undefined {
    // ECharts 没有公开取网格矩形的接口；getModel 在类型上是私有的，运行时可用。
    const ecModel = (
      chart as unknown as
        | {
            getModel(): {
              getComponent(
                type: string,
                index: number,
              ): { coordinateSystem?: { getRect(): GridRect } } | undefined;
            };
          }
        | undefined
    )?.getModel();
    return ecModel?.getComponent("grid", 0)?.coordinateSystem?.getRect();
  }
  function axisPixel(index: number): number | null {
    const value = model.rangeAxisValue(index);
    if (!chart || value === null) return null;
    const pixel = chart.convertToPixel({ xAxisIndex: 0 }, value);
    return Number.isFinite(pixel) ? pixel : null;
  }
  /** 算选区矩形与统计框并发给外壳；内容没变就不发，免得每帧重绘都触发 React 更新。 */
  function publishRange() {
    if (disposed) return;
    let state: StockChartRangeStats | null = null;
    const grid = mainGridRect();
    if (rangeSelection && grid && chart) {
      const times = model.rangeTimes();
      const start = times.indexOf(rangeSelection.start),
        end = times.indexOf(rangeSelection.end);
      const x0 = start < 0 ? null : axisPixel(start),
        x1 = end < 0 ? null : axisPixel(end);
      if (x0 !== null && x1 !== null) {
        // 左右边界按一根（一分钟）的宽度对齐：取相邻一点的像素距离的一半。
        const neighbour = axisPixel(end + 1) ?? axisPixel(start - 1);
        const half = neighbour === null ? 0 : Math.abs(neighbour - (end + 1 < times.length ? x1 : x0)) / 2;
        const left = Math.max(grid.x, Math.min(x0, x1) - half);
        const right = Math.min(grid.x + grid.width, Math.max(x0, x1) + half);
        const card = rangeCardOpen
          ? model.rangeStatsCard(rangeSelection.start, rangeSelection.end)
          : null;
        // 选区从已加载的第一根开始时往前翻一页取「前一根」。每次重绘都可以再要：翻页器自己挡掉在途、到头与失败退避中的请求，
        // 所以在途时被挡掉的这次不会丢（那一页落地就有前一根了），失败退避到期后下一次重绘（轮询）再试。
        if (card?.needsEarlier) ports.onReachStart?.();
        if (right > left)
          state = {
            rect: { left, top: grid.y, width: right - left, height: grid.height },
            card,
          };
      } else if (start < 0 || end < 0) {
        // 选区那几根已不在数据里（换了数据集）：清掉。
        rangeSelection = null;
        rangeCardOpen = false;
      }
    }
    const serialized = JSON.stringify(state);
    if (serialized === publishedRange) return;
    publishedRange = serialized;
    ports.onRangeStats?.(state);
  }
  function clearRange() {
    rangeSelection = null;
    rangeDragFrom = null;
    rangeDragging = false;
    rangeCardOpen = false;
    publishRange();
  }
  function rangeIndexAtPixel(x: number): number | null {
    if (!chart) return null;
    return model.rangeIndexAt(chart.convertFromPixel({ xAxisIndex: 0 }, x));
  }
  /**
   * 横向滚轮（触控板左右滑）与 Shift+滚轮平移 K 线。zrender 在 deltaY 为 0 时拿 deltaX 当滚轮量，会把横向滑动当缩放，
   * 所以在图表容器的捕获阶段先拦下，自己按一根的宽度换算成 dataZoom 平移；纵向滚轮照旧交给 ECharts 缩放。
   * 平移走 dataZoom 动作，与拖动同一条 datazoom 路径（左边界翻页检查照常）。
   */
  function wheel(event: WheelEvent) {
    if (disposed || !chart || !model.rangeStatsEnabled() || !model.candleZoomEnabled())
      return;
    const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
    if (!horizontal && !event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    const length = model.visibleCandles().length;
    const visibleWindow = model.currentCandleWindow();
    const barWidth = Math.abs((axisPixel(1) ?? 0) - (axisPixel(0) ?? 0));
    if (length < 2 || barWidth <= 0) return;
    wheelCarry += (horizontal ? event.deltaX : event.deltaY) / barWidth;
    const step = Math.trunc(wheelCarry);
    if (step === 0) return;
    wheelCarry -= step;
    const span = visibleWindow.end - visibleWindow.start;
    const start = Math.min(Math.max(visibleWindow.start + step, 0), length - 1 - span);
    if (start === visibleWindow.start) return;
    const axisEnd = length - 1;
    chart.dispatchAction({
      type: "dataZoom",
      start: (start / axisEnd) * 100,
      end: ((start + span) / axisEnd) * 100,
    });
  }
  function leave() {
    activeIndex = null;
    keyboardCursorTime = null;
    markPopover.scheduleHide();
    hideTooltip();
    if (activeTooltipHide === hideTooltip) activeTooltipHide = undefined;
    publish();
  }
  function pointer(event: unknown) {
    if (disposed || !props.interactive) return;
    const index = model.axisPointerDataIndex(event);
    if (index !== null && index !== activeIndex) {
      activeIndex = index;
      publish();
    }
  }
  function mousemove(event: { offsetX: number; offsetY: number }) {
    if (disposed || !chart || !props.interactive) return;
    rangeDragMove(event);
    if (props.overlays.length && !pointerHeld)
      updateOverlayLabel({ offsetX: event.offsetX, offsetY: event.offsetY });
    // 鼠标一动，十字光标交还给 ECharts 跟随指针。
    keyboardCursorTime = null;
    if (activeTooltipHide && activeTooltipHide !== hideTooltip)
      activeTooltipHide();
    activeTooltipHide = hideTooltip;
    if (!props.compact) return;
    const show = () => {
      tooltipTimer = undefined;
      if (disposed || !chart || !props.interactive) return;
      tooltipVisible = true;
      tooltipPoint = { x: event.offsetX, y: event.offsetY };
      chart.dispatchAction({ type: "showTip", ...tooltipPoint });
    };
    if (tooltipVisible) show();
    else {
      clearTimeout(tooltipTimer);
      tooltipTimer = setTimeout(show, 50);
    }
  }
  function mousedown(event: {
    offsetX: number;
    offsetY: number;
    event?: MouseEvent;
  }) {
    pointerDownAt = { x: event.offsetX, y: event.offsetY };
    rangeDragFrom = null;
    rangeDragging = false;
    rangePressed = true;
    // 只认主图里的左键按下：成交量与副图、坐标轴上按下不拖选。
    if (
      chart &&
      model.rangeStatsEnabled() &&
      (event.event?.button ?? 0) === 0 &&
      chart.containPixel({ gridIndex: 0 }, [event.offsetX, event.offsetY])
    )
      rangeDragFrom = rangeIndexAtPixel(event.offsetX);
  }
  function rangeDragMove(event: { offsetX: number; offsetY: number }) {
    if (rangeDragFrom === null || !pointerDownAt) return;
    if (
      !rangeDragging &&
      Math.hypot(
        event.offsetX - pointerDownAt.x,
        event.offsetY - pointerDownAt.y,
      ) <= DRAG_THRESHOLD_PX
    )
      return;
    const index = rangeIndexAtPixel(event.offsetX);
    const times = model.rangeTimes();
    if (index === null) return;
    const start = times[Math.min(rangeDragFrom, index)],
      end = times[Math.max(rangeDragFrom, index)];
    if (start === undefined || end === undefined) return;
    rangeDragging = true;
    rangeCardOpen = false;
    rangeSelection = { start, end };
    publishRange();
  }
  function mouseup(event: { offsetX: number; offsetY: number }) {
    if (
      pointerDownAt &&
      Math.hypot(
        event.offsetX - pointerDownAt.x,
        event.offsetY - pointerDownAt.y,
      ) > DRAG_THRESHOLD_PX
    )
      lastDragAt = performance.now();
    pointerDownAt = undefined;
  }
  /**
   * 详情 K 线上双击：发出十字线所在的那一根（单击已把十字线移到指针处，双击的两次单击照常移动十字线）。
   * dataZoom 的拖动由两次按下松开组成，快速拖两下浏览器也会派发 dblclick，所以刚拖动过（任一次按下松开移动超过阈值）不算。
   * 只认网格内的双击：头部、坐标轴标签与网格间隙上的双击不发。
   */
  function dblclick(event: { offsetX: number; offsetY: number }) {
    const current = chart;
    if (
      disposed ||
      !current ||
      !props.detail ||
      props.compact ||
      !props.interactive ||
      props.series.kind !== "candlesticks"
    )
      return;
    if (performance.now() - lastDragAt < DRAG_DBLCLICK_GUARD_MS) return;
    const grids = current.getOption().grid;
    const gridCount = Array.isArray(grids) ? grids.length : 0;
    const point = [event.offsetX, event.offsetY];
    const inGrid = Array.from({ length: gridCount }, (_, index) => index).some(
      (gridIndex) => current.containPixel({ gridIndex }, point),
    );
    if (!inGrid) return;
    const candle =
      activeIndex === null ? undefined : model.visibleCandles()[activeIndex];
    if (candle) ports.onCandleDblclick?.(candle);
  }
  /**
   * 窗口左边剩不到一屏就通知调用方往前翻页：提前一屏，快速拖动时多半撞不到边界。
   * 去重、在途与到头都由调用方判断，这里每次满足条件都发。
   */
  function checkReachStart(candleWindow = model.currentCandleWindow()) {
    if (
      disposed ||
      !model.candleZoomEnabled() ||
      model.visibleCandles().length === 0
    )
      return;
    if (candleWindow.start < candleWindow.end - candleWindow.start + 1) ports.onReachStart?.();
  }
  function keyboardCursorIndex(): number | null {
    if (keyboardCursorTime === null || !model.keyboardEnabled()) return null;
    const index = model
      .visibleCandles()
      .findIndex((candle) => candle.closeTimeMillis === keyboardCursorTime);
    return index < 0 ? null : index;
  }
  /** 把十字线画到键盘光标那根的收盘价上；派发的 updateAxisPointer 经 pointer 同步头部。 */
  function showKeyboardCursor() {
    const index = keyboardCursorIndex();
    if (!chart || index === null) {
      keyboardCursorTime = null;
      return;
    }
    const [x, y] = chart.convertToPixel({ gridIndex: 0 }, [
      index,
      model.visibleCandles()[index]!.close.toNumber(),
    ]);
    chart.dispatchAction({ type: "updateAxisPointer", x, y });
  }
  function pointerHold() {
    pointerHeld = true;
    updateOverlayLabel();
  }
  // 松手可能落在图外，所以监听 window；按着期间合并过才补一次整体重绘。
  function pointerRelease() {
    pointerHeld = false;
    // 拖选松手出统计框；在图上单击（没拖过阈值，主图、成交量、副图或坐标轴都算）是点空白处，收起选区。
    if (rangeDragging) {
      rangeCardOpen = true;
      publishRange();
    } else if (rangePressed && rangeSelection) clearRange();
    rangeDragFrom = null;
    rangeDragging = false;
    rangePressed = false;
    if (!mergedWhileHeld) return;
    mergedWhileHeld = false;
    render();
  }
  function zoom(event: unknown) {
    if (
      disposed ||
      !props.detail ||
      props.compact ||
      props.series.kind !== "candlesticks" ||
      !event ||
      typeof event !== "object"
    )
      return;
    const payload = event as {
      start?: unknown;
      end?: unknown;
      batch?: Array<{ start?: unknown; end?: unknown }>;
    };
    const range = payload.batch?.[0] ?? payload;
    const start = Number(range.start),
      end = Number(range.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    const candleWindow = { start, end };
    props = { ...props, candleZoomRange: candleWindow };
    // 先保存用户窗口，再更新刻度；后续指标、主题和尺寸重绘使用同一窗口。
    model = createStockChartModel(props, text, geometry);
    projected = undefined;
    updateOverlayLabel();
    chart?.setOption(model.zoomAxisPatch({ start, end }), { lazyUpdate: true });
    ports.onZoom?.(candleWindow);
    checkReachStart(model.candleWindowOf(candleWindow));
  }
  /**
   * 平时用 notMerge 整体替换。但 ECharts 的拖动状态挂在坐标系上，notMerge 会重建坐标系，鼠标按着拖到一半时
   * 补页、实时报价或指标到达的重绘都会让拖动断掉（图不再跟手，要松开重按）。所以按着鼠标且形状不变时按下标合并，
   * 坐标系保留、拖动接着走；松手后再整体重绘一次，清掉合并可能留下的旧配置。
   */
  function render() {
    if (disposed) return;
    model = createStockChartModel(props, text, geometry);
    // 隐藏不是销毁：保留同一实例，等 ResizeObserver 报告有效尺寸后再绘图。
    if (
      chart &&
      geometry.container?.clientWidth &&
      geometry.container.clientHeight
    ) {
      const option = model.option();
      const shape = optionShape(option);
      const merge = pointerHeld && shape === renderedShape;
      if (merge) mergedWhileHeld = true;
      renderedShape = shape;
      chart.setOption(option, { notMerge: !merge, lazyUpdate: false });
      projected = undefined;
      if (hoverPoint) updateOverlayLabel(hoverPoint);
      // 紧凑图使用手动 showTip；实时重绘会收起浮层，按最后指针位置恢复，离开后不再补弹。
      if (props.compact && tooltipVisible && tooltipPoint)
        chart.dispatchAction({ type: "showTip", ...tooltipPoint });
      // 没缩放过时窗口由时间范围决定：范围超出已加载的历史（如「至今」）就请求更早的页，
      // 每页并入后重绘再查一次，直到覆盖范围或调用方翻到头。缩放过则只在 datazoom 时检查，一页回来不自动接着翻。
      if (props.candleZoomRange === null) checkReachStart();
      // notMerge 会收掉十字线，键盘光标按原来那根补画。
      showKeyboardCursor();
    }
    publish();
  }
  function measure() {
    if (disposed || frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (disposed) return;
      let headerHeight = 0;
      const paneHeaderHeights = new Map<string, number>();
      shell
        ?.querySelectorAll<HTMLElement>("[data-chart-header]")
        .forEach((element) => {
          const key = element.dataset.chartHeader!;
          if (key === "main") headerHeight = element.offsetHeight;
          else paneHeaderHeights.set(key, element.offsetHeight);
        });
      geometry = { ...geometry, headerHeight, paneHeaderHeights };
      if (geometry.container?.clientWidth && geometry.container.clientHeight)
        chart?.resize();
      else hideTooltip();
      render();
    });
  }
  function syncHeaders() {
    if (disposed || !shell || !resizeObserver || !geometry.container) return;
    const elements = new Set<Element>([
      geometry.container,
      ...shell.querySelectorAll("[data-chart-header]"),
    ]);
    let changed = false;
    for (const element of observed)
      if (!elements.has(element)) {
        resizeObserver.unobserve(element);
        observed.delete(element);
        changed = true;
      }
    for (const element of elements)
      if (!observed.has(element)) {
        resizeObserver.observe(element);
        observed.add(element);
        changed = true;
      }
    if (changed) measure();
  }
  return {
    view: () => model.view(activeIndex),
    mount(element: HTMLDivElement, chartShell: HTMLElement) {
      if (disposed || chart) return;
      shell = chartShell;
      geometry = { ...geometry, container: element };
      chart = init(element, undefined, { renderer: "canvas" });
      chart.on("updateAxisPointer", pointer);
      chart.on("datazoom", zoom);
      chart.on("mouseover", markHover);
      chart.on("mouseout", markOut);
      chart.on("finished", publishRange);
      element.addEventListener("wheel", wheel, { capture: true, passive: false });
      element.addEventListener("mousedown", pointerHold);
      window.addEventListener("mouseup", pointerRelease);
      chart.getZr().on("mousemove", mousemove);
      chart.getZr().on("globalout", leave);
      chart.getZr().on("mousedown", mousedown);
      chart.getZr().on("mouseup", mouseup);
      chart.getZr().on("dblclick", dblclick);
      dark = document.documentElement.classList.contains("dark");
      themeObserver = new MutationObserver(() => {
        const next = document.documentElement.classList.contains("dark");
        if (next !== dark) {
          dark = next;
          activeIndex = null;
          render();
        }
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
      resizeObserver = new ResizeObserver(measure);
      syncHeaders();
      render();
    },
    update(next: StockChartInput, nextText: StockChartText) {
      if (disposed) return;
      const keys = stockChartInputKeys;
      if (
        keys.every((key) => raw[key] === next[key]) &&
        text.locale === nextText.locale &&
        text.t === nextText.t
      )
        return;
      const rangeChanged = next.candleRange !== raw.candleRange;
      const zoomChanged = next.candleZoomRange !== raw.candleZoomRange;
      const reset =
        text.locale !== nextText.locale ||
        keys.some(
          (key) =>
            key !== "series" &&
            key !== "candleZoomRange" &&
            key !== "candleMarks" &&
            raw[key] !== next[key],
        ) ||
        next.series.kind !== raw.series.kind;
      const defaults = resolveStockChartInput(next);
      const range = rangeChanged ? defaults.candleRange : props.candleRange;
      const candleWindow = zoomChanged
        ? next.candleZoomRange ?? null
        : rangeChanged
          ? null
          : props.candleZoomRange;
      const resolved = {
        ...defaults,
        candleRange: range,
        candleZoomRange: candleWindow,
      };
      // 补页时当场平移再画，不会按旧百分比画一帧；新窗口随后交回调用方，回声与这里同值，不再重绘。
      const shifted = shiftZoomForPrepended(resolved, props.series);
      if (shifted) resolved.candleZoomRange = shifted;
      // 交互回声不再整图重建：ECharts 已在 datazoom 内更新窗口和指针，重建会把头部拉回旧下标。
      const sameInput = keys.every((key) => props[key] === resolved[key]);
      const sameText = text.locale === nextText.locale && text.t === nextText.t;
      raw = next;
      text = nextText;
      if (sameInput && sameText) return;
      // 换股票、换周期（含分时天数）时清掉区间统计；实时行情与补页只改数据，选区按时间跟着走。
      const sameChart = resolved.detailName === props.detailName &&
        resolved.description === props.description &&
        resolved.candleInterval === props.candleInterval &&
        resolved.intradayDays === props.intradayDays &&
        resolved.series.kind === props.series.kind;
      if (rangeSelection && !sameChart) {
        rangeSelection = null;
        rangeCardOpen = false;
      }
      if (reset) {
        activeIndex = null;
        // 轮询也会替换叠加数据，清十字线时保留鼠标位置，重绘后按新走势重新命中。
        hideTooltip(sameChart && resolved.interactive && resolved.overlays.length > 0);
      }
      props = resolved;
      render();
      if (disposed) return;
      if (rangeChanged && !zoomChanged) ports.onZoom?.(null);
      else if (shifted) ports.onZoom?.(shifted);
    },
    selectRange(range: StockCandleRange) {
      if (disposed) return;
      const changed = range !== props.candleRange;
      // 再点当前范围时范围不变，但缩放过的窗口还留着，「至今」看起来没反应：清掉窗口、按范围重绘（「至今」会接着往前翻页）。
      if (!changed && props.candleZoomRange === null) return;
      props = { ...props, candleRange: range, candleZoomRange: null };
      activeIndex = null;
      hideTooltip();
      render();
      if (changed) ports.onRange?.(range);
      if (!disposed) ports.onZoom?.(null);
    },
    /**
     * ↑/↓ 缩放、←/→ 移光标（越出视野时平移一根）、Esc 取消光标。窗口变化走 dataZoom 动作，
     * 与滚轮、拖动同一条 datazoom 路径（含左边界翻页检查，去重与在途由调用方管）。
     * 带修饰键的按键留给应用快捷键。
     */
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
      if (event.key === "Escape") {
        // 没有光标时放行，让外层（如弹窗）照常处理 Esc。
        if (keyboardCursorTime === null && activeIndex === null) return;
        event.preventDefault();
        keyboardCursorTime = null;
        activeIndex = null;
        chart.dispatchAction({
          type: "updateAxisPointer",
          currTrigger: "leave",
        });
        publish();
        return;
      }
      const key = CANDLE_CHART_KEYS[event.key];
      if (!key) return;
      // 方向键默认会滚动外层页面。
      event.preventDefault();
      const candles = model.visibleCandles();
      const candleWindow = model.currentCandleWindow();
      const next = candleChartKeyStep(
        key,
        candleWindow,
        keyboardCursorIndex() ?? activeIndex,
        candles.length,
        model.minZoomCandles(),
      );
      if (
        next.window.start !== candleWindow.start ||
        next.window.end !== candleWindow.end
      ) {
        const axisEnd = Math.max(candles.length - 1, 1);
        chart.dispatchAction({
          type: "dataZoom",
          start: (next.window.start / axisEnd) * 100,
          end: (next.window.end / axisEnd) * 100,
        });
      }
      keyboardCursorTime =
        next.cursor === null
          ? null
          : candles[next.cursor]?.closeTimeMillis ?? null;
      showKeyboardCursor();
    },
    /** 统计框的 ×、Esc 与点图外空白处：收起选区与统计框。返回原来是否开着，Esc 只在开着时被吃掉。 */
    closeRangeStats() {
      const open = rangeSelection !== null;
      if (open) clearRange();
      return open;
    },
    keepMarkPopover: markPopover.enterPopover,
    scheduleMarkHide: markPopover.leavePopover,
    openMarkLink: markPopover.openLink,
    range: () => props.candleRange,
    syncHeaders,
    dispose() {
      if (disposed) return;
      disposed = true;
      themeObserver?.disconnect();
      resizeObserver?.disconnect();
      observed.clear();
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      markPopover.dispose();
      hideTooltip();
      if (activeTooltipHide === hideTooltip) activeTooltipHide = undefined;
      chart?.off("updateAxisPointer", pointer);
      chart?.off("datazoom", zoom);
      chart?.off("mouseover", markHover);
      chart?.off("mouseout", markOut);
      chart?.off("finished", publishRange);
      geometry.container?.removeEventListener("wheel", wheel, { capture: true });
      geometry.container?.removeEventListener("mousedown", pointerHold);
      window.removeEventListener("mouseup", pointerRelease);
      chart?.getZr().off("mousemove", mousemove);
      chart?.getZr().off("globalout", leave);
      chart?.getZr().off("mousedown", mousedown);
      chart?.getZr().off("mouseup", mouseup);
      chart?.getZr().off("dblclick", dblclick);
      chart?.dispose();
      chart = undefined;
      shell = undefined;
      geometry = { headerHeight: 0, paneHeaderHeights: new Map() };
    },
  };
}
