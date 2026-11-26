// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import { act, createElement as h, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createMessages } from "@/i18n/react";
import { CoreMessagesProvider } from "@/composables/react/useCoreMessages";
import { TooltipProvider } from "@/components/react/ui/Tooltip";
import { StockChart } from "@/components/react/common/StockChart";
import type { StockChartProps } from "@ftai/plugin-sdk/app";
import { createStockChartController } from "@/components/shared/stock-chart/controller";
import { CANDLE_MARK_SERIES_ID } from "@/components/shared/stock-chart/model";
import { shiftCandleZoomRange } from "@/lib/stock-chart-data";
import {
  resolveStockChartInput,
  type StockChartInput,
} from "@/components/shared/stock-chart/types";

const f = vi.hoisted(() => ({ charts: [] as any[] }));
vi.mock("echarts/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("echarts/core")>()),
  init: vi.fn(() => {
    const handlers = new Map<string, Function>(),
      zr = new Map<string, Function>();
    const chart = {
      handlers,
      zr,
      setOption: vi.fn(),
      resize: vi.fn(),
      dispatchAction: vi.fn(),
      // 十字线的像素位置只用来核对落在哪根：x 放大十倍即下标，y 原样是价格。
      convertToPixel: vi.fn((_: unknown, [x, y]: number[]) => [x * 10, y]),
      containPixel: vi.fn(() => true),
      getOption: () => ({ grid: [{}, {}] }),
      disposed: false,
      on: (name: string, fn: Function) => handlers.set(name, fn),
      off: (name: string) => handlers.delete(name),
      getZr: () => ({
        on: (name: string, fn: Function) => zr.set(name, fn),
        off: (name: string) => zr.delete(name),
      }),
      dispose: vi.fn(() => {
        chart.disposed = true;
      }),
      isDisposed: () => chart.disposed,
    };
    f.charts.push(chart);
    return chart;
  }),
}));
const callbacks = new Map<number, FrameRequestCallback>();
const observers: {
  callback: ResizeObserverCallback;
  observe: ReturnType<typeof vi.fn>;
  unobserve: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}[] = [];
const cleanups: (() => void)[] = [];
let nextFrame = 0;
beforeEach(() => {
  f.charts.length = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    const id = ++nextFrame;
    callbacks.set(id, fn);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => callbacks.delete(id));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        const value = {
          callback,
          observe: vi.fn(),
          unobserve: vi.fn(),
          disconnect: vi.fn(),
        };
        observers.push(value);
        return value;
      }
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    clearRect() {},
    fillRect() {},
    getImageData: () => ({ data: [0, 0, 0, 255] }),
    measureText: (value: string) => ({ width: value.length * 6 }),
  } as any);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(700);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
});
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await act(fn);
  callbacks.clear();
  observers.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
const d = (n: number) => new Decimal(n);
function input(extra: Partial<StockChartInput> = {}): StockChartInput {
  return {
    description: "sample",
    detail: true,
    fill: true,
    series: {
      kind: "candlesticks",
      candles: Array.from({ length: 80 }, (_, i) => ({
        openTimeMillis: i * 86400000,
        closeTimeMillis: (i + 1) * 86400000,
        open: d(100 + i),
        high: d(102 + i),
        low: d(98 + i),
        close: d(101 + i),
        volume: d(1000),
        turnover: d(10000),
      })),
    },
    indicators: ["MA5", "MACD"],
    ...extra,
  };
}
function fixture(extra: Partial<StockChartInput> = {}) {
  const data = input(extra),
    view = vi.fn(),
    onRange = vi.fn(),
    onZoom = vi.fn(),
    onReachStart = vi.fn(),
    onCandleDblclick = vi.fn(),
    onMarkPopover = vi.fn();
  const text = { locale: "zh-CN", t: (key: string) => key };
  const current = createStockChartController(data, text, {
    onView: view,
    onRange,
    onZoom,
    onReachStart,
    onCandleDblclick,
    onMarkPopover,
  });
  const shell = document.createElement("div"),
    el = document.createElement("div");
  shell.append(el);
  document.body.append(shell);
  current.mount(el, shell);
  cleanups.push(current.dispose);
  return {
    current,
    data,
    text,
    chart: f.charts.at(-1)!,
    view,
    onRange,
    onZoom,
    onReachStart,
    onCandleDblclick,
    onMarkPopover,
    shell,
    el,
  };
}
it("指标分段到达和显式 null 不残留旧曲线；不同实例的选区彼此隔离", () => {
  const a = fixture(),
    b = fixture();
  a.current.selectRange("all");
  expect(a.current.range()).toBe("all");
  expect(b.current.range()).toBe("recent60");
  expect(a.onRange).toHaveBeenCalledWith("all");
  expect(a.onZoom).toHaveBeenCalledWith(null);
  a.current.update(
    { ...a.data, indicatorData: null },
    { locale: "en-US", t: (key) => key },
  );
  const option = a.chart.setOption.mock.lastCall[0];
  expect(option.series).toHaveLength(2); // 仅价格和成交量，不能把上代均线/副图 merge 回来。
  expect(a.chart.setOption.mock.lastCall[1]).toEqual({
    notMerge: true,
    lazyUpdate: false,
  });
  expect(b.chart.disposed).toBe(false);
});

