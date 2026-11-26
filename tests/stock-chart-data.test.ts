import { expect, test } from "vitest";
import Decimal from "decimal.js";
import * as echarts from "echarts";
import {
  candleRangeCutoff,
  isCandleInRange,
  candleRangeIndices,
  candleZoomWindow,
  shiftCandleZoomRange,
  recentCandleIndices,
  candleChartKeyStep,
  assignCandleMarks,
  STOCK_CANDLE_RANGES,
  buildCandlestickAxisLabels,
  buildCandlestickChartData,
  buildIntradayChartData,
  intradayAxisRange,
  intradayFrameTimeTicks,
  candlestickAxisTickIndices,
  buildIntradayFrame,
  axisSplitNumberForHeight,
  buildLinearAxisTicks,
  buildRsiAxisTicks,
  buildSymmetricAxisTicks,
  calculateIntradayVwap,
  normalizeIntradayPoints,
  buildIntradayVolumeChartData,
  buildIntradayVolumeDirections,
  buildTwoDayChartData,
  buildMultiDayChartData,
  multiDayAxisLabelSlots,
  multiDayFrameSlotTicks,
  previousSessionClose,
  calculateSimpleMovingAverage,
  calculateExponentialMovingAverage,
  calculateRelativeChangePercent,
  calculateCandlestickAveragePrice,
  calculateCandlestickAmplitudePercent,
  isDedicatedCandlestickDetail,
  calculateTurnoverRate,
  calculateIntradayMacd,
  calculateIntradayIndicatorLines,
  alignIntradayIndicatorLines,
  calculateIntradayVolumeRatios,
  calculateStockIndicators,
  createCandlestickAxisFormatter,
  inferCandlestickAxisPeriod,
  STOCK_INDICATORS,
  STOCK_MA_INDICATORS,
  DETAIL_STOCK_MA_INDICATORS,
  DETAIL_STOCK_EMA_INDICATORS,
  RSI_PERIODS,
  KDJ_PERIODS,
  CANDLE_PANES,
  compressIntradayTimestamp,
  expandIntradayTimestamp,
} from "@/lib/stock-chart-data";

function indicatorCandle(
  day: number,
  minute: number,
  close: number,
  high = close + 1,
  low = close - 1,
) {
  const closeTimeMillis = Date.UTC(2026, 6, day, 1, minute);
  const closeValue = new Decimal(close);
  return {
    openTimeMillis: closeTimeMillis - 60_000,
    closeTimeMillis,
    open: closeValue,
    high: new Decimal(high),
    low: new Decimal(low),
    close: closeValue,
    turnover: new Decimal(100),
    volume: new Decimal(10),
  };
}

function indicatorPoint(candle: ReturnType<typeof indicatorCandle>) {
  return {
    timeMillis: candle.closeTimeMillis,
    price: candle.close,
    turnover: candle.turnover,
    volume: candle.volume,
  };
}

test("图表头部涨跌幅处理前值缺失与零值", () => {
  expect(calculateRelativeChangePercent(11, 10)).toBeCloseTo(10);
  expect(calculateRelativeChangePercent(9, 10)).toBeCloseTo(-10);
  expect(calculateRelativeChangePercent(10, 0)).toBeNull();
  expect(calculateRelativeChangePercent(10, null)).toBeNull();
});

test("详情 K 线均价按成交额与成交股数计算，并拒绝无效输入", () => {
  expect(calculateCandlestickAveragePrice({
    turnover: new Decimal("10000"),
    volume: new Decimal("10"),
  })?.toString()).toBe("10");
  expect(calculateCandlestickAveragePrice({
    turnover: new Decimal("10000"),
    volume: new Decimal("0"),
  })).toBeNull();
  expect(calculateCandlestickAveragePrice({
    turnover: new Decimal("NaN"),
    volume: new Decimal("10"),
  })).toBeNull();
});

test("详情 K 线振幅按最高最低价与前收计算", () => {
  expect(calculateCandlestickAmplitudePercent(120, 100, 100)).toBe(20);
  expect(calculateCandlestickAmplitudePercent(120, 100, null)).toBeNull();
  expect(calculateCandlestickAmplitudePercent(120, 100, 0)).toBeNull();
});

test("完整 K 线 header 只由双击详情页显式启用", () => {
  expect(isDedicatedCandlestickDetail(true, true, "candlesticks")).toBe(true);
  expect(isDedicatedCandlestickDetail(true, false, "candlesticks")).toBe(false);
  expect(isDedicatedCandlestickDetail(false, false, "candlesticks")).toBe(false);
  expect(isDedicatedCandlestickDetail(true, true, "intraday")).toBe(false);
});

test("K 线换手率使用流通股本并拒绝无效输入", () => {
  expect(calculateTurnoverRate(new Decimal("1"), new Decimal("400"))?.toString()).toBe("0.25");
  expect(calculateTurnoverRate(new Decimal("0"), new Decimal("400"))?.toString()).toBe("0");
  expect(calculateTurnoverRate(new Decimal("100"), null)).toBeNull();
  expect(calculateTurnoverRate(new Decimal("100"), new Decimal("0"))).toBeNull();
  expect(calculateTurnoverRate(new Decimal("100"), new Decimal("-1"))).toBeNull();
  expect(calculateTurnoverRate(new Decimal("-1"), new Decimal("400"))).toBeNull();
  expect(calculateTurnoverRate(new Decimal("100"), new Decimal("NaN"))).toBeNull();
});

test("K 线横轴同一月份只在月内居中位置显示年月", () => {
  const labels = buildCandlestickAxisLabels([
    Date.UTC(2026, 0, 2),
    Date.UTC(2026, 0, 15),
    Date.UTC(2026, 0, 30),
    Date.UTC(2026, 1, 3),
    Date.UTC(2026, 1, 15),
  ], "en-US");

  expect(labels).toEqual(["", "26-01", "", "26-02", ""]);
  expect(buildCandlestickAxisLabels([
    Date.UTC(2026, 0, 2),
    Date.UTC(2026, 0, 15),
    Date.UTC(2026, 0, 30),
  ], "zh-CN")).toEqual(["", "26-01", ""]);
});

test("详情 K 线横轴按 candle 时间间隔推断日周月粒度", () => {
  const day = (value: number) => Date.UTC(2026, 0, value);
  expect(inferCandlestickAxisPeriod([day(2), day(5), day(6)])).toBe("day");
  expect(inferCandlestickAxisPeriod([day(2), day(9), day(16)])).toBe("week");
  expect(inferCandlestickAxisPeriod([
    Date.UTC(2026, 0, 2),
    Date.UTC(2026, 1, 2),
    Date.UTC(2026, 2, 2),
  ])).toBe("month");
  expect(inferCandlestickAxisPeriod([day(2)])).toBe("day");
});

test("详情 K 线横轴 formatter 使用真实时间戳并按周期格式化", () => {
  const timestamp = Date.UTC(2026, 0, 2);
  expect(createCandlestickAxisFormatter("en-US", "day").format(timestamp)).toBe("01-02");
  expect(createCandlestickAxisFormatter("en-US", "day", true).format(timestamp)).toBe("26-01-02");
  expect(createCandlestickAxisFormatter("en-US", "week").format(timestamp)).toBe("26-01-02");
  expect(createCandlestickAxisFormatter("en-US", "month").format(timestamp)).toBe("26-01");
});

