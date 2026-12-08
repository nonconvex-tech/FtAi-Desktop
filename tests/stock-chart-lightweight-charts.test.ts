// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import type { StockCandlestick } from "@ftai/market-data";
import {
  anchorShift,
  fromChartTime,
  logicalRangeToZoom,
  tailUpdateStart,
  toChartTime,
  zoomToLogicalRange,
  type ChartBar,
} from "@/components/shared/stock-chart/lightweight-charts/data";
import { createLightweightChartController } from "@/components/shared/stock-chart/lightweight-charts/controller";
import type {
  StockChartInput,
  StockChartText,
} from "@/components/shared/stock-chart/types";

interface FakeSeries {
  kind: string;
  options: Record<string, unknown>;
  paneIndex: number;
  order: number;
  data: Record<string, unknown>[];
  updates: Record<string, unknown>[];
  removed: boolean;
  setData(items: Record<string, unknown>[]): void;
  update(item: Record<string, unknown>): void;
  applyOptions(opts: Record<string, unknown>): void;
  setSeriesOrder(order: number): void;
  seriesOrder(): number;
  priceToCoordinate(): number | null;
}

interface FakeChartState {
  panes: FakeSeries[][];
  allSeries: FakeSeries[];
  removedSeries: FakeSeries[];
  visibleRange: { from: number; to: number } | null;
  scrollPos: number;
  scrollCalls: { position: number; animated: boolean }[];
  timeScaleWidth: number;
  rangeListeners: ((range: { from: number; to: number } | null) => void)[];
}

let latestChart: FakeChartState | null = null;

vi.mock("lightweight-charts", () => {
  const createChart = () => {
    const state: FakeChartState = {
      panes: [[]],
      allSeries: [],
      removedSeries: [],
      visibleRange: null,
      scrollPos: 0,
      scrollCalls: [],
      timeScaleWidth: 800,
      rangeListeners: [],
    };
    latestChart = state;

    const ensurePane = (index: number) => {
      while (state.panes.length <= index) state.panes.push([]);
      return state.panes[index]!;
    };

    const reindexPane = (pane: FakeSeries[]) => {
      pane.forEach((item, idx) => {
        item.order = idx;
      });
    };

    return {
      addSeries(type: { kind: string }, options: Record<string, unknown>, paneIndex = 0) {
        const pane = ensurePane(paneIndex);
        const series: FakeSeries = {
          kind: type.kind,
          options: { ...options },
          paneIndex,
          order: pane.length,
          data: [],
          updates: [],
          removed: false,
          setData(items) {
            series.data = items.slice();
          },
          update(item) {
            series.updates.push(item);
            const idx = series.data.findIndex((existing) => existing.time === item.time);
            if (idx >= 0) series.data[idx] = item;
            else series.data.push(item);
          },
          applyOptions(next) {
            Object.assign(series.options, next);
          },
          setSeriesOrder(order) {
            const list = state.panes[series.paneIndex];
            if (!list) return;
            const current = list.indexOf(series);
            if (current < 0) return;
            list.splice(current, 1);
            const target = Math.max(0, Math.min(order, list.length));
            list.splice(target, 0, series);
            reindexPane(list);
          },
          seriesOrder() {
            return series.order;
          },
          priceToCoordinate() {
            return null;
          },
        };
        pane.push(series);
        state.allSeries.push(series);
        return series;
      },
      removeSeries(series: FakeSeries) {
        series.removed = true;
        state.removedSeries.push(series);
        const pane = state.panes[series.paneIndex];
        if (pane) {
          const idx = pane.indexOf(series);
          if (idx >= 0) pane.splice(idx, 1);
          reindexPane(pane);
        }
      },
      panes() {
        return state.panes.map(() => ({
          setStretchFactor: vi.fn(),
          getHTMLElement: () => null,
        }));
      },
      priceScale() {
        return {
          applyOptions: vi.fn(),
          options: () => ({ autoScale: true }),
          width: () => 56,
        };
      },
      timeScale() {
        return {
          width: () => state.timeScaleWidth,
          options: () => ({ barSpacing: 10 }),
          applyOptions: vi.fn(),
          fitContent: vi.fn(),
          getVisibleLogicalRange: () => state.visibleRange,
          setVisibleLogicalRange: (range: { from: number; to: number }) => {
            state.visibleRange = range;
          },
          scrollPosition: () => state.scrollPos,
          scrollToPosition: (position: number, animated: boolean) => {
            state.scrollCalls.push({ position, animated });
          },
          subscribeVisibleLogicalRangeChange: (
            cb: (range: { from: number; to: number } | null) => void,
          ) => {
            state.rangeListeners.push(cb);
          },
        };
      },
      applyOptions: vi.fn(),
      subscribeCrosshairMove: vi.fn(),
      subscribeDblClick: vi.fn(),
      takeScreenshot: () => null,
      remove: vi.fn(),
    };
  };

  return {
    createChart,
    createSeriesMarkers: () => ({
      setMarkers: vi.fn(),
      detach: vi.fn(),
    }),
    CandlestickSeries: { kind: "candlestick" },
    BarSeries: { kind: "bar" },
    LineSeries: { kind: "line" },
    AreaSeries: { kind: "area" },
    BaselineSeries: { kind: "baseline" },
    HistogramSeries: { kind: "histogram" },
    LineStyle: { Dotted: 1, LargeDashed: 2 },
    CrosshairMode: { Normal: 0 },
    PriceScaleMode: { Normal: 0, Logarithmic: 1, Percentage: 2 },
    TickMarkType: { Year: 0, Month: 1, DayOfMonth: 2, Time: 3 },
  };
});