it("两日分时图保留稀疏分钟数据的空槽，不跨 null 连线", () => {
  const a = fixture({
    compact: true,
    twoDay: true,
    detail: false,
    series: {
      kind: "intraday",
      points: [
        { timeMillis: 1_780_000_000_000, price: d(10), turnover: d(1), volume: d(1) },
        { timeMillis: 1_780_000_600_000, price: d(11), turnover: d(1), volume: d(1) },
      ],
    },
  });
  const priceSeries = a.chart.setOption.mock.calls.at(-1)![0].series[0];
  expect(priceSeries.connectNulls).toBe(false);
});
it("缩放、实时序列和主题重排保留窗口，外部范围变化清空缩放", async () => {
  const a = fixture();
  a.chart.handlers.get("datazoom")({ batch: [{ start: 25, end: 75 }] });
  expect(a.onZoom).toHaveBeenLastCalledWith({ start: 25, end: 75 });
  a.current.update(
    { ...a.data, series: { ...a.data.series } },
    { locale: "en-US", t: (key) => key },
  );
  expect(a.chart.setOption.mock.lastCall[0].dataZoom).toMatchObject({
    start: 25,
    end: 75,
  });
  document.documentElement.classList.toggle("dark");
  await Promise.resolve();
  expect(a.chart.setOption.mock.lastCall[0].dataZoom).toMatchObject({
    start: 25,
    end: 75,
  });
  a.current.update(
    { ...a.data, candleRange: "all" },
    { locale: "en-US", t: (key) => key },
  );
  expect(a.onZoom).toHaveBeenLastCalledWith(null);
  expect(a.chart.setOption.mock.lastCall[0].dataZoom).toMatchObject({
    startValue: 0,
    endValue: 79,
  });
});
it("悬浮只更新头部，失焦回最新点；非交互态拒绝旧指针事件", () => {
  const a = fixture();
  const calls = a.chart.setOption.mock.calls.length;
  a.chart.handlers.get("updateAxisPointer")({
    axesInfo: [{ axisDim: "x", value: 3 }],
  });
  expect(a.chart.setOption).toHaveBeenCalledTimes(calls);
  expect(a.current.view().detailHeader?.rows[0]?.items[1]?.value).toBe(
    "104.00",
  ); // recent60 不裁轴，预热为零，原索引 3。
  a.chart.zr.get("globalout")();
  expect(a.current.view().detailHeader?.rows[0]?.items[1]?.value).toBe(
    "180.00",
  );
  a.current.update(
    { ...a.data, interactive: false },
    { locale: "zh-CN", t: (key) => key },
  );
  const latest = a.current.view().detailHeader;
  a.chart.handlers.get("updateAxisPointer")({
    axesInfo: [{ axisDim: "x", value: 0 }],
  });
  expect(a.current.view().detailHeader).toEqual(latest);
});
it("销毁撤掉事件、观察器、帧和 tooltip 延迟；旧回调不能写新实例", () => {
  vi.useFakeTimers();
  const a = fixture({ compact: true, detail: false });
  a.chart.zr.get("mousemove")({ offsetX: 5, offsetY: 5 });
  const late = a.chart.handlers.get("updateAxisPointer"),
    observe = observers.at(-1)!;
  a.current.dispose();
  a.current.dispose();
  expect(a.chart.dispose).toHaveBeenCalledTimes(1);
  expect(a.chart.handlers.size).toBe(0);
  expect(a.chart.zr.size).toBe(0);
  expect(observe.disconnect).toHaveBeenCalledOnce();
  expect(callbacks.size).toBe(0);
  const count = a.view.mock.calls.length;
  late({ axesInfo: [{ axisDim: "x", value: 0 }] });
  observe.callback([], {} as ResizeObserver);
  vi.runAllTimers();
  expect(a.view).toHaveBeenCalledTimes(count);
  expect(
    a.chart.dispatchAction.mock.calls.some(
      ([event]: any) => event.type === "showTip",
    ),
  ).toBe(false);
});
it("相邻小图接管悬浮会取消上一图尚未触发的 tooltip", () => {
  vi.useFakeTimers();
  const a = fixture({ compact: true }),
    b = fixture({ compact: true });
  a.chart.zr.get("mousemove")({ offsetX: 1, offsetY: 2 });
  vi.advanceTimersByTime(20);
  b.chart.zr.get("mousemove")({ offsetX: 3, offsetY: 4 });
  vi.advanceTimersByTime(50);
  expect(
    a.chart.dispatchAction.mock.calls.some(
      ([event]: any) => event.type === "showTip",
    ),
  ).toBe(false);
  expect(b.chart.dispatchAction).toHaveBeenCalledWith({
    type: "showTip",
    x: 3,
    y: 4,
  });
});
it("隐藏和恢复沿用同一图表，零尺寸不绘制，关闭后恢复通知无效", () => {
  const a = fixture();
  const observer = observers.at(-1)!;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(0);
  const before = a.chart.setOption.mock.calls.length;
  for (const [id, fn] of [...callbacks]) {
    callbacks.delete(id);
    fn(0);
  }
  expect(a.chart.setOption).toHaveBeenCalledTimes(before);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(700);
  observer.callback([], {} as ResizeObserver);
  for (const [id, fn] of [...callbacks]) {
    callbacks.delete(id);
    fn(0);
  }
  expect(f.charts).toHaveLength(1);
  expect(a.chart.resize).toHaveBeenCalledOnce();
  a.current.dispose();
  observer.callback([], {} as ResizeObserver);
  expect(callbacks.size).toBe(0);
});
it("React StrictMode 只留一份活动图表，数据和语言更新不重建，卸载全部释放", async () => {
  const messages = createMessages("zh-CN"),
    root = createRoot(document.createElement("div"));
  const render = (data: StockChartInput) =>
    root.render(
      h(
        StrictMode,
        null,
        h(
          CoreMessagesProvider,
          { messages },
          h(TooltipProvider, null, h(StockChart, data)),
        ),
      ),
    );
  await act(() => render(input()));
  expect(f.charts).toHaveLength(2);
  expect(f.charts.filter((chart) => !chart.disposed)).toHaveLength(1);
  const current = f.charts.at(-1)!;
  await act(() => {
    messages.apply("en-US");
    render(input({ indicatorData: null }));
  });
  expect(f.charts).toHaveLength(2);
  expect(current.setOption.mock.lastCall[0].series).toHaveLength(2);
  await act(() => root.unmount());
  expect(f.charts.every((chart) => chart.disposed)).toBe(true);
  expect(callbacks.size).toBe(0);
  messages.dispose();
});