test("日 K 图表数据按 ts_millis 升序并输出 Number", () => {
  const data = buildCandlestickChartData([
    {
      openTimeMillis: 3000,
      closeTimeMillis: 4000,
      open: new Decimal("10.1"),
      high: new Decimal("12.3"),
      low: new Decimal("9.8"),
      close: new Decimal("11.2"),
      turnover: new Decimal("0"),
      volume: new Decimal("120"),
    },
    {
      openTimeMillis: 1000,
      closeTimeMillis: 2000,
      open: new Decimal("9.1"),
      high: new Decimal("10.3"),
      low: new Decimal("8.8"),
      close: new Decimal("10.2"),
      turnover: new Decimal("0"),
      volume: new Decimal("80"),
    },
  ]);

  expect(data.timestamps).toEqual([2000, 4000]);
  expect(data.values).toEqual([
    [9.1, 10.2, 8.8, 10.3],
    [10.1, 11.2, 9.8, 12.3],
  ]);
  expect(data.volumes).toEqual([80, 120]);
});

test("成交量图数据与分时价格共用排序和午休压缩坐标", () => {
  const morning = Date.UTC(2026, 6, 27, 2, 30);
  const afternoon = Date.UTC(2026, 6, 27, 5, 0);
  const data = buildIntradayVolumeChartData([
    {
      timeMillis: afternoon,
      price: new Decimal("11.2"),
      turnover: new Decimal("0"),
      volume: new Decimal("220"),
    },
    {
      timeMillis: morning,
      price: new Decimal("10.2"),
      turnover: new Decimal("0"),
      volume: new Decimal("110"),
    },
  ]);

  expect(data).toEqual([
    [morning, 110],
    [afternoon - 90 * 60 * 1000, 220],
  ]);
});

function intradayVolumePoints(prices: string[]) {
  return prices.map((price, index) => ({
    timeMillis: Date.UTC(2026, 8, 9, 1, 30 + index),
    price: new Decimal(price),
    volume: new Decimal(100 + index),
    turnover: new Decimal(0),
  }));
}

test("分时量柱按相邻价格涨跌，连续平价继承方向且不依赖全天涨跌", () => {
  const points = intradayVolumePoints(["9", "9", "9.5", "9.5", "9.5", "9.2", "9.2"]);
  expect(buildIntradayVolumeDirections(points, new Decimal(10)))
    .toEqual(["down", "down", "up", "up", "up", "down", "down"]);
  expect(buildIntradayVolumeChartData(points).map((point) => point[1]))
    .toEqual([100, 101, 102, 103, 104, 105, 106]);
});

test.each([
  ["9", "up"], ["11", "down"], ["10", "neutral"],
  [null, "neutral"], [undefined, "neutral"], ["0", "neutral"],
  ["-1", "neutral"], ["NaN", "neutral"], ["Infinity", "neutral"],
])("分时首柱处理昨收 %s，连续平价沿用 %s", (previousClose, direction) => {
  expect(buildIntradayVolumeDirections(
    intradayVolumePoints(["10", "10", "10"]),
    previousClose == null ? previousClose : new Decimal(previousClose),
  )).toEqual([direction, direction, direction]);
});

test("分时量柱从中性转向涨跌，使用 Decimal 保留微小价差", () => {
  expect(buildIntradayVolumeDirections(intradayVolumePoints([
    "10", "10", "10.000000000000000001", "10",
  ]))).toEqual(["neutral", "neutral", "up", "down"]);
  expect(buildIntradayVolumeDirections([])).toEqual([]);
});

test("乱序分时量柱与价格排序对齐，午休继续比较上午末点且不修改输入", () => {
  const points = intradayVolumePoints(["10", "11", "10.5"]);
  points[0]!.timeMillis = Date.UTC(2026, 8, 9, 3, 29);
  points[1]!.timeMillis = Date.UTC(2026, 8, 9, 3, 30);
  points[2]!.timeMillis = Date.UTC(2026, 8, 9, 5, 0);
  const unordered = [points[2]!, points[0]!, points[1]!];
  const original = [...unordered];
  expect(buildIntradayVolumeDirections(unordered, new Decimal(10)))
    .toEqual(["neutral", "up", "down"]);
  expect(buildIntradayVolumeChartData(unordered).map((point) => point[1]))
    .toEqual([100, 101, 102]);
  expect(buildIntradayVolumeChartData(unordered).map((point) => point[0]))
    .toEqual(buildIntradayChartData(unordered).map((point) => point[0]));
  expect(unordered).toEqual(original);
});

test("分时图横轴跳过午休但 tooltip 时间可还原", () => {
  const morning = Date.UTC(2026, 6, 27, 2, 30); // 10:30 Asia/Shanghai
  const afternoon = Date.UTC(2026, 6, 27, 5, 0); // 13:00 Asia/Shanghai
  const data = buildIntradayChartData([
    {
      timeMillis: afternoon,
      price: new Decimal("11.2"),
      turnover: new Decimal("0"),
      volume: new Decimal("0"),
    },
    {
      timeMillis: morning,
      price: new Decimal("10.2"),
      turnover: new Decimal("0"),
      volume: new Decimal("0"),
    },
  ]);

  expect(data).toHaveLength(2);
  expect(data[0]).toEqual([morning, 10.2]);
  expect(data[1]).toEqual([afternoon - 90 * 60 * 1000, 11.2]);
  expect(compressIntradayTimestamp(afternoon)).toBe(afternoon - 90 * 60 * 1000);
  expect(expandIntradayTimestamp(data[1][0])).toBe(afternoon);
});

test("两日图只取最新两个上海日期并压缩为等宽连续坐标", () => {
  const point = (day: number, hour: number, minute: number, price: string) => ({
    timeMillis: Date.UTC(2026, 6, day, hour - 8, minute),
    price: new Decimal(price),
    turnover: new Decimal("1000"),
    volume: new Decimal("100"),
  });
  const data = buildTwoDayChartData([
    point(28, 15, 0, "13.5"),
    point(24, 9, 30, "9.5"),
    point(27, 13, 0, "12.5"),
    point(28, 9, 30, "13"),
    point(27, 9, 30, "12"),
  ]);

  expect(data.axis).toHaveLength(482);
  expect(data.currentStartIndex).toBe(241);
  expect(data.previous[0]).toBe(12);
  expect(data.previous[120]).toBe(12.5);
  // 第一日线止于自身末点，不延伸到第二日开盘槽位。
  expect(data.previous[241]).toBeNull();
  expect(data.current[241]).toBe(13);
  expect(data.current[481]).toBe(13.5);
  expect(data.points[0]?.price.toString()).toBe("12");
  expect(data.points[241]?.price.toString()).toBe("13");
  expect(data.baseline).toBe(12.5);
});

test("两日图只有一个交易日时使用整条横轴作为当前日", () => {
  const data = buildTwoDayChartData([{
    timeMillis: Date.UTC(2026, 6, 28, 1, 30),
    price: new Decimal("13"),
    turnover: new Decimal("1000"),
    volume: new Decimal("100"),
  }]);

  expect(data.axis).toHaveLength(241);
  expect(data.currentStartIndex).toBe(0);
  expect(data.previous.every((value) => value === null)).toBe(true);
  expect(data.current[0]).toBe(13);
  expect(data.baseline).toBeNull();
});

test("多日分时按交易日槽位压缩 1–10 日", () => {
  const point = (day: number, hour: number, minute: number, price: string) => ({
    timeMillis: Date.UTC(2026, 6, day, hour - 8, minute),
    price: new Decimal(price),
    turnover: new Decimal("1000"),
    volume: new Decimal("100"),
  });
  const data = buildMultiDayChartData([
    point(24, 15, 0, "9"),
    point(27, 13, 0, "11"),
    point(28, 9, 30, "12"),
    point(28, 15, 0, "13"),
  ], 3);

  expect(data.axis).toHaveLength(723);
  expect(data.sessionStartIndices).toEqual([0, 241, 482]);
  expect(data.sessionDates).toEqual(["2026-07-24", "2026-07-27", "2026-07-28"]);
  expect(data.sessions[0]![240]).toBe(9);
  expect(data.sessions[1]![361]).toBe(11);
  expect(data.sessions[2]![482]).toBe(12);
  expect(data.sessions[2]![722]).toBe(13);
  expect(data.pointSessionIndices).toEqual([0, 1, 2, 2]);
});