const bar = (time: number, close = 10): ChartBar => ({
  time,
  open: 10,
  high: 11,
  low: 9,
  close,
  volume: 100,
});

function makeCandles(
  count: number,
  {
    startDay = 1,
    baseClose = 10,
    stepClose = 1,
    baseVolume = 1000,
    stepDay = 1,
  }: {
    startDay?: number;
    baseClose?: number;
    stepClose?: number;
    baseVolume?: number;
    stepDay?: number;
  } = {},
): StockCandlestick[] {
  const dayMs = 86_400_000;
  const origin = Date.UTC(2026, 0, 1, 7, 0);
  return Array.from({ length: count }, (_, idx) => {
    const closeTimeMillis = origin + (startDay + idx * stepDay) * dayMs;
    const close = baseClose + idx * stepClose;
    return {
      openTimeMillis: closeTimeMillis - dayMs / 2,
      closeTimeMillis,
      open: new Decimal(close - 0.5),
      high: new Decimal(close + 1),
      low: new Decimal(close - 1),
      close: new Decimal(close),
      volume: new Decimal(baseVolume + idx * 100),
      turnover: new Decimal((baseVolume + idx * 100) * close),
    };
  });
}

function makeInput(
  candles: StockCandlestick[],
  extra: Partial<StockChartInput> = {},
): StockChartInput {
  return {
    description: "测试标的日 K",
    detail: true,
    fill: true,
    volumePane: true,
    candleInterval: "1d",
    indicators: ["MA5", "VOL", "MACD"],
    series: { kind: "candlesticks", candles },
    ...extra,
  };
}

const text: StockChartText = {
  locale: "zh-CN",
  t: (key) => key,
};

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe("toChartTime", () => {
  it("把收盘时刻平移到上海时区，按 UTC 读出交易所钟点", () => {
    // 2026-12-02 15:00 上海 = 07:00 UTC
    const close = Date.UTC(2026, 11, 2, 7, 0);
    const time = toChartTime(close);
    const date = new Date(time * 1000);
    expect([date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes()]).toEqual([2, 15, 0]);
    expect(fromChartTime(time)).toBe(close);
  });
});

describe("tailUpdateStart", () => {
  const previous = [bar(1), bar(2), bar(3)];

  it("没有变化时不推送", () => {
    expect(tailUpdateStart(previous, [bar(1), bar(2), bar(3)])).toBe(3);
  });
  it("改写最后一根并追加时从最后一根推送", () => {
    expect(tailUpdateStart(previous, [bar(1), bar(2), bar(3, 12), bar(4)])).toBe(2);
  });
  it("修正已收盘的 K 线或往前补页时整体重载", () => {
    expect(tailUpdateStart(previous, [bar(1), bar(2, 12), bar(3)])).toBeNull();
    expect(tailUpdateStart(previous, [bar(0), bar(1), bar(2), bar(3)])).toBeNull();
  });
  it("首次装数据时整体重载", () => {
    expect(tailUpdateStart([], [bar(1)])).toBeNull();
  });
});

describe("anchorShift", () => {
  it("往前补页后视窗平移补进来的根数", () => {
    expect(anchorShift([3, 4, 5, 6], [1, 2, 3, 4, 5, 6], 1.4)).toBe(2);
  });
  it("左缘那根没了时取右边第一根仍在的", () => {
    expect(anchorShift([3, 4, 5, 6], [5, 6], 1)).toBe(-2);
  });
  it("一根都没留下时返回 null", () => {
    expect(anchorShift([3, 4], [7, 8], 0)).toBeNull();
  });
});

describe("缩放区间", () => {
  it("逻辑区间与百分比互相换算，越界时截到轴内", () => {
    expect(logicalRangeToZoom({ from: -3, to: 50 }, 101)).toEqual({ start: 0, end: 50 });
    expect(logicalRangeToZoom({ from: 90, to: 120 }, 101)).toEqual({ start: 90, end: 100 });
    expect(zoomToLogicalRange({ start: 25, end: 75 }, 101)).toEqual({ from: 25, to: 75 });
  });
  it("不足两根时没有缩放区间", () => {
    expect(logicalRangeToZoom({ from: 0, to: 1 }, 1)).toBeNull();
  });
});