it("缩放回声只记交付值，不重绘或扰动指针；范围选择在父级回声前清空窗口", () => {
  const a = fixture();
  a.chart.handlers.get("datazoom")({ start: 20, end: 60 });
  const range = a.onZoom.mock.lastCall![0];
  const calls = a.chart.setOption.mock.calls.length;
  a.current.update({ ...a.data, candleZoomRange: range }, a.text);
  expect(a.chart.setOption).toHaveBeenCalledTimes(calls);
  a.current.selectRange("all");
  expect(a.chart.setOption.mock.lastCall![0].dataZoom).toMatchObject({
    startValue: 0,
    endValue: 79,
  });
  expect(a.onZoom).toHaveBeenLastCalledWith(null);
});

it("显式 undefined 沿用缺省值，null 指标仍明确禁止本地计算", () => {
  const value = resolveStockChartInput(
    input({
      interactive: undefined,
      intradayDays: undefined,
      indicatorData: null,
    }),
  );
  expect(value.interactive).toBe(true);
  expect(value.intradayDays).toBe(1);
  expect(value.indicatorData).toBeNull();
});

it("紧凑 tooltip 在实时重绘后按原指针位置恢复，离开或被另一张图接手后不复活", () => {
  vi.useFakeTimers();
  const a = fixture({ compact: true });
  a.chart.zr.get("mousemove")({ offsetX: 17, offsetY: 23 });
  vi.advanceTimersByTime(50);
  a.chart.dispatchAction.mockClear();
  a.current.update({ ...a.data, series: { ...a.data.series } }, a.text);
  expect(a.chart.dispatchAction).toHaveBeenLastCalledWith({ type: "showTip", x: 17, y: 23 });
  const b = fixture({ compact: true });
  b.chart.zr.get("mousemove")({ offsetX: 2, offsetY: 3 });
  a.chart.dispatchAction.mockClear();
  a.current.update({ ...a.data, series: { ...a.data.series } }, a.text);
  expect(a.chart.dispatchAction).not.toHaveBeenCalled();
  b.chart.zr.get("globalout")();
  b.chart.dispatchAction.mockClear();
  b.current.update({ ...b.data, series: { ...b.data.series } }, b.text);
  expect(b.chart.dispatchAction).not.toHaveBeenCalled();
});