test("多日分时横轴标签：每日开盘标日期，最新一日补 10:30、11:30、14:00、15:00", () => {
  expect([...multiDayAxisLabelSlots([0, 241])]).toEqual([
    [0, { session: 0 }],
    [241, { session: 1 }],
    [301, { time: "10:30" }],
    [361, { time: "11:30" }],
    [421, { time: "14:00" }],
    [481, { time: "15:00" }],
  ]);
  expect(multiDayAxisLabelSlots([0]).get(240)).toEqual({ time: "15:00" });
  expect(multiDayAxisLabelSlots([]).size).toBe(0);
});

test("多日分时竖线只标日分界与最新一日 11:30，基准取第一日之前的最近收盘", () => {
  expect(multiDayFrameSlotTicks([0, 241])).toEqual([241, 361]);
  expect(multiDayFrameSlotTicks([0, 241, 482])).toEqual([241, 482, 602]);
  expect(multiDayFrameSlotTicks([0])).toEqual([120]);
  expect(multiDayFrameSlotTicks([])).toEqual([]);

  const point = (day: number, hour: number, minute: number, price: string) => ({
    timeMillis: Date.UTC(2026, 6, day, hour - 8, minute),
    price: new Decimal(price),
    turnover: new Decimal("1000"),
    volume: new Decimal("100"),
  });
  const base = [point(23, 15, 0, "8"), point(24, 14, 55, "9"), point(24, 15, 0, "9.5"), point(27, 15, 0, "11")];
  // 第一个展示日是 27 日：取 24 日最后一点；27 日及之后的点不能被当作昨收。
  expect(previousSessionClose(base, point(27, 9, 30, "1").timeMillis)?.toString()).toBe("9.5");
  expect(previousSessionClose(base, point(23, 9, 30, "1").timeMillis)).toBeNull();
  expect(previousSessionClose([], point(27, 9, 30, "1").timeMillis)).toBeNull();
  expect(previousSessionClose(base, null)).toBeNull();
});

test("技术指标使用对齐序列，并在数据不足时跳过窗口", () => {
  expect(calculateSimpleMovingAverage([1, 2, 3, 4], 3)).toEqual([null, null, 2, 3]);

  const candles = Array.from({ length: 130 }, (_, index) => {
    const close = new Decimal(String(10 + index * 0.1));
    return {
      openTimeMillis: index + 1,
      closeTimeMillis: index + 1,
      open: close,
      high: close.plus(1),
      low: close.minus(1),
      close,
      turnover: new Decimal(0),
      volume: new Decimal(String(100 + index)),
    };
  });
  const result = calculateStockIndicators(candles, ["MA5", "MA10", "MA20", "BOLL", "RSI", "MACD"]);
  expect(STOCK_INDICATORS).toEqual(["MA5", "MA10", "MA20", "MA60", "MA120", "MA250", "BOLL", "BBI", "VOL", "RSI", "MACD"]);
  expect(result.overlays.map((line) => line.indicator)).toEqual([
    "MA5", "MA10", "MA20", "BOLL", "BOLL", "BOLL",
  ]);
  expect(result.volumeOverlays.map((line) => line.indicator)).toEqual(["MA5", "MA10", "MA20"]);
  expect(result.panes.map((pane) => pane.indicator)).toEqual(["RSI", "MACD"]);
  expect(RSI_PERIODS).toEqual([6, 12, 24]);
  expect(result.panes[0]?.lines.map((line) => line.line)).toEqual(["rsi6", "rsi12", "rsi24"]);
  expect(result.panes[0]?.lines[0]?.values[6]).not.toBeNull();
  expect(result.panes[0]?.lines[1]?.values[12]).not.toBeNull();
  expect(result.panes[0]?.lines[2]?.values[24]).not.toBeNull();
  expect(result.overlays[0].values[3]).toBeNull();
  expect(result.overlays[0].values[4]).toBeCloseTo(10.2);
  expect(result.volumeOverlays[2].values[18]).toBeNull();
  expect(result.volumeOverlays[2].values[19]).toBeCloseTo(109.5);
  expect(calculateStockIndicators(candles.slice(0, 10), ["MA20"]).overlays).toEqual([]);
  expect(calculateStockIndicators(candles.slice(0, 10), ["MA20"]).volumeOverlays.map((line) => line.indicator))
    .toEqual(["MA5", "MA10", "MA20"]);
  // EMA 首值取第一个数（与通达信、Wind 一致），一根 K 线就有 MACD，首点 DIF 为 0。
  expect(calculateStockIndicators([], ["MACD"]).panes).toEqual([]);
  expect(calculateStockIndicators(candles.slice(0, 1), ["MACD"]).panes[0]?.lines.map((line) => line.values))
    .toEqual([[0], [0], [0]]);
});

test("K 线副图支持切换到 KDJ", () => {
  const candles = Array.from({ length: 9 }, (_, index) => indicatorCandle(1, index, 10 + index));
  const result = calculateStockIndicators(candles, ["KDJ"]);

  expect(result.panes.map((pane) => pane.indicator)).toEqual(["KDJ"]);
  expect(result.panes[0]?.lines.map((line) => line.line)).toEqual(["k", "d", "j"]);
  expect(result.panes[0]?.lines.every((line) => line.values[8] !== null)).toBe(true);
});

test("K 线详情副图支持 VOL，取成交量并固定附带 MA5/10/20", () => {
  const candles = Array.from({ length: 6 }, (_, index) => indicatorCandle(1, index, 10 + index));
  const pane = calculateStockIndicators(candles, ["VOL"]).panes[0];
  const volumes = candles.map((candle) => candle.volume.toNumber());

  expect(pane?.indicator).toBe("VOL");
  expect(pane?.lines.map((line) => line.indicator)).toEqual(["VOL", "MA5", "MA10", "MA20"]);
  expect(pane?.lines[0]?.values).toEqual(volumes);
  expect(CANDLE_PANES[0]).toBe("VOL");
});

test("K 线详情副图支持成交额，并固定附带 MA5/10/20", () => {
  const candles = Array.from({ length: 6 }, (_, index) => indicatorCandle(1, index, 10 + index));
  const pane = calculateStockIndicators(candles, ["AMOUNT"]).panes[0];
  const amounts = candles.map((candle) => candle.turnover.toNumber());

  expect(pane?.indicator).toBe("AMOUNT");
  expect(pane?.lines.map((line) => line.indicator)).toEqual(["AMOUNT", "MA5", "MA10", "MA20"]);
  expect(pane?.lines[0]?.values).toEqual(amounts);
  expect(pane?.lines[1]?.values[4]).toBe(amounts.slice(0, 5).reduce((a, b) => a + b, 0) / 5);
});

