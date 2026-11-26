import { init, type EChartsType } from "echarts/core";
import type { StockCandlestick, StockSeries } from "@ftai/market-data";
import {
  CANDLE_MARK_SERIES_ID,
  createStockChartModel,
  isCandleZoomEnabled,
  type StockChartOption,
  type StockChartView,
} from "./model";
import {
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
// 浮层里有可点的链接，所以离开标记后延迟收起，鼠标移进浮层就保持打开，移出浮层再收起。
const MARK_POPOVER_HIDE_DELAY_MS = 200;
// 按下到松开移动超过这么多像素算拖动；拖动后这么久内的双击不算数。
const DRAG_THRESHOLD_PX = 4;
const DRAG_DBLCLICK_GUARD_MS = 500;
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
export interface StockChartPorts {
  onView(view: StockChartView): void;
  onRange?(range: StockCandleRange): void;
  onZoom?(range: StockCandleZoomRange | null): void;
  onReachStart?(): void;
  onCandleDblclick?(candle: StockCandlestick): void;
  onMarkPopover?(popover: StockChartMarkPopover | null): void;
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

/** 一次组件挂载拥有一个控制器；没有 React 状态、全局实例缓存或宿主 IO。 */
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
  let markOpen = false;
  let markHideTimer: ReturnType<typeof setTimeout> | undefined;
  let pointerDownAt: { x: number; y: number } | undefined;
  let lastDragAt = -Infinity;
  // 鼠标在图上按着（可能正在拖动）时的重绘方式，见 render。
  let pointerHeld = false;
  let mergedWhileHeld = false;
  let renderedShape = "";
  const observed = new Set<Element>();
  let geometry: StockChartGeometry = {
    headerHeight: 0,
    paneHeaderHeights: new Map(),
  };
  let model = createStockChartModel(props, text, geometry);

  function publish() {
    if (!disposed) ports.onView(model.view(activeIndex));
  }
  function hideTooltip() {
    clearTimeout(tooltipTimer);
    tooltipTimer = undefined;
    tooltipVisible = false;
    if (!chart || chart.isDisposed()) return;
    chart.dispatchAction({ type: "updateAxisPointer", currTrigger: "leave" });
    chart.dispatchAction({ type: "hideTip" });
  }
  function keepMarkPopover() {
    clearTimeout(markHideTimer);
    markHideTimer = undefined;
  }
  function scheduleMarkHide() {
    if (!markOpen) return;
    clearTimeout(markHideTimer);
    markHideTimer = setTimeout(() => {
      markHideTimer = undefined;
      markOpen = false;
      ports.onMarkPopover?.(null);
    }, MARK_POPOVER_HIDE_DELAY_MS);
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
    keepMarkPopover();
    const { offsetX, offsetY } = event.event;
    markOpen = true;
    // 坐标相对图表外壳：图表容器在外壳里排在头部之下，事件坐标相对容器。
    ports.onMarkPopover?.({
      left: element.offsetLeft + offsetX,
      top: element.offsetTop + offsetY,
      flipX: offsetX > element.clientWidth / 2,
      flipY: offsetY > element.clientHeight / 2,
      ...item,
    });
  }
  function markOut(event: { seriesId?: string }) {
    if (event.seriesId === CANDLE_MARK_SERIES_ID) scheduleMarkHide();
  }
  function leave() {
    activeIndex = null;
    keyboardCursorTime = null;
    scheduleMarkHide();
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
  function mousedown(event: { offsetX: number; offsetY: number }) {
    pointerDownAt = { x: event.offsetX, y: event.offsetY };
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
  function checkReachStart(window = model.currentCandleWindow()) {
    if (
      disposed ||
      !model.candleZoomEnabled() ||
      model.visibleCandles().length === 0
    )
      return;
    if (window.start < window.end - window.start + 1) ports.onReachStart?.();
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
  }
  // 松手可能落在图外，所以监听 window；按着期间合并过才补一次整体重绘。
  function pointerRelease() {
    pointerHeld = false;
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
    const window = { start, end };
    props = { ...props, candleZoomRange: window };
    // 先保存用户窗口，再更新刻度；后续指标、主题和尺寸重绘使用同一窗口。
    model = createStockChartModel(props, text, geometry);
    chart?.setOption(model.zoomAxisPatch({ start, end }), { lazyUpdate: true });
    ports.onZoom?.(window);
    checkReachStart(model.candleWindowOf(window));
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
      const range = rangeChanged
        ? next.candleRange ?? "recent60"
        : props.candleRange;
      const window = zoomChanged
        ? next.candleZoomRange ?? null
        : rangeChanged
          ? null
          : props.candleZoomRange;
      const resolved = {
        ...resolveStockChartInput(next),
        candleRange: range,
        candleZoomRange: window,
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
      props = resolved;
      if (reset) {
        activeIndex = null;
        hideTooltip();
      }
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
      const window = model.currentCandleWindow();
      const next = candleChartKeyStep(
        key,
        window,
        keyboardCursorIndex() ?? activeIndex,
        candles.length,
        model.minZoomCandles,
      );
      if (
        next.window.start !== window.start ||
        next.window.end !== window.end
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
    keepMarkPopover,
    scheduleMarkHide,
    openMarkLink(mark: StockChartMark) {
      keepMarkPopover();
      markOpen = false;
      ports.onMarkPopover?.(null);
      mark.link?.open();
    },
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
      keepMarkPopover();
      hideTooltip();
      if (activeTooltipHide === hideTooltip) activeTooltipHide = undefined;
      chart?.off("updateAxisPointer", pointer);
      chart?.off("datazoom", zoom);
      chart?.off("mouseover", markHover);
      chart?.off("mouseout", markOut);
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