const DAY = 86400000;
function candle(i: number) {
  return {
    openTimeMillis: i * DAY,
    closeTimeMillis: (i + 1) * DAY,
    open: d(100 + i),
    high: d(102 + i),
    low: d(98 + i),
    close: d(101 + i),
    volume: d(1000),
    turnover: d(10000),
  };
}
/** 下标 from..to（不含 to）的日 K；负下标是往前翻出来的更早历史。 */
function candles(from: number, to: number): StockChartInput["series"] {
  return {
    kind: "candlesticks",
    candles: Array.from({ length: to - from }, (_, i) => candle(from + i)),
  };
}
function key(value: string, init: KeyboardEventInit = {}) {
  return new KeyboardEvent("keydown", {
    key: value,
    cancelable: true,
    ...init,
  });
}
function actions(chart: any, type: string) {
  return chart.dispatchAction.mock.calls
    .map(([action]: any[]) => action)
    .filter((action: any) => action.type === type && !action.currTrigger);
}

it("窗口左边剩不到一屏就发 reachStart；缩放过之后只在 datazoom 时检查", () => {
  const a = fixture();
  // recent60 落在 80 根上是 20..79：左边只剩 20 根，不足一屏。
  expect(a.onReachStart).toHaveBeenCalledOnce();
  a.onReachStart.mockClear();
  a.chart.handlers.get("datazoom")({ start: 80, end: 100 });
  expect(a.onReachStart).not.toHaveBeenCalled();
  a.chart.handlers.get("datazoom")({ start: 10, end: 30 });
  expect(a.onReachStart).toHaveBeenCalledOnce();
  a.onReachStart.mockClear();
  a.current.update({ ...a.data, series: candles(0, 81) }, a.text);
  expect(a.onReachStart).not.toHaveBeenCalled();
  // 六宫格的范围真正裁轴，不翻页。
  expect(fixture({ gridNavigation: true }).onReachStart).not.toHaveBeenCalled();
});

it("candleInitialCount 取代 candleRange 定初始窗口，窗口够宽时不翻页", () => {
  const a = fixture({ candleInitialCount: 10, candleRange: "all" });
  expect(a.chart.setOption.mock.lastCall[0].dataZoom).toMatchObject({
    startValue: 70,
    endValue: 79,
    throttle: 0,
  });
  expect(a.onReachStart).not.toHaveBeenCalled();
});

it("往前补 K 线时窗口按根数平移并交回调用方，回声不重绘；追加尾部不动窗口", () => {
  const a = fixture();
  a.chart.handlers.get("datazoom")({ start: 50, end: 100 });
  const expected = shiftCandleZoomRange({ start: 50, end: 100 }, 80, 100, 20);
  const prepended = { ...a.data, series: candles(-20, 80) };
  a.current.update(prepended, a.text);
  expect(a.chart.setOption.mock.lastCall[0].dataZoom).toMatchObject(expected);
  expect(a.onZoom).toHaveBeenLastCalledWith(expected);
  const shifted = a.onZoom.mock.lastCall![0]!;
  const calls = a.chart.setOption.mock.calls.length;
  a.current.update({ ...prepended, candleZoomRange: shifted }, a.text);
  expect(a.chart.setOption).toHaveBeenCalledTimes(calls);
  a.current.update(
    { ...prepended, candleZoomRange: shifted, series: candles(-20, 81) },
    a.text,
  );
  expect(a.chart.setOption.mock.lastCall[0].dataZoom).toMatchObject(shifted);
  expect(a.onZoom).toHaveBeenCalledTimes(2);
});