test("K 线详情副图支持 W&R、CCI、OBV 和 DMI", () => {
  const candles = Array.from({ length: 40 }, (_, index) => {
    const close = 10 + index;
    return indicatorCandle(1, index, close, close + 2, close - 2);
  });

  for (const indicator of ["WR", "CCI", "OBV", "DMI"] as const) {
    const result = calculateStockIndicators(candles, [indicator]);
    expect(result.panes.map((pane) => pane.indicator)).toEqual([indicator]);
    expect(result.overlays).toEqual([]);
  }

  const williamsR = calculateStockIndicators(candles, ["WR"]).panes[0]?.lines;
  const cci = calculateStockIndicators(candles, ["CCI"]).panes[0]?.lines[0]?.values;
  const obv = calculateStockIndicators(candles, ["OBV"]).panes[0]?.lines[0]?.values;
  const dmi = calculateStockIndicators(candles, ["DMI"]).panes[0]?.lines;
  expect(williamsR?.map((line) => line.line)).toEqual(["wr6", "wr10"]);
  expect(williamsR?.[0]?.values[5]).not.toBeNull();
  expect(williamsR?.[1]?.values[9]).not.toBeNull();
  expect(cci?.[13]).not.toBeNull();
  expect(obv?.[0]).toBe(0);
  expect(obv?.[39]).toBeGreaterThan(0);
  expect(dmi?.map((line) => line.line)).toEqual(["di1", "di2", "adx", "adxr"]);
  expect(dmi?.[0]?.values[14]).not.toBeNull();
  expect(dmi?.[2]?.values[19]).not.toBeNull();
  expect(dmi?.[3]?.values[25]).not.toBeNull();
  expect(calculateStockIndicators(candles, ["BBI"]).overlays.map((line) => line.indicator)).toEqual(["BBI"]);
});

test("DMA(10,50,10) 仅在详情副图绘制 DDD 与 AMA，历史不足时保留空值", () => {
  const candles = Array.from({ length: 60 }, (_, index) =>
    indicatorCandle(1, index, index === 59 ? index + 101 : index + 1));
  expect(CANDLE_PANES).toContain("DMA");
  expect(STOCK_INDICATORS).not.toContain("DMA");
  const result = calculateStockIndicators(candles, ["DMA"]);
  expect(result.overlays).toEqual([]);
  expect(result.panes.map((pane) => pane.indicator)).toEqual(["DMA"]);
  const [ddd, ama] = result.panes[0]!.lines;
  expect([ddd?.line, ama?.line]).toEqual(["ddd", "ama"]);
  expect(ddd?.values[48]).toBeNull();
  expect(ddd?.values[49]).toBe(20);
  expect(ddd?.values[59]).toBe(28);
  expect(ama?.values[57]).toBeNull();
  expect(ama?.values[58]).toBe(20);
  expect(ama?.values[59]).toBeCloseTo(20.8);
});

test("分时 MACD 跳过 09:30 竞价点、从首个交易分钟起算，并跨交易日连续", () => {
  const point = (day: number, hour: number, minute: number, price: string) => ({
    timeMillis: Date.UTC(2026, 6, day, hour - 8, minute),
    price: new Decimal(price),
    turnover: new Decimal(100),
    volume: new Decimal(10),
  });
  // 两日窗口：竞价价格故意偏离，若参与计算会明显拉偏 EMA。
  const points = [
    point(1, 9, 30, "9"), point(1, 9, 31, "10"), point(1, 9, 32, "11"),
    point(2, 9, 30, "50"), point(2, 9, 31, "12"),
  ];
  const [dif, dea, histogram] = calculateIntradayMacd([...points].reverse());

  expect([dif!.line, dea!.line, histogram!.line]).toEqual(["dif", "dea", "histogram"]);
  // 竞价点为 null；首个交易分钟 EMA 取首价，三条线都从 0 开始；第二日不重置，接着 10、11 往下算。
  expect(dif!.values[0]).toBeNull();
  expect(dif!.values[3]).toBeNull();
  expect([dif!.values[1], dea!.values[1], histogram!.values[1]]).toEqual([0, 0, 0]);
  expect(dif!.values[2]).toBeCloseTo(0.0797720798);
  expect(dif!.values[4]).toBeCloseTo(0.2211345687);
  expect(dea!.values[4]).toBeCloseTo(0.0569904465);
  expect(histogram!.values[4]).toBeCloseTo(0.3282882444);
  // 只有竞价点时没有可算的交易分钟。
  expect(calculateIntradayMacd([point(1, 9, 30, "9")])).toEqual([]);
});

test("分时 RSI 使用 Wilder 平滑并同时输出 RSI6、RSI12、RSI24", () => {
  const rising = Array.from({ length: 25 }, (_, index) => indicatorCandle(1, 31 + index, index + 1));
  const lines = calculateIntradayIndicatorLines(rising, "RSI");

  expect(lines.map((line) => line.line)).toEqual(["rsi6", "rsi12", "rsi24"]);
  expect(lines[0]!.values[5]).toBeNull();
  expect(lines[0]!.values[6]).toBe(100);
  expect(lines[1]!.values[12]).toBe(100);
  expect(lines[2]!.values[24]).toBe(100);

  const falling = Array.from({ length: 7 }, (_, index) => indicatorCandle(2, 31 + index, 7 - index));
  expect(calculateIntradayIndicatorLines(falling, "RSI")[0]!.values[6]).toBe(0);

  const flat = Array.from({ length: 7 }, (_, index) => indicatorCandle(3, 31 + index, 5, 5, 5));
  expect(calculateIntradayIndicatorLines(flat, "RSI")[0]!.values[6]).toBe(50);
});

test("分时 KDJ 使用 RSV 与 K/D/J 递推，并处理 H9 等于 L9", () => {
  expect(KDJ_PERIODS).toEqual({ rsv: 9, k: 3, d: 3 });
  const candles = Array.from({ length: 9 }, (_, index) => indicatorCandle(4, 31 + index, index === 8 ? 8 : 5, 10, 0));
  const [k, d, j] = calculateIntradayIndicatorLines(candles, "KDJ");

  expect(k!.values.slice(0, 8)).toEqual(Array(8).fill(null));
  expect(k!.values[8]).toBeCloseTo(60);
  expect(d!.values[8]).toBeCloseTo(160 / 3);
  expect(j!.values[8]).toBeCloseTo(220 / 3);

  const flat = Array.from({ length: 9 }, (_, index) => indicatorCandle(5, 31 + index, 5, 5, 5));
  const [flatK, flatD, flatJ] = calculateIntradayIndicatorLines(flat, "KDJ");
  expect([flatK!.values[8], flatD!.values[8], flatJ!.values[8]]).toEqual([50, 50, 50]);
});

test("分时指标跨交易日连续计算，预热 K 线不参与分时绘制", () => {
  const warmup = Array.from({ length: 8 }, (_, index) => indicatorCandle(6, 31 + index, 10 + index, 20 + index, 0));
  const current = indicatorCandle(7, 31, 30, 40, 0);
  const candles = [...warmup, current];
  const kdj = calculateIntradayIndicatorLines(candles, "KDJ");
  const aligned = alignIntradayIndicatorLines([indicatorPoint(current)], candles, kdj);

  expect(kdj[0]!.values[8]).not.toBeNull();
  expect(aligned[0]!.values).toHaveLength(1);
  expect(aligned[0]!.values[0]).toBe(kdj[0]!.values[8]);
  expect(calculateIntradayIndicatorLines([current], "KDJ")[0]!.values).toEqual([null]);
});

test("K 线范围按最新上海日期回退年/月，并包含截止日", () => {
  const latest = Date.parse("2026-09-08T15:00:00+08:00");
  const dates = ["2026-08-08", "2026-06-08", "2026-03-08", "2025-09-08", "2023-09-08", "2021-09-08"];
  STOCK_CANDLE_RANGES.filter((range) => /^\d+(mo|y)$/.test(range)).forEach((range, index) => {
    const cutoff = Date.parse(`${dates[index]}T00:00:00+08:00`);
    expect(candleRangeCutoff(range, latest)).toBe(cutoff);
    expect(isCandleInRange(cutoff, range, cutoff)).toBe(true);
    expect(isCandleInRange(cutoff - 1, range, cutoff)).toBe(false);
  });
  expect(candleRangeCutoff("all", latest)).toBeNull();
});