describe("createLightweightChartController", () => {
  let originalResizeObserver: typeof globalThis.ResizeObserver;
  let originalRaf: typeof globalThis.requestAnimationFrame;
  let originalCancelRaf: typeof globalThis.cancelAnimationFrame;

  beforeEach(() => {
    vi.useFakeTimers();
    latestChart = null;
    originalResizeObserver = globalThis.ResizeObserver;
    originalRaf = globalThis.requestAnimationFrame;
    originalCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0) as unknown as number) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) =>
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>)) as typeof cancelAnimationFrame;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.ResizeObserver = originalResizeObserver;
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
  });

  async function mountController(
    initial: StockChartInput,
    ports: {
      onReachStart?: () => void;
      onZoom?: (zoom: { start: number; end: number } | null) => void;
    } = {},
  ) {
    const container = document.createElement("div");
    const controller = createLightweightChartController(initial, text, {
      onView: vi.fn(),
      onReachStart: ports.onReachStart,
      onZoom: ports.onZoom,
    });
    controller.mount(container);
    await vi.dynamicImportSettled();
    await flushMicrotasks();
    vi.advanceTimersByTime(10);
    expect(latestChart).not.toBeNull();
    return { controller, chart: latestChart! };
  }

  function activeSeries(chart: FakeChartState) {
    return chart.allSeries.filter((item) => !item.removed);
  }

  it("盘中推送、往前翻页、切换周期与切换标的均更新叠加指标、成交量与副图", async () => {
    const initialCandles = makeCandles(35, { startDay: 20, baseClose: 10, stepClose: 1, baseVolume: 1000 });
    const initialInput = makeInput(initialCandles, { indicators: ["MA5", "VOL", "MACD"] });
    const { controller, chart } = await mountController(initialInput);

    // 0 号窗格：[主图, MA5, VOL柱, VOL-MA5, VOL-MA10, VOL-MA20]；1 号窗格：[MACD diff/dea/hist]
    const getSeries = () => {
      const pane0 = chart.panes[0]!;
      const pane1 = chart.panes[1]!;
      return {
        ma5: pane0[1]!,
        vol: pane0[2]!,
        macdDif: pane1[0]!,
      };
    };

    const initialLastMa5 = getSeries().ma5.data.at(-1)?.value as number;
    const initialLastVol = getSeries().vol.data.at(-1)?.value as number;
    const initialLastDif = getSeries().macdDif.data.at(-1)?.value as number;
    expect(initialLastMa5).toBeCloseTo(42, 6);
    expect(initialLastVol).toBe(4400);
    expect(Number.isFinite(initialLastDif)).toBe(true);

    // 1. 盘中改写最后一根并追加新 K 线（增量 tailUpdateStart 路径）
    const liveCandles = initialCandles.slice();
    const last = liveCandles.at(-1)!;
    liveCandles[liveCandles.length - 1] = {
      ...last,
      close: new Decimal(100),
      high: new Decimal(102),
      volume: new Decimal(9999),
      turnover: new Decimal(999900),
    };
    const appended = makeCandles(1, { startDay: 55, baseClose: 120, baseVolume: 8888 })[0]!;
    liveCandles.push(appended);

    controller.update(makeInput(liveCandles, { indicators: initialInput.indicators }), text);
    // 最后 5 根收盘：[41, 42, 43, 100, 120] -> MA5 = 69.2
    expect(getSeries().ma5.data.at(-1)?.value).toBeCloseTo(69.2, 6);
    expect(getSeries().vol.data.at(-1)?.value).toBe(8888);
    expect(getSeries().vol.data.at(-2)?.value).toBe(9999);
    expect(getSeries().macdDif.data.at(-1)?.value).not.toBe(initialLastDif);

    // 2. 往前翻页补入更早的 K 线（全量重载路径）
    const earlierCandles = makeCandles(15, { startDay: 1, baseClose: 5, stepClose: 0.2, baseVolume: 500 });
    const pagedCandles = [...earlierCandles, ...liveCandles];
    controller.update(makeInput(pagedCandles, { indicators: initialInput.indicators }), text);
    expect(getSeries().ma5.data).toHaveLength(pagedCandles.length);
    expect(getSeries().vol.data[0]?.value).toBe(500);
    expect(getSeries().ma5.data.at(-1)?.value).toBeCloseTo(69.2, 6);

    // 3. 切换周期（intervalChanged 路径）
    const weeklyCandles = makeCandles(35, {
      startDay: 1,
      stepDay: 7,
      baseClose: 200,
      stepClose: 2,
      baseVolume: 50000,
    });
    controller.update(
      makeInput(weeklyCandles, {
        candleInterval: "1w",
        indicators: initialInput.indicators,
      }),
      text,
    );
    // 最后 5 根收盘：[260, 262, 264, 266, 268] -> MA5 = 264
    expect(getSeries().ma5.data).toHaveLength(35);
    expect(getSeries().ma5.data.at(-1)?.value).toBeCloseTo(264, 6);
    expect(getSeries().vol.data[0]?.value).toBe(50000);
    expect(getSeries().macdDif.data).toHaveLength(35);

    // 4. 切换标的（series 整体替换，indicators 引用不变）
    const otherSymbolCandles = makeCandles(30, {
      startDay: 5,
      baseClose: 500,
      stepClose: 10,
      baseVolume: 7777,
    });
    controller.update(
      makeInput(otherSymbolCandles, {
        candleInterval: "1w",
        description: "另一只标的周 K",
        indicators: initialInput.indicators,
      }),
      text,
    );
    // 最后 5 根收盘：[750, 760, 770, 780, 790] -> MA5 = 770
    expect(getSeries().ma5.data).toHaveLength(30);
    expect(getSeries().ma5.data.at(-1)?.value).toBeCloseTo(770, 6);
    expect(getSeries().vol.data[0]?.value).toBe(7777);

    controller.dispose();
  });

  it("翻页跨过均线预热根数阈值时自动补建缺失的指标系列", async () => {
    const shortCandles = makeCandles(10, { startDay: 30, baseClose: 20, stepClose: 1 });
    const sharedIndicators = ["MA5", "MA20"] as const;
    const { controller, chart } = await mountController(
      makeInput(shortCandles, { indicators: sharedIndicators }),
    );
    // 10 根 K 线不够 MA20 窗口，0 号窗格只有主图 + MA5
    expect(chart.panes[0]).toHaveLength(2);

    const longerCandles = [
      ...makeCandles(15, { startDay: 1, baseClose: 5, stepClose: 1 }),
      ...shortCandles,
    ];
    controller.update(makeInput(longerCandles, { indicators: sharedIndicators }), text);
    // 25 根 K 线满足 MA20，应重建出主图 + MA5 + MA20
    expect(chart.panes[0]).toHaveLength(3);
    expect(chart.panes[0]![2]!.data.at(-1)?.value).toBeTypeOf("number");
    controller.dispose();
  });

  it("切换主图画法后主图仍排在 0 号窗格最底层，不遮挡叠加指标", async () => {
    const candles = makeCandles(20);
    const { controller, chart } = await mountController(
      makeInput(candles, { indicators: ["MA5", "VOL"], chartStyle: "candles" }),
    );
    expect(chart.panes[0]![0]!.kind).toBe("candlestick");

    controller.update(
      makeInput(candles, { indicators: ["MA5", "VOL"], chartStyle: "area" }),
      text,
    );
    expect(chart.panes[0]![0]!.kind).toBe("area");
    expect(chart.panes[0]![0]!.seriesOrder()).toBe(0);
    expect(activeSeries(chart).some((series) => series.kind === "candlestick")).toBe(false);
    controller.dispose();
  });

  it("已有 K 线铺不满图宽时 visibleRangeChange 不跳过 onReachStart 与 onZoom", async () => {
    const onReachStart = vi.fn();
    const onZoom = vi.fn();
    const candles = makeCandles(10);
    const { controller, chart } = await mountController(
      makeInput(candles, { indicators: [] }),
      { onReachStart, onZoom },
    );

    // 10 根 K 线，图宽 800px，fixLeftEdge 把左缘固定在 -0.5、右侧多出 70 根空白
    chart.scrollCalls.length = 0;
    chart.scrollPos = 70;
    chart.visibleRange = { from: -0.5, to: 79.5 };
    for (const listener of chart.rangeListeners) listener(chart.visibleRange);

    expect(chart.scrollCalls).toHaveLength(0);
    expect(onReachStart).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(200);
    expect(onZoom).toHaveBeenCalledTimes(1);

    // 相反，当 K 线填满图宽且第一根已滚出左缘（range.from > 0）时，超出右缘 8px 仍需夹回
    const manyCandles = makeCandles(100);
    controller.update(makeInput(manyCandles, { indicators: [] }), text);
    vi.advanceTimersByTime(10);
    onZoom.mockClear();
    chart.scrollCalls.length = 0;
    chart.scrollPos = 12;
    chart.visibleRange = { from: 40, to: 112 };
    for (const listener of chart.rangeListeners) listener(chart.visibleRange);

    expect(chart.scrollCalls).toHaveLength(1);
    expect(chart.scrollCalls[0]!.position).toBeCloseTo(8 * 72 / 800, 6);
    vi.advanceTimersByTime(200);
    expect(onZoom).not.toHaveBeenCalled();

    controller.dispose();
  });
});