it("按着鼠标时重绘按下标合并、拖动不断，松手后补一次整体重绘", () => {
  const a = fixture();
  a.el.dispatchEvent(new MouseEvent("mousedown"));
  a.current.update({ ...a.data, series: candles(0, 81) }, a.text);
  expect(a.chart.setOption.mock.lastCall[1]).toEqual({
    notMerge: false,
    lazyUpdate: false,
  });
  // 系列种类变了不能合并，否则旧系列留在图上。
  const merged = a.chart.setOption.mock.calls.length;
  a.current.update({ ...a.data, indicatorData: null }, a.text);
  expect(a.chart.setOption.mock.lastCall[1].notMerge).toBe(true);
  window.dispatchEvent(new MouseEvent("mouseup"));
  expect(a.chart.setOption.mock.lastCall[1].notMerge).toBe(true);
  expect(a.chart.setOption.mock.calls.length).toBe(merged + 2);
  // 按着期间没有合并过，松手不多画一次。
  a.el.dispatchEvent(new MouseEvent("mousedown"));
  const calls = a.chart.setOption.mock.calls.length;
  window.dispatchEvent(new MouseEvent("mouseup"));
  expect(a.chart.setOption).toHaveBeenCalledTimes(calls);
});

it("键盘：↑ 放大走 dataZoom 动作；←/→ 移十字光标，重绘和补页后仍落在同一根", () => {
  const a = fixture();
  const up = key("ArrowUp");
  a.current.keydown(up);
  expect(up.defaultPrevented).toBe(true);
  // 没有光标时固定视野右端：60 根的 0.8 倍是 48 根，窗口 32..79。
  expect(actions(a.chart, "dataZoom")).toEqual([
    { type: "dataZoom", start: (32 / 79) * 100, end: 100 },
  ]);
  a.current.keydown(key("ArrowRight"));
  expect(actions(a.chart, "updateAxisPointer").at(-1)).toEqual({
    type: "updateAxisPointer",
    x: 790,
    y: 180,
  });
  a.current.keydown(key("ArrowLeft"));
  expect(actions(a.chart, "updateAxisPointer").at(-1)).toMatchObject({
    x: 780,
    y: 179,
  });
  a.current.update({ ...a.data, series: candles(-20, 80) }, a.text);
  expect(actions(a.chart, "updateAxisPointer").at(-1)).toMatchObject({
    x: 980,
    y: 179,
  });
  // 鼠标一动，十字光标交还给指针，重绘不再补画。
  a.chart.zr.get("mousemove")({ offsetX: 1, offsetY: 1 });
  const count = actions(a.chart, "updateAxisPointer").length;
  a.current.update({ ...a.data, series: candles(-20, 81) }, a.text);
  expect(actions(a.chart, "updateAxisPointer")).toHaveLength(count);
});

it("键盘：Esc 只在有光标时收键；带修饰键与未启用键盘的图不响应", () => {
  const a = fixture();
  const idle = key("Escape");
  a.current.keydown(idle);
  expect(idle.defaultPrevented).toBe(false);
  a.current.keydown(key("ArrowRight"));
  a.chart.handlers.get("updateAxisPointer")({
    axesInfo: [{ axisDim: "x", value: 79 }],
  });
  const esc = key("Escape");
  a.current.keydown(esc);
  expect(esc.defaultPrevented).toBe(true);
  expect(a.chart.dispatchAction).toHaveBeenLastCalledWith({
    type: "updateAxisPointer",
    currTrigger: "leave",
  });
  a.chart.dispatchAction.mockClear();
  const combo = key("ArrowUp", { metaKey: true });
  a.current.keydown(combo);
  expect(combo.defaultPrevented).toBe(false);
  expect(a.chart.dispatchAction).not.toHaveBeenCalled();
  for (const extra of [
    { gridNavigation: true },
    { interactive: false },
    { compact: true },
  ]) {
    const event = key("ArrowUp");
    fixture(extra).current.keydown(event);
    expect(event.defaultPrevented).toBe(false);
  }
});