test("K 线范围正确截断月末、闰日和跨年日期", () => {
  expect(candleRangeCutoff("1mo", Date.parse("2026-03-31T15:00:00+08:00")))
    .toBe(Date.parse("2026-02-28T00:00:00+08:00"));
  expect(candleRangeCutoff("1mo", Date.parse("2024-03-31T15:00:00+08:00")))
    .toBe(Date.parse("2024-02-29T00:00:00+08:00"));
  expect(candleRangeCutoff("1y", Date.parse("2024-02-29T15:00:00+08:00")))
    .toBe(Date.parse("2023-02-28T00:00:00+08:00"));
  expect(candleRangeCutoff("3mo", Date.parse("2026-01-31T15:00:00+08:00")))
    .toBe(Date.parse("2025-10-31T00:00:00+08:00"));
});

test("YTD 使用机器年份并按上海日期判断跨年 candle", () => {
  expect(isCandleInRange(Date.parse("2025-12-31T16:00:00Z"), "ytd", null, 2026)).toBe(true);
  expect(isCandleInRange(Date.parse("2025-12-31T15:59:59Z"), "ytd", null, 2026)).toBe(false);
  expect(isCandleInRange(Date.parse("2026-12-31T16:00:00Z"), "ytd", null, 2026)).toBe(false);
});

test("过滤只裁可见索引，保留 34 根预热和完整指标序列", () => {
  const candles = Array.from({ length: 100 }, (_, index) => ({
    openTimeMillis: Date.UTC(2025, 10, index + 1, 1),
    closeTimeMillis: Date.UTC(2025, 10, index + 1, 7),
    open: new Decimal(index + 1), close: new Decimal(index + 2),
    high: new Decimal(index + 3), low: new Decimal(index),
    volume: new Decimal(index * 100), turnover: new Decimal(index * 1000),
  }));
  const all = candleRangeIndices(candles, 34, "all");
  for (const length of [0, 20, 35, 60, 70, 94, 100]) {
    expect(candleRangeIndices(candles.slice(0, length), 34, "recent60"))
      .toEqual(Array.from({ length: Math.min(60, length) }, (_, index) => Math.max(0, length - 60) + index));
  }
  expect(all).toEqual(Array.from({ length: 66 }, (_, index) => index + 34));
  const indices = candleRangeIndices(candles, 34, "1mo");
  expect(indices[0]).toBe(68);
  expect(indices.at(-1)).toBe(99);
  const indicators = calculateStockIndicators(candles, ["MA5", "BOLL", "RSI", "MACD"]);
  const ma = indicators.overlays[0].values;
  expect(indices.map((index) => ma[index])[0]).toBe(68);
  expect(indicators.panes.every((pane) => pane.lines.every((line) => line.values[indices[0]] !== null))).toBe(true);
  expect(candleRangeIndices(candles, 34, "ytd", new Date(2027, 0, 1))).toEqual([]);
  expect(candleRangeIndices(candles, 34, "ytd", new Date(2026, 0, 1))[0]).toBe(61);
  expect(candleRangeIndices([], 34, "1mo")).toEqual([]);
  const longCandles = Array.from({ length: 200 }, (_, index) => ({
    openTimeMillis: Date.UTC(2026, 0, index + 1, 1),
    closeTimeMillis: Date.UTC(2026, 0, index + 1, 7),
    open: new Decimal(index), close: new Decimal(index + 1),
    high: new Decimal(index + 2), low: new Decimal(index),
    volume: new Decimal(index), turnover: new Decimal(index),
  }));
  expect(candleRangeIndices(longCandles, 34, "recent180"))
    .toEqual(Array.from({ length: 180 }, (_, index) => index + 20));
  for (const length of [1, 20, 33, 34]) {
    const shortCandles = candles.slice(0, length);
    expect(candleRangeIndices(shortCandles, 34, "all"))
      .toEqual(Array.from({ length }, (_, index) => index));
  }
  expect(candleRangeIndices(candles.slice(0, 35), 34, "all")).toEqual([34]);
  expect(candleRangeIndices(candles.slice(0, 20), 34, "ytd", new Date(2026, 0, 1))).toEqual([]);
  const shortIndicators = calculateStockIndicators(candles.slice(0, 10), STOCK_INDICATORS);
  expect(shortIndicators.overlays.map((line) => line.indicator)).toEqual(["MA5", "MA10"]);
  expect(shortIndicators.overlays[0].values.slice(0, 4)).toEqual([null, null, null, null]);
  expect(shortIndicators.overlays[0].values[4]).not.toBeNull();
  // RSI6 在 7 根 K 线后可用；MACD 首值取第一个数，短历史也有值。
  expect(shortIndicators.panes.map((pane) => pane.indicator)).toEqual(["VOL", "RSI", "MACD"]);
  expect(shortIndicators.panes[1]?.lines.map((line) => line.line)).toEqual(["rsi6"]);
});

test("可缩放详情图按范围开初始窗口，轴外保留全部历史供滚轮缩出", () => {
  const candles = Array.from({ length: 500 }, (_, index) => ({
    openTimeMillis: Date.UTC(2024, 0, 1, 1) + index * 86_400_000,
    closeTimeMillis: Date.UTC(2024, 0, 1, 7) + index * 86_400_000,
    open: new Decimal(index), close: new Decimal(index + 1),
    high: new Decimal(index + 2), low: new Decimal(index),
    volume: new Decimal(index), turnover: new Decimal(index),
  }));
  const axis = candleRangeIndices(candles, 34, "all");
  expect(axis).toHaveLength(466);
  // 默认 180 根落在轴尾；轴内共 466 根，缩放可以一路扩到 34 之后的全部历史。
  const recent = candleZoomWindow(axis, candleRangeIndices(candles, 34, "recent180"));
  expect(recent).toEqual({ startValue: 286, endValue: 465 });
  expect(axis[recent!.startValue]).toBe(320);
  const month = candleZoomWindow(axis, candleRangeIndices(candles, 34, "1mo"));
  expect(month?.endValue).toBe(465);
  expect(axis[month!.startValue]).toBe(candleRangeIndices(candles, 34, "1mo")[0]);
  // 历史不足预热时 recent 会从 0 起，窗口起点贴到轴起点而不是越界。
  const short = candles.slice(0, 60);
  const shortAxis = candleRangeIndices(short, 34, "all");
  expect(candleZoomWindow(shortAxis, candleRangeIndices(short, 34, "recent180")))
    .toEqual({ startValue: 0, endValue: shortAxis.length - 1 });
  // 范围为空（年初至今尚无数据）时退回整条轴，不再呈现空态。
  expect(candleZoomWindow(axis, [])).toEqual({ startValue: 0, endValue: 465 });
  expect(candleZoomWindow([], [1, 2])).toBeNull();
});

function vwapPoint(time: string, volume: string, turnover: string, price = "999") {
  return { timeMillis: Date.parse(time), volume: new Decimal(volume), turnover: new Decimal(turnover), price: new Decimal(price) };
}

const vwapTime = (minute: number) => `2026-09-09T09:${String(30 + minute).padStart(2, "0")}:00+08:00`;

test("VWAP 将分钟成交量从手还原为股数后加权，排序去重且不修改输入", () => {
  const first = vwapPoint(vwapTime(0), "10", "10000");
  const last = vwapPoint(vwapTime(1), "30", "36000");
  const points = [last, vwapPoint(vwapTime(0), "999", "999"), first];
  const before = [...points];
  expect(normalizeIntradayPoints(points)).toEqual([first, last]);
  expect(calculateIntradayVwap(points).map(value => value?.toString())).toEqual(["10", "11.5"]);
  expect(points).toEqual(before);
});