it("外部事件标记：落到包含其时间的那根，同根标签去重，分钟周期不画", () => {
  const mark = (timeMillis: number, label: string) => ({
    timeMillis,
    label,
    title: `title-${label}`,
    rows: [["name", "value"]] as const,
  });
  const candleMarks = [
    mark(5 * DAY + 1, "D"),
    mark(6 * DAY, "D"),
    mark(10 * DAY, "S"),
    mark(1000 * DAY, "F"),
  ];
  const series = (chart: any) =>
    chart.setOption.mock.lastCall[0].series.find(
      (item: any) => item.id === CANDLE_MARK_SERIES_ID,
    );
  const a = fixture({ candleMarks });
  expect(series(a.chart).data).toEqual([
    { value: [5, 107], label: { formatter: "D" } },
    { value: [9, 111], label: { formatter: "S" } },
  ]);
  expect(series(a.chart).symbolSize).toBe(14);
  expect(
    series(fixture({ candleMarks, candleInterval: "5m" }).chart),
  ).toBeUndefined();
  // 标记晚到只重绘，不清十字线。
  const b = fixture();
  b.chart.handlers.get("updateAxisPointer")({
    axesInfo: [{ axisDim: "x", value: 3 }],
  });
  const header = b.current.view().detailHeader;
  b.current.update({ ...b.data, candleMarks }, b.text);
  expect(series(b.chart).data).toHaveLength(2);
  expect(b.current.view().detailHeader).toEqual(header);
});

it("标记浮层：悬停打开并按半边翻转，离开 200ms 收起，移入浮层保持打开", () => {
  vi.useFakeTimers();
  const candleMarks = [
    { timeMillis: 5 * DAY + 1, label: "D", title: "除息", rows: [] },
  ];
  const a = fixture({ candleMarks });
  const over = a.chart.handlers.get("mouseover");
  over({ seriesId: "other", dataIndex: 0, event: { offsetX: 1, offsetY: 1 } });
  expect(a.onMarkPopover).not.toHaveBeenCalled();
  over({
    seriesId: CANDLE_MARK_SERIES_ID,
    dataIndex: 0,
    event: { offsetX: 600, offsetY: 10 },
  });
  expect(a.onMarkPopover).toHaveBeenLastCalledWith(
    expect.objectContaining({ flipX: true, flipY: false, marks: candleMarks }),
  );
  a.chart.handlers.get("mouseout")({ seriesId: CANDLE_MARK_SERIES_ID });
  vi.advanceTimersByTime(199);
  a.current.keepMarkPopover();
  vi.advanceTimersByTime(500);
  expect(a.onMarkPopover).toHaveBeenCalledOnce();
  a.current.scheduleMarkHide();
  vi.advanceTimersByTime(200);
  expect(a.onMarkPopover).toHaveBeenLastCalledWith(null);
  // 已收起后离开图不再通知；销毁时撤掉在途的计时器。
  a.chart.zr.get("globalout")();
  vi.runAllTimers();
  expect(a.onMarkPopover).toHaveBeenCalledTimes(2);
  over({
    seriesId: CANDLE_MARK_SERIES_ID,
    dataIndex: 0,
    event: { offsetX: 1, offsetY: 1 },
  });
  a.chart.handlers.get("mouseout")({ seriesId: CANDLE_MARK_SERIES_ID });
  a.current.dispose();
  const count = a.onMarkPopover.mock.calls.length;
  vi.runAllTimers();
  expect(a.onMarkPopover).toHaveBeenCalledTimes(count);
});

it("双击：网格内发十字线那根；刚拖动过、网格外与紧凑图不发", () => {
  const a = fixture();
  const dbl = a.chart.zr.get("dblclick");
  const at = { offsetX: 30, offsetY: 30 };
  dbl(at);
  expect(a.onCandleDblclick).not.toHaveBeenCalled(); // 没有十字线。
  a.chart.handlers.get("updateAxisPointer")({
    axesInfo: [{ axisDim: "x", value: 3 }],
  });
  dbl(at);
  expect(a.onCandleDblclick.mock.lastCall![0].closeTimeMillis).toBe(4 * DAY);
  a.onCandleDblclick.mockClear();
  a.chart.containPixel.mockReturnValue(false);
  dbl(at);
  expect(a.onCandleDblclick).not.toHaveBeenCalled();
  a.chart.containPixel.mockReturnValue(true);
  a.chart.zr.get("mousedown")({ offsetX: 0, offsetY: 0 });
  a.chart.zr.get("mouseup")({ offsetX: 5, offsetY: 0 });
  dbl(at);
  expect(a.onCandleDblclick).not.toHaveBeenCalled();
  const b = fixture({ compact: true });
  b.chart.handlers.get("updateAxisPointer")({
    axesInfo: [{ axisDim: "x", value: 3 }],
  });
  b.chart.zr.get("dblclick")(at);
  expect(b.onCandleDblclick).not.toHaveBeenCalled();
});

it("再点当前范围清掉缩放窗口；没缩放过时什么也不做", () => {
  const a = fixture();
  const calls = a.chart.setOption.mock.calls.length;
  a.current.selectRange("recent60");
  expect(a.chart.setOption).toHaveBeenCalledTimes(calls);
  expect(a.onZoom).not.toHaveBeenCalled();
  a.chart.handlers.get("datazoom")({ start: 20, end: 60 });
  a.current.selectRange("recent60");
  expect(a.chart.setOption.mock.lastCall[0].dataZoom).toMatchObject({
    startValue: 20,
    endValue: 79,
  });
  expect(a.onZoom).toHaveBeenLastCalledWith(null);
  expect(a.onRange).not.toHaveBeenCalled();
});

async function mountChart(extra: Partial<StockChartProps> = {}) {
  const messages = createMessages("zh-CN"),
    host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (props: Partial<StockChartProps>) =>
    root.render(
      h(
        CoreMessagesProvider,
        { messages },
        h(
          TooltipProvider,
          null,
          h(StockChart, { ...input(), ...props } as StockChartProps),
        ),
      ),
    );
  await act(() => render(extra));
  cleanups.push(() => {
    root.unmount();
    messages.dispose();
  });
  return {
    render: (props: Partial<StockChartProps>) => act(() => render(props)),
    host,
    chart: f.charts.at(-1)!,
    shell: host.querySelector<HTMLElement>(".stock-chart-shell")!,
  };
}

it("可缩放详情 K 线外壳可聚焦并声明快捷键，六宫格与分时图没有", async () => {
  const a = await mountChart();
  expect(a.shell.tabIndex).toBe(0);
  expect(a.shell.getAttribute("aria-keyshortcuts")).toBe(
    "ArrowUp ArrowDown ArrowLeft ArrowRight Escape",
  );
  expect(a.shell.getAttribute("aria-label")).toContain("sample。获得焦点后");
  expect(a.shell.className).toContain("focus-visible:soft-ring-active");
  a.shell.dispatchEvent(key("ArrowUp", { bubbles: true }));
  expect(actions(a.chart, "dataZoom")).toHaveLength(1);
  await a.render({ gridNavigation: true });
  expect(a.shell.hasAttribute("tabindex")).toBe(false);
  expect(a.shell.getAttribute("aria-label")).toBe("sample");
  expect(a.shell.hasAttribute("aria-keyshortcuts")).toBe(false);
  await a.render({
    series: {
      kind: "intraday",
      points: [{ timeMillis: DAY, price: d(1), turnover: d(1), volume: d(1) }],
    },
  });
  expect(a.shell.hasAttribute("tabindex")).toBe(false);
});