test("VWAP 零成交先留空，有成交后零量沿用均价并保留 Decimal 精度", () => {
  const points = [
    vwapPoint(vwapTime(0), "0", "0"),
    vwapPoint(vwapTime(1), "1", "1000.0000000000000001"),
    vwapPoint(vwapTime(2), "0", "0"),
  ];
  expect(calculateIntradayVwap(points).map(value => value?.toString() ?? null))
    .toEqual([null, "10.000000000000000001", "10.000000000000000001"]);
  expect(calculateIntradayVwap([])).toEqual([]);
});

test("VWAP 午休继续累计，上海日期变化后重新累计，坐标与价格一致", () => {
  const points = [
    vwapPoint("2026-09-09T11:30:00+08:00", "10", "10000"),
    vwapPoint("2026-09-09T13:00:00+08:00", "30", "36000"),
    vwapPoint("2026-09-10T00:01:00+08:00", "20", "40000"),
  ];
  expect(calculateIntradayVwap(points).map(value => value?.toNumber())).toEqual([10, 11.5, 20]);
  const coordinates = buildIntradayChartData(points).map(([time]) => time);
  expect(coordinates).toEqual(points.map(point => compressIntradayTimestamp(point.timeMillis)));
});

test.each([
  ["-1", "1000"], ["1", "-1000"], ["NaN", "1000"], ["1", "NaN"],
  ["Infinity", "1000"], ["1", "Infinity"], ["0", "1000"],
])("VWAP 遇到异常量额 %s/%s 后当日留空，次日恢复", (volume, turnover) => {
  const points = [
    vwapPoint(vwapTime(0), "10", "10000"),
    vwapPoint(vwapTime(1), volume, turnover),
    vwapPoint(vwapTime(2), "20", "40000"),
    vwapPoint("2026-09-10T09:30:00+08:00", "20", "60000"),
  ];
  expect(calculateIntradayVwap(points).map(value => value?.toNumber() ?? null)).toEqual([10, null, null, 30]);
});


test("分时横轴始终覆盖行情日开盘至收盘，盘中和单点均不随末点收缩", () => {
  for (const time of ["09:30", "10:00", "13:10", "15:00"]) {
    const range = intradayAxisRange([vwapPoint(`2026-09-09T${time}:00+08:00`, "100", "1000")]);
    expect(range?.min).toBe(Date.parse("2026-09-09T09:30:00+08:00"));
    expect(range?.max).toBe(Date.parse("2026-09-09T13:30:00+08:00"));
    expect(expandIntradayTimestamp(range!.max)).toBe(Date.parse("2026-09-09T15:00:00+08:00"));
    expect(range!.max - range!.min).toBe(4 * 60 * 60 * 1000);
  }
});

test("分时轴按最新行情的上海日期确定范围，空数据不伪造交易日", () => {
  expect(intradayAxisRange([])).toBeNull();
  const points = [
    vwapPoint("2026-09-08T09:30:00+08:00", "100", "1000"),
    vwapPoint("2026-09-07T15:00:00+08:00", "100", "1000"),
  ];
  expect(intradayAxisRange(points)?.min).toBe(Date.parse("2026-09-08T09:30:00+08:00"));
});


test("分时参考系以昨收为中轴对称等分，价格与涨跌幅刻度逐档对应且跌幅为负", () => {
  const frame = buildIntradayFrame([102, 99, 104], 100);
  expect(frame?.min).toBe(96);
  expect(frame?.max).toBe(104);
  expect(frame?.priceTicks).toEqual([96, 97, 98, 99, 100, 101, 102, 103, 104]);
  expect(frame?.percentTicks).toEqual([-4, -3, -2, -1, 0, 1, 2, 3, 4]);
});

test("分时参考系的上下限不带浮点尾差，echarts 固定范围的轴断言不会抛错", () => {
  // 昨收 5.09、最大偏离 0.1：未清理时上限是 5.1899999999999995，echarts 取整出 5.19 越界并断言失败。
  const frame = buildIntradayFrame([5.19, 5.04], 5.09)!;
  expect(frame.max).toBe(5.19);
  expect(frame.min).toBe(4.99);
  const chart = echarts.init(null, null, { renderer: "svg", ssr: true, width: 400, height: 300 });
  try {
    expect(() => chart.setOption({
      xAxis: { type: "value" },
      yAxis: [
        { type: "value", min: frame.min, max: frame.max, axisLabel: { customValues: frame.priceTicks } },
        { type: "value", min: frame.percentTicks[0], max: frame.percentTicks.at(-1), axisLabel: { customValues: frame.percentTicks } },
      ],
      series: [{ type: "line", data: [[0, 5.09]] }, { type: "line", yAxisIndex: 1, data: [[0, 0]] }],
    })).not.toThrow();
  } finally {
    chart.dispose();
  }
});

test("副图刻度按可用高度控制密度，MACD 刻度保留 0 且两侧等距", () => {
  expect(axisSplitNumberForHeight(56)).toBe(3);
  expect(axisSplitNumberForHeight(56, 24)).toBe(2);
  expect(axisSplitNumberForHeight(18)).toBe(1);
  expect(buildSymmetricAxisTicks(8, 3)).toEqual([-8, -4, 0, 4, 8]);
  expect(buildSymmetricAxisTicks(8, 1)).toEqual([-8, 0, 8]);
  expect(buildLinearAxisTicks(1, 5, 2)).toEqual([1, 3, 5]);
  expect(buildLinearAxisTicks(0, 100, 2)).toEqual([0, 50, 100]);
  for (const height of [48, 96, 168]) {
    const intervals = axisSplitNumberForHeight(height, 24);
    const ticks = buildRsiAxisTicks(intervals);
    expect(ticks[0]).toBe(0);
    expect(ticks.at(-1)).toBe(100);
    expect(ticks).toHaveLength(intervals + 1);
    expect(ticks.slice(1).map((value, index) => value - ticks[index]!))
      .toEqual(expect.arrayContaining([expect.closeTo(100 / intervals, 10)]));
  }
});

test("分时参考系在平盘或无数据时保留 1% 的最小偏离，昨收无效时不生成", () => {
  expect(buildIntradayFrame([], 200)?.priceTicks).toEqual([198, 198.5, 199, 199.5, 200, 200.5, 201, 201.5, 202]);
  expect(buildIntradayFrame([200, 200], 200)?.max).toBe(202);
  expect(buildIntradayFrame([100], null)).toBeNull();
  expect(buildIntradayFrame([100], 0)).toBeNull();
  expect(buildIntradayFrame([100], Number.NaN)).toBeNull();
});

test("分时参考系竖线落在开收盘、10:30、午休边界与 14:00 的压缩坐标上", () => {
  const ticks = intradayFrameTimeTicks([vwapPoint("2026-09-09T14:20:00+08:00", "100", "1000")]);
  expect(ticks).toEqual([
    Date.parse("2026-09-09T09:30:00+08:00"),
    Date.parse("2026-09-09T10:30:00+08:00"),
    Date.parse("2026-09-09T11:30:00+08:00"),
    Date.parse("2026-09-09T12:30:00+08:00"),
    Date.parse("2026-09-09T13:30:00+08:00"),
  ]);
  // 开收盘两条与横轴范围重合；午休边界还原为 13:00：坐标标签与 tooltip 都以下午开盘时刻称呼这条线。
  const range = intradayAxisRange([vwapPoint("2026-09-09T14:20:00+08:00", "100", "1000")])!;
  expect([ticks![0], ticks![4]]).toEqual([range.min, range.max]);
  expect(ticks!.map(expandIntradayTimestamp)).toEqual([
    Date.parse("2026-09-09T09:30:00+08:00"),
    Date.parse("2026-09-09T10:30:00+08:00"),
    Date.parse("2026-09-09T13:00:00+08:00"),
    Date.parse("2026-09-09T14:00:00+08:00"),
    Date.parse("2026-09-09T15:00:00+08:00"),
  ]);
  expect(intradayFrameTimeTicks([])).toBeNull();
});