it("说明弹窗里的按键不穿过 Portal 驱动背后的图表", async () => {
  const a = await mountChart();
  const help = a.shell.querySelector<HTMLElement>(
    '[data-chart-header="main"] button',
  )!;
  await act(async () => help.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(a.shell.contains(dialog)).toBe(false);
  a.chart.dispatchAction.mockClear();
  await act(async () => {
    dialog.dispatchEvent(key("ArrowUp", { bubbles: true }));
  });
  expect(actions(a.chart, "dataZoom")).toHaveLength(0);
});

it("candleRangeMenu 关掉范围菜单与头部留白；翻页中左缘转圈不挡拖动", async () => {
  const a = await mountChart();
  const trigger = () =>
    a.shell.querySelector('.absolute.right-0.top-0 [aria-haspopup="menu"]');
  const header = () =>
    a.shell.querySelector('[data-chart-header="main"]')!.className;
  expect(trigger()).not.toBeNull();
  expect(header()).toContain("pr-6");
  await a.render({ candleRangeMenu: false });
  expect(trigger()).toBeNull();
  expect(header()).not.toContain("pr-6");
  expect(a.shell.getAttribute("role")).toBe("group");
  expect(
    a.shell.querySelector('.pointer-events-none[role="status"]'),
  ).toBeNull();
  await a.render({ loadingEarlierCandles: true });
  const status = a.shell.querySelector<HTMLElement>(
    '.pointer-events-none[role="status"]',
  )!;
  expect(status.textContent).toBe("正在加载更早的 K 线…");
  expect(status.className).toContain("top-1/2");
  expect(status.style.left).toBe("4px");
  await a.render({ loadingEarlierCandles: true, gridNavigation: true });
  expect(
    a.shell.querySelector('.pointer-events-none[role="status"]'),
  ).toBeNull();
});

it("reachStart 与双击经最新回调送出；标记浮层渲染事件并能打开链接", async () => {
  const stale = vi.fn(),
    onReachStart = vi.fn(),
    onCandleDblclick = vi.fn(),
    open = vi.fn();
  const candleMarks = [
    {
      timeMillis: 5 * DAY + 1,
      label: "D",
      title: "除权除息",
      rows: [["方案", "10派5元"]] as const,
      link: { label: "打开", open },
    },
  ];
  const a = await mountChart({ onReachStart: stale, candleMarks });
  expect(stale).toHaveBeenCalled();
  await a.render({ onReachStart, onCandleDblclick, candleMarks });
  // 上一次渲染换了序列引用，没缩放过时重绘也会检查一次。
  expect(onReachStart).toHaveBeenCalledOnce();
  expect(stale).toHaveBeenCalledOnce();
  onReachStart.mockClear();
  await act(async () => {
    a.chart.handlers.get("datazoom")({ start: 10, end: 30 });
    a.chart.handlers.get("updateAxisPointer")({
      axesInfo: [{ axisDim: "x", value: 3 }],
    });
    a.chart.zr.get("dblclick")({ offsetX: 1, offsetY: 1 });
  });
  expect(onReachStart).toHaveBeenCalledOnce();
  expect(onCandleDblclick.mock.lastCall![0].closeTimeMillis).toBe(4 * DAY);
  await act(async () => {
    a.chart.handlers.get("mouseover")({
      seriesId: CANDLE_MARK_SERIES_ID,
      dataIndex: 0,
      event: { offsetX: 600, offsetY: 300 },
    });
  });
  const popover = a.shell.querySelector<HTMLElement>('[role="tooltip"]')!;
  expect(popover.className).toContain("stock-chart-mark-popover");
  expect(popover.className).toContain("-translate-x-full");
  expect(popover.className).toContain("-translate-y-full");
  expect(popover.style.left).toBe("590px");
  expect(popover.style.top).toBe("310px");
  expect(popover.querySelector(".stock-tooltip__title")!.textContent).toBe(
    "1970/01/07",
  );
  expect(popover.textContent).toContain("除权除息");
  expect(popover.textContent).toContain("10派5元");
  await act(async () => popover.querySelector("button")!.click());
  expect(open).toHaveBeenCalledOnce();
  expect(a.shell.querySelector('[role="tooltip"]')).toBeNull();
});
it("分时副图的数据源加载中先占位转圈，加载完仍算不出值的副图才略过", () => {
  const intraday = (extra: Partial<StockChartInput>) =>
    fixture({
      indicators: [],
      intradayPanes: ["volumeRatio", "RSI"],
      series: {
        kind: "intraday",
        points: Array.from({ length: 30 }, (_, i) => ({
          timeMillis: 1_780_000_000_000 + i * 60_000,
          price: d(10 + i / 10),
          turnover: d(100),
          volume: d(10),
        })),
      },
      ...extra,
    });
  const panes = (a: ReturnType<typeof fixture>) =>
    a.view.mock.lastCall![0].detailPaneHeaders.map(
      (pane: { key: string; loading: boolean }) => [pane.key, pane.loading],
    );
  const loading = intraday({
    intradayVolumeBaseLoading: true,
    intradayIndicatorCandlesLoading: true,
  });
  expect(panes(loading)).toEqual([
    ["volumeRatio", true],
    ["RSI", true],
  ]);
  const option = loading.chart.setOption.mock.lastCall[0];
  // 主图、成交量与两个副图网格都已排好，数据到达只补线，不改版面。
  expect(option.grid).toHaveLength(4);
  expect(panes(intraday({}))).toEqual([]);
});