test("K 线横轴刻度固定含窗口首尾，中间刻度取步长整数倍且不贴近首尾", () => {
  // 600px 放 61 根，每根约 9.8px；标签 50px 需要 6 根一档：首尾 20/80，中间 30..70 全在一步之外。
  expect(candlestickAxisTickIndices({ start: 20, end: 80 }, 600, 50)).toEqual([20, 30, 36, 42, 48, 54, 60, 66, 72, 80]);
  // 59 根每根约 10.2px，步长收成 5：25 与 75 分别距首尾不足一步被丢弃；刻度按 0 的倍数对齐，平移窗口时不漂移。
  expect(candlestickAxisTickIndices({ start: 21, end: 79 }, 600, 50)).toEqual([21, 30, 35, 40, 45, 50, 55, 60, 65, 70, 79]);
  // 窗口极窄时只剩首尾；单根只有一条。
  expect(candlestickAxisTickIndices({ start: 10, end: 19 }, 120, 50)).toEqual([10, 19]);
  expect(candlestickAxisTickIndices({ start: 5, end: 5 }, 300, 50)).toEqual([5]);
  expect(candlestickAxisTickIndices({ start: 5, end: 4 }, 300, 50)).toEqual([]);
});


test("两日图固定覆盖两个完整交易日，第二日盘中之后保留空槽且不补价格", () => {
  const points = [
    vwapPoint("2026-09-04T10:00:00+08:00", "100", "1000", "10"),
    vwapPoint("2026-09-04T15:00:00+08:00", "100", "1100", "11"),
    vwapPoint("2026-09-07T09:30:00+08:00", "100", "1200", "12"),
    vwapPoint("2026-09-07T13:10:00+08:00", "100", "1300", "13"),
  ];
  const data = buildTwoDayChartData(points);
  expect(data.axis).toHaveLength(482);
  expect(data.axis[0]).toBe(0);
  expect(data.axis.at(-1)).toBe(481);
  expect(data.currentStartIndex).toBe(241);
  expect(data.points[0]).toBeNull();
  expect(data.previous[30]).toBe(10);
  expect(data.previous[240]).toBe(11);
  expect(data.current[241]).toBe(12);
  expect(data.current[371]).toBe(13);
  expect(data.current.slice(372).every(value => value === null)).toBe(true);
  expect(data.previous.slice(372).every(value => value === null)).toBe(true);
  expect(data.points.slice(372).every(value => value === null)).toBe(true);
});


test.each([60, 120, 250] as const)("MA%s 保持完整窗口与 34 根预热边界", (period) => {
  const candles = Array.from({ length: period + 2 }, (_, index) => ({
    openTimeMillis: Date.UTC(2026, 0, index + 1, 1),
    closeTimeMillis: Date.UTC(2026, 0, index + 1, 7),
    open: new Decimal(index + 1), close: new Decimal(index + 1),
    high: new Decimal(index + 2), low: new Decimal(index),
    volume: new Decimal((index + 1) * 100), turnover: new Decimal(0),
  }));
  const indicator = `MA${period}` as const;
  expect(calculateStockIndicators(candles.slice(0, period - 1), [indicator]).overlays).toEqual([]);
  const fullWindow = calculateStockIndicators(candles.slice(0, period), [indicator]);
  expect(fullWindow.overlays[0].values.slice(0, period - 1)).toEqual(Array(period - 1).fill(null));
  expect(fullWindow.overlays[0].values[period - 1]).toBe((period + 1) / 2);
  const result = calculateStockIndicators(candles, [indicator]);
  expect(result.volumeOverlays.map((line) => line.indicator)).toEqual(["MA5", "MA10", "MA20"]);
  const values = result.overlays[0].values;
  expect(values.slice(period - 1)).toEqual([(period + 1) / 2, (period + 3) / 2, (period + 5) / 2]);
  const visible = candleRangeIndices(candles, 34, "all").map((index) => values[index]);
  expect(visible.slice(0, period - 35)).toEqual(Array(period - 35).fill(null));
  expect(visible[period - 35]).toBe((period + 1) / 2);
  const filtered = candleRangeIndices(candles, 34, "1mo");
  expect(filtered.map((index) => values[index]).at(-1)).toBe((period + 5) / 2);

  const defaults = calculateStockIndicators(candles, STOCK_MA_INDICATORS);
  expect(defaults.volumeOverlays.map((line) => line.indicator)).toEqual(["MA5", "MA10", "MA20"]);
  for (const short of ["MA5", "MA10", "MA20"] as const) {
    const deselected = calculateStockIndicators(candles, STOCK_MA_INDICATORS.filter((value) => value !== short));
    expect(deselected.overlays.some((line) => line.indicator === short)).toBe(false);
    expect(deselected.volumeOverlays.some((line) => line.indicator === short)).toBe(true);
    expect(defaults.overlays.some((line) => line.indicator === short)).toBe(true);
    expect(defaults.volumeOverlays.some((line) => line.indicator === short)).toBe(true);
  }
});

test("详情主图 MA/EMA 使用五个指定周期", () => {
  expect(DETAIL_STOCK_MA_INDICATORS).toEqual(["MA5", "MA10", "MA20", "MA60", "MA250"]);
  expect(DETAIL_STOCK_EMA_INDICATORS).toEqual(["EMA5", "EMA10", "EMA20", "EMA60", "EMA250"]);

  const candles = Array.from({ length: 260 }, (_, index) => indicatorCandle(8, index, index + 1));
  const result = calculateStockIndicators(candles, [
    ...DETAIL_STOCK_MA_INDICATORS,
    ...DETAIL_STOCK_EMA_INDICATORS,
  ]);
  expect(result.overlays.map((line) => line.indicator)).toEqual([
    ...DETAIL_STOCK_MA_INDICATORS,
    ...DETAIL_STOCK_EMA_INDICATORS,
  ]);
  expect(result.volumeOverlays.map((line) => line.indicator)).toEqual(["MA5", "MA10", "MA20"]);
  expect(result.overlays.find((line) => line.indicator === "EMA5")?.values[0]).toBe(1);
  const ema = calculateExponentialMovingAverage([1, 2, 3], 2);
  expect(ema[0]).toBe(1);
  expect(ema[1]).toBeCloseTo(5 / 3);
  expect(ema[2]).toBeCloseTo(23 / 9);
});

test("BBI、ENE、BOLL 输出参数对应的主图线", () => {
  const candles = Array.from({ length: 30 }, (_, index) => indicatorCandle(9, index, index + 1));
  const result = calculateStockIndicators(candles, ["BBI", "ENE", "BOLL"]);
  expect(result.overlays.map((line) => `${line.indicator}:${line.line}`)).toEqual([
    "BOLL:upper",
    "BOLL:middle",
    "BOLL:lower",
    "BBI:value",
    "ENE:middle",
    "ENE:upper",
    "ENE:lower",
  ]);
  expect(result.overlays.find((line) => line.indicator === "BBI")?.values[23]).toBe(18.875);
  const ene = result.overlays.filter((line) => line.indicator === "ENE");
  expect(ene.find((line) => line.line === "middle")?.values[24]).toBe(13);
  expect(ene.find((line) => line.line === "upper")?.values[24]).toBeCloseTo(13.78);
  expect(ene.find((line) => line.line === "lower")?.values[24]).toBeCloseTo(12.22);
});

test("SAR 从第十根 K 线开始输出，并随趋势翻转", () => {
  const candles = [
    ...Array.from({ length: 10 }, (_, index) => indicatorCandle(10, index, 10 + index, 11 + index, 9 + index)),
    ...Array.from({ length: 8 }, (_, index) => {
      const close = 20 - index * 2;
      return indicatorCandle(11, index, close, close + 1, close - 1);
    }),
  ];
  const sar = calculateStockIndicators(candles, ["SAR"]).overlays[0];
  expect(sar?.indicator).toBe("SAR");
  expect(sar?.values.slice(0, 9)).toEqual(Array(9).fill(null));
  expect(sar?.values[9]).not.toBeNull();
  expect(sar?.values.slice(10).some((value) => value !== null)).toBe(true);
});

test("量比按前 5 日每分钟均量计算，竞价并入第一分钟", () => {
  const point = (day: number, hour: number, minute: number, volume: string) => ({
    timeMillis: Date.UTC(2026, 6, day, hour - 8, minute),
    price: new Decimal("10"),
    turnover: new Decimal("0"),
    volume: new Decimal(volume),
  });
  // 基准是 5 分钟 K：第 1 日放巨量但超出 5 日窗口；第 2–6 日 09:35、09:40、15:00 三根合计 2400。
  const base = [point(1, 9, 35, "1000000000")];
  for (let day = 2; day <= 6; day += 1) {
    base.push(point(day, 9, 35, "500"), point(day, 9, 40, "500"), point(day, 15, 0, "1400"));
  }
  const today = [point(7, 9, 30, "600"), point(7, 9, 31, "200"), point(7, 9, 37, "100"), point(7, 9, 40, "800")];
  const { volumeRatio } = calculateIntradayVolumeRatios(today, [...base].reverse());

  // 09:30 竞价不单独成点，竞价量并入 09:31；每分钟均量 = 5 × 2400 / (5 × 240) = 10。
  expect(volumeRatio[0]).toBeNull();
  expect(volumeRatio[1]).toBeCloseTo(80);
  expect(volumeRatio[2]).toBeCloseTo(900 / 7 / 10);
  expect(volumeRatio[3]).toBeCloseTo(17);
  // 没有更早交易日、或基准日被截掉早盘（缺 09:35 那根）时都无基准。
  expect(calculateIntradayVolumeRatios([point(1, 9, 31, "100")], base)).toEqual({ volumeRatio: [null] });
  expect(calculateIntradayVolumeRatios([point(12, 9, 40, "100")], [point(11, 15, 0, "2400")]))
    .toEqual({ volumeRatio: [null] });
});

test("往前补页后缩放窗口按补进的根数平移，仍对准原来的 K 线", () => {
  // 原轴 101 根，窗口下标 50–100；前面补进 100 根后轴 201 根，窗口应为下标 150–200
  const shifted = shiftCandleZoomRange({ start: 50, end: 100 }, 101, 201, 100);
  expect(shifted.start).toBeCloseTo(75);
  expect(shifted.end).toBeCloseTo(100);
  expect(shiftCandleZoomRange({ start: 0, end: 10 }, 11, 11, 0)).toEqual({ start: 0, end: 10 });
});

test("candleChartKeyStep zooms around the cursor or the right edge", () => {
  // 无光标：固定右端。
  expect(candleChartKeyStep("zoomIn", { start: 50, end: 99 }, null, 100, 10)).toEqual({ window: { start: 60, end: 99 }, cursor: null });
  expect(candleChartKeyStep("zoomOut", { start: 60, end: 99 }, null, 100, 10)).toEqual({ window: { start: 50, end: 99 }, cursor: null });
  // 光标居中时保持居中。
  expect(candleChartKeyStep("zoomIn", { start: 0, end: 50 }, 25, 100, 10)).toEqual({ window: { start: 5, end: 45 }, cursor: 25 });
  // 不少于最少根数，不超过轴长；缩小越过左端时平移回轴内。
  expect(candleChartKeyStep("zoomIn", { start: 90, end: 99 }, null, 100, 10).window).toEqual({ start: 90, end: 99 });
  expect(candleChartKeyStep("zoomOut", { start: 0, end: 90 }, null, 100, 10).window).toEqual({ start: 0, end: 99 });
  expect(candleChartKeyStep("zoomOut", { start: 2, end: 41 }, 10, 100, 10).window).toEqual({ start: 0, end: 49 });
  // 小跨度也至少变一根。
  expect(candleChartKeyStep("zoomOut", { start: 10, end: 11 }, null, 100, 1).window).toEqual({ start: 9, end: 11 });
});

test("candleChartKeyStep moves the cursor and pans at the edges", () => {
  expect(candleChartKeyStep("left", { start: 10, end: 19 }, null, 100, 10)).toEqual({ window: { start: 10, end: 19 }, cursor: 19 });
  expect(candleChartKeyStep("right", { start: 10, end: 19 }, 5, 100, 10)).toEqual({ window: { start: 10, end: 19 }, cursor: 19 });
  expect(candleChartKeyStep("left", { start: 10, end: 19 }, 15, 100, 10)).toEqual({ window: { start: 10, end: 19 }, cursor: 14 });
  expect(candleChartKeyStep("left", { start: 10, end: 19 }, 10, 100, 10)).toEqual({ window: { start: 9, end: 18 }, cursor: 9 });
  expect(candleChartKeyStep("right", { start: 10, end: 19 }, 19, 100, 10)).toEqual({ window: { start: 11, end: 20 }, cursor: 20 });
  // 到轴两端不再动。
  expect(candleChartKeyStep("left", { start: 0, end: 9 }, 0, 100, 10)).toEqual({ window: { start: 0, end: 9 }, cursor: 0 });
  expect(candleChartKeyStep("right", { start: 90, end: 99 }, 99, 100, 10)).toEqual({ window: { start: 90, end: 99 }, cursor: 99 });
});

test("assignCandleMarks puts each mark on the candle that contains it", () => {
  // 上海时间 YYYY-MM-DD 零点，与自选传入的除息日一致。
  const day = (date: string) => Date.parse(`${date}T00:00:00+08:00`);
  const session = (open: string, close: string) => ({
    openTimeMillis: day(open) + 9.5 * 3_600_000,
    closeTimeMillis: day(close) + 15 * 3_600_000,
    open: new Decimal(1),
    high: new Decimal(1),
    low: new Decimal(1),
    close: new Decimal(1),
    turnover: new Decimal(1),
    volume: new Decimal(1),
  });
  const mark = (date: string) => ({ timeMillis: day(date), label: "x", title: date, rows: [] });
  const daily = [session("2024-07-11", "2024-07-11"), session("2024-07-12", "2024-07-12"), session("2024-07-15", "2024-07-15")];
  const dailyMarks = assignCandleMarks(daily, [
    mark("2024-07-12"),
    mark("2024-07-13"), // 周六落到下一交易日
    mark("2024-07-16"), // 晚于最后一根
    mark("2024-07-01"), // 早于第一根
  ]);
  expect([...dailyMarks.entries()].map(([index, marks]) => [index, marks.map((m) => m.title)]))
    .toEqual([[1, ["2024-07-12"]], [2, ["2024-07-13"]]]);

  const weekly = [session("2024-07-01", "2024-07-05"), session("2024-07-08", "2024-07-12")];
  const weeklyMarks = assignCandleMarks(weekly, [mark("2024-07-10"), mark("2024-07-12"), mark("2024-07-03")]);
  expect(weeklyMarks.get(1)?.map((m) => m.title)).toEqual(["2024-07-10", "2024-07-12"]);
  expect(weeklyMarks.get(0)?.map((m) => m.title)).toEqual(["2024-07-03"]);

  expect(assignCandleMarks([], [mark("2024-07-12")]).size).toBe(0);
});

test("初始窗口按根数取最近 N 根，不足时取全部", () => {
  const candles = [1, 2, 3, 4, 5].map((day) => ({ closeTimeMillis: day } as never));
  expect(recentCandleIndices(candles, 2)).toEqual([3, 4]);
  expect(recentCandleIndices(candles, 240)).toEqual([0, 1, 2, 3, 4]);
});
