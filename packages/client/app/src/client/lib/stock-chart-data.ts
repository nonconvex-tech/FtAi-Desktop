import { MARKETS, type StockCandlestick, type StockIntradayPoint, tradingMinuteOf } from "@ftai/market-data";

/**
 * 共用图表目前只按 A 股的交易时段、时区与每手股数画：SDK 的 StockChart 还没有带上标的所属市场。
 * 带上市场之前，这里的轴、午休压缩与单位换算都按 A 股。
 */
const CHART_MARKET = MARKETS.cn;
import Decimal from "decimal.js";

export type StockCandleChartData = {
  timestamps: number[];
  values: Array<[number, number, number, number]>;
  volumes: number[];
};

export type StockIntradayChartPoint = [number, number];

export type StockMultiDayChartData = {
  axis: number[];
  sessions: Array<Array<number | null>>;
  points: Array<StockIntradayPoint | null>;
  sessionStartIndices: number[];
  /** 每个展示日的上海日期（YYYY-MM-DD），与 sessionStartIndices 一一对应；横轴日期标签用它而不依赖开盘那一分钟有成交。 */
  sessionDates: string[];
  pointSessionIndices: number[];
  baseline: number | null;
};

export type StockTwoDayChartData = {
  sessions: Array<Array<number | null>>;
  axis: number[];
  previous: Array<number | null>;
  current: Array<number | null>;
  points: Array<StockIntradayPoint | null>;
  currentStartIndex: number;
  baseline: number | null;
};

/** 全部可选均线；菜单顺序与计算顺序都以此为准。 */
export const STOCK_MA_INDICATORS = ["MA5", "MA10", "MA20", "MA30", "MA60", "MA120", "MA250"] as const;
/** 详情页主图可选的均线（用户在均线设置里勾选其中几条）：不含 MA120。 */
export const DETAIL_STOCK_MA_INDICATORS = ["MA5", "MA10", "MA20", "MA30", "MA60", "MA250"] as const;
export const DETAIL_STOCK_EMA_INDICATORS = ["EMA5", "EMA10", "EMA20", "EMA60", "EMA250"] as const;
export const DETAIL_STOCK_OVERLAY_INDICATORS = [
  ...DETAIL_STOCK_MA_INDICATORS,
  ...DETAIL_STOCK_EMA_INDICATORS,
  "BBI",
  "SAR",
  "ENE",
  "BOLL",
] as const;

export type StockOverlayIndicator = typeof DETAIL_STOCK_OVERLAY_INDICATORS[number];
export type StockIndicator = typeof STOCK_MA_INDICATORS[number] | StockOverlayIndicator | StockPane;
export const STOCK_CANDLE_RANGES = ["ytd", "1mo", "3mo", "6mo", "1y", "3y", "5y", "all"] as const;
// 隐藏窗口只作为详情初始范围，不作为时间范围菜单的可选项。
export type StockCandleRange = typeof STOCK_CANDLE_RANGES[number] | "recent60" | "recent180";
export interface StockCandleZoomRange {
  start: number;
  end: number;
}

/** 按上海市场日期回退至目标日零点；先定位月份再截断日，避免月末溢出到下个月。 */
export function candleRangeCutoff(range: StockCandleRange, latestCloseTimeMillis: number): number | null {
  if (range === "recent60" || range === "recent180" || range === "all"
    || range === "ytd" || !Number.isFinite(latestCloseTimeMillis)) return null;
  const [year, month, day] = shanghaiDateKey(latestCloseTimeMillis).split("-").map(Number);
  const months = range.endsWith("y") ? Number.parseInt(range) * 12 : Number.parseInt(range);
  const target = new Date(Date.UTC(year, month - 1 - months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(day, lastDay)) - 8 * 60 * 60 * 1000;
}

/** YTD 使用机器当前年份，candle 的归属年份则始终按上海日期判断。 */
export function isCandleInRange(
  closeTimeMillis: number,
  range: StockCandleRange,
  cutoff: number | null,
  currentYear = new Date().getFullYear(),
): boolean {
  if (!Number.isFinite(closeTimeMillis)) return false;
  if (range === "all" || range === "recent60" || range === "recent180") return true;
  if (range === "ytd") return Number(shanghaiDateKey(closeTimeMillis).slice(0, 4)) === currentYear;
  return cutoff !== null && closeTimeMillis >= cutoff;
}

/** 最近 count 根 K 线的下标（不足时为全部）。 */
export function recentCandleIndices(candles: readonly StockCandlestick[], count: number): number[] {
  const start = Math.max(0, candles.length - Math.max(1, Math.floor(count)));
  return candles.flatMap((candle, index) => index >= start && Number.isFinite(candle.closeTimeMillis) ? [index] : []);
}

/** 保留完整排序序列的索引；历史不足时保留 K 线，过滤不会改变指标的计算窗口。 */
export function candleRangeIndices(
  candles: readonly StockCandlestick[],
  warmup: number,
  range: StockCandleRange,
  now = new Date(),
): number[] {
  const recentCount = range === "recent60" ? 60 : range === "recent180" ? 180 : null;
  if (recentCount !== null) return recentCandleIndices(candles, recentCount);
  const latest = candles.reduce((time, candle) => Math.max(time, candle.closeTimeMillis), -Infinity);
  const cutoff = candleRangeCutoff(range, latest);
  // 截掉预热段后至少应剩一根可绘制 K 线；历史不足时从头展示，指标自行跳过未满窗口。
  const start = candles.length > warmup ? warmup : 0;
  return candles.flatMap((candle, index) => index >= start
    && isCandleInRange(candle.closeTimeMillis, range, cutoff, now.getFullYear()) ? [index] : []);
}

/**
 * 轴前面补进 prepended 根 K 线后，换算出仍对准原来那几根 K 线的百分比窗口。
 * dataZoom 的百分比按 (轴长 − 1) 取比例，补页后同一百分比会落到更早的位置，所以先换回下标、平移、再按新轴长换回百分比。
 */
export function shiftCandleZoomRange(
  range: StockCandleZoomRange,
  previousLength: number,
  nextLength: number,
  prepended: number,
): StockCandleZoomRange {
  const previousEnd = Math.max(previousLength - 1, 1);
  const nextEnd = Math.max(nextLength - 1, 1);
  const shift = (percent: number) => Math.min(100, (((percent / 100) * previousEnd + prepended) / nextEnd) * 100);
  return { start: shift(range.start), end: shift(range.end) };
}

export type CandleChartKey = "zoomIn" | "zoomOut" | "left" | "right";

/** 键盘每按一次缩放的比例：放大取 0.8 倍根数，缩小取 1.25 倍，两者互逆。 */
const CANDLE_KEY_ZOOM_FACTOR = 0.8;

/**
 * 详情 K 线的一次按键换算成新的窗口与十字光标（都是轴内下标，窗口含首尾）。
 * - 缩放以光标所在根为中心（保持它在视野里的相对位置），没有光标时固定视野右端；根数至少变一根，夹在 [minCount, 轴长]。
 * - 左右移光标一根，越出视野就把窗口平移一根；没有光标（或光标不在视野里）时先出现在视野最右一根。
 * 到轴两端时原样返回，调用方据窗口是否变化决定要不要派发 dataZoom。
 */
export function candleChartKeyStep(
  key: CandleChartKey,
  window: { start: number; end: number },
  cursor: number | null,
  axisLength: number,
  minCount: number,
): { window: { start: number; end: number }; cursor: number | null } {
  if (axisLength <= 0) return { window, cursor: null };
  const axisEnd = axisLength - 1;
  const inView = cursor !== null && cursor >= window.start && cursor <= window.end ? cursor : null;
  const span = window.end - window.start + 1;
  if (key === "left" || key === "right") {
    if (inView === null) return { window, cursor: window.end };
    const next = Math.min(axisEnd, Math.max(0, inView + (key === "left" ? -1 : 1)));
    const shift = next < window.start ? -1 : next > window.end ? 1 : 0;
    return { window: { start: window.start + shift, end: window.end + shift }, cursor: next };
  }
  const scaled = key === "zoomIn"
    ? Math.min(span - 1, Math.round(span * CANDLE_KEY_ZOOM_FACTOR))
    : Math.max(span + 1, Math.round(span / CANDLE_KEY_ZOOM_FACTOR));
  const nextSpan = Math.min(axisLength, Math.max(Math.min(minCount, axisLength), scaled));
  let start = inView === null
    ? window.end - nextSpan + 1
    : inView - Math.round(((inView - window.start) * (nextSpan - 1)) / Math.max(span - 1, 1));
  // 贴到轴端时整体平移回轴内，根数不变。
  start = Math.min(Math.max(0, start), axisLength - nextSpan);
  return { window: { start, end: start + nextSpan - 1 }, cursor: inView };
}

/** 画在 K 线顶部的外部事件标记（如除权除息）；悬停标记时浮层按 title、rows、link 列出这一事件。 */
export interface StockChartMark {
  timeMillis: number;
  label: string;
  title: string;
  rows: readonly (readonly [label: string, value: string])[];
  link?: { label: string; open: () => void } | undefined;
}

/**
 * 把标记落到包含其时间的那根 K 线上，返回 K 线下标 → 标记（保持传入顺序）。candles 须按 closeTimeMillis 升序。
 * 落到第一根收盘时间不早于标记时间的 K 线：日 K 当天、周 K 当周、月 K 当月；落在两根之间的空档（停牌、非交易日）归后一根。
 * 早于第一根开盘或晚于最后一根收盘的标记不画——前者属于还没翻出来的历史，后者是未来的事件。
 * ponytail: 第一根之前的空档无法与“更早的历史”区分，标记时间若取当天零点而第一根恰是当天，要等再往前翻一页才出现。
 */
export function assignCandleMarks(
  candles: readonly StockCandlestick[],
  marks: readonly StockChartMark[],
): Map<number, StockChartMark[]> {
  const assigned = new Map<number, StockChartMark[]>();
  const first = candles[0];
  if (!first) return assigned;
  for (const mark of marks) {
    if (mark.timeMillis < first.openTimeMillis) continue;
    const index = candles.findIndex((candle) => candle.closeTimeMillis >= mark.timeMillis);
    if (index < 0) continue;
    const list = assigned.get(index);
    if (list) list.push(mark);
    else assigned.set(index, [mark]);
  }
  return assigned;
}

export interface CandleZoomWindow {
  startValue: number;
  endValue: number;
}

/**
 * 可缩放详情图的轴装载全部 K 线，时间范围只决定初始窗口；把范围命中的 candle 下标换算成轴内位置。
 * 两组下标都是升序且连续的原始序列下标；范围为空（如年初至今尚无数据）时退回整条轴，让滚轮仍可缩放。
 */
export function candleZoomWindow(
  axisIndices: readonly number[],
  windowIndices: readonly number[],
): CandleZoomWindow | null {
  if (axisIndices.length === 0) return null;
  const axisEnd = axisIndices.length - 1;
  const first = windowIndices[0];
  const last = windowIndices[windowIndices.length - 1];
  if (first === undefined || last === undefined) return { startValue: 0, endValue: axisEnd };
  const startPosition = axisIndices.findIndex((index) => index >= first);
  let endPosition = -1;
  for (let position = axisEnd; position >= 0; position -= 1) {
    if (axisIndices[position]! <= last) {
      endPosition = position;
      break;
    }
  }
  // 范围早于轴起点（历史不足预热）或晚于轴终点时分别贴边，保证窗口至少含一根 K 线。
  const startValue = startPosition === -1 ? axisEnd : startPosition;
  const endValue = endPosition === -1 ? 0 : endPosition;
  return startValue <= endValue
    ? { startValue, endValue }
    : { startValue: 0, endValue: axisEnd };
}

export type IndicatorValues = Array<number | null>;

export type StockChartIndicator = StockIndicator;

export interface StockIndicatorLine {
  indicator: StockChartIndicator;
  line: "value" | "upper" | "middle" | "lower" | "dif" | "dea" | "histogram" | RsiLine | "k" | "d" | "j" | "wr6" | "wr10" | "di1" | "di2" | "adx" | "adxr" | "ddd" | "ama";
  values: IndicatorValues;
}

export interface StockIndicatorPane {
  indicator: StockPane;
  lines: StockIndicatorLine[];
  /** 数据还在加载：照常留出副图位置与头部，副图区居中显示加载中。 */
  loading?: boolean | undefined;
}

export interface StockIndicatorResult {
  overlays: StockIndicatorLine[];
  volumeOverlays: StockIndicatorLine[];
  panes: StockIndicatorPane[];
}

/** 计算相对前值的涨跌幅；前值缺失、为零或输入非有限时不显示误导性的数值。 */
export function calculateRelativeChangePercent(
  current: number,
  previous: number | null | undefined,
): number | null {
  if (!Number.isFinite(current) || previous === null || previous === undefined
    || !Number.isFinite(previous) || previous === 0) return null;
  const result = ((current - previous) / previous) * 100;
  return Number.isFinite(result) ? result : null;
}

/** 计算 K 线成交均价；成交量按手存储，需还原为成交股数后再除成交额。 */
export function calculateCandlestickAveragePrice(
  candle: Pick<StockCandlestick, "turnover" | "volume">,
): Decimal | null {
  if (!candle.turnover.isFinite() || candle.turnover.lt(0)
    || !candle.volume.isFinite() || candle.volume.lte(0)) return null;
  const result = candle.turnover.div(candle.volume.mul(CHART_MARKET.lotSize));
  return result.isFinite() ? result : null;
}

/** 计算 K 线振幅；无有效前收时不显示误导性的百分比。 */
export function calculateCandlestickAmplitudePercent(
  high: number,
  low: number,
  previousClose: number | null | undefined,
): number | null {
  if (!Number.isFinite(high) || !Number.isFinite(low) || high < low
    || previousClose === null || previousClose === undefined
    || !Number.isFinite(previousClose) || previousClose <= 0) return null;
  const result = ((high - low) / previousClose) * 100;
  return Number.isFinite(result) ? result : null;
}

/** 以当前流通股本估算历史 K 线换手率；成交量由手还原为股后再计算。 */
export function calculateTurnoverRate(
  volumeLots: Decimal,
  floatShares: Decimal | null | undefined,
): Decimal | null {
  if (!volumeLots.isFinite() || volumeLots.lt(0) || !floatShares
    || !floatShares.isFinite() || floatShares.lte(0)) return null;
  const result = volumeLots.mul(CHART_MARKET.lotSize).div(floatShares);
  return result.isFinite() ? result : null;
}

/** K 线横轴同一月份只保留月内居中的一个标签，避免日/周 K 重复显示年月。 */
export function buildCandlestickAxisLabels(
  timestamps: readonly number[],
  locale: string,
): string[] {
  const formatter = createCandlestickAxisFormatter(locale, "month");
  const labels = timestamps.map((timestamp) => formatter.format(timestamp));
  const positionsByMonth = new Map<string, number[]>();
  labels.forEach((label, index) => {
    const positions = positionsByMonth.get(label) ?? [];
    positions.push(index);
    positionsByMonth.set(label, positions);
  });
  return labels.map((label, index) => {
    const positions = positionsByMonth.get(label) ?? [];
    const centerIndex = positions[Math.floor((positions.length - 1) / 2)];
    return centerIndex === index ? label : "";
  });
}

export type CandlestickAxisPeriod = "minute" | "day" | "week" | "month";

const HOUR_MILLIS = 60 * 60 * 1000;
const DAY_MILLIS = 24 * HOUR_MILLIS;

/**
 * 从 candle 时间间隔推断横轴粒度；使用中位数可忽略周末、节假日等少量长间隔。
 * 日/周/月的阈值按交易数据的常见间隔划分，避免给组件增加周期参数。
 */
export function inferCandlestickAxisPeriod(
  timestamps: readonly number[],
): CandlestickAxisPeriod {
  const sorted = timestamps
    .filter((timestamp) => Number.isFinite(timestamp))
    .sort((left, right) => left - right);
  const gaps = sorted
    .slice(1)
    .map((timestamp, index) => timestamp - sorted[index])
    .filter((gap) => gap > 0)
    .sort((left, right) => left - right);
  if (gaps.length === 0) return "day";

  const medianGap = gaps[Math.floor(gaps.length / 2)];
  if (medianGap < 6 * HOUR_MILLIS) return "minute";
  if (medianGap < 5 * DAY_MILLIS) return "day";
  if (medianGap < 20 * DAY_MILLIS) return "week";
  return "month";
}

/** 创建详情 K 线的时间轴 formatter，所有日期均按上海市场时区显示。 */
export function createCandlestickAxisFormatter(
  locale: string,
  period: CandlestickAxisPeriod,
  includeYearForDay = false,
): { format: (timestamp: number) => string } {
  const formatter = new Intl.DateTimeFormat(locale, {
    year: "2-digit",
    month: "2-digit",
    ...(period === "month" ? {} : { day: "2-digit" }),
    timeZone: "Asia/Shanghai",
    calendar: "gregory",
    numberingSystem: "latn",
  });
  return {
    format: (timestamp: number) => {
      if (!Number.isFinite(timestamp)) return "";
      const parts = formatter.formatToParts(timestamp);
      const year = parts.find((part) => part.type === "year")?.value ?? "";
      const month = (parts.find((part) => part.type === "month")?.value ?? "").padStart(2, "0");
      if (period === "month") return `${year}-${month}`;
      const day = (parts.find((part) => part.type === "day")?.value ?? "").padStart(2, "0");
      return (period === "day" || period === "minute") && !includeYearForDay
        ? `${month}-${day}`
        : `${year}-${month}-${day}`;
    },
  };
}

const SHANGHAI_CLOCK_FORMATTER = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const LUNCH_START_MINUTES = 11 * 60 + 30;
const LUNCH_END_MINUTES = 13 * 60;
const LUNCH_DURATION_MILLIS = (LUNCH_END_MINUTES - LUNCH_START_MINUTES) * 60 * 1000;
const MARKET_OPEN_MINUTES = 9 * 60 + 30;
const MARKET_CLOSE_MINUTES = 15 * 60;
const TRADING_DAY_SLOT_COUNT = MARKET_CLOSE_MINUTES - MARKET_OPEN_MINUTES
  - (LUNCH_END_MINUTES - LUNCH_START_MINUTES) + 1;
const SHANGHAI_DATE_FORMATTER = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function formatParts(formatter: Intl.DateTimeFormat, timestampMillis: number): Record<string, string> {
  return Object.fromEntries(
    formatter
      .formatToParts(timestampMillis)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
}

function shanghaiMinutes(timestampMillis: number): number {
  const parts = formatParts(SHANGHAI_CLOCK_FORMATTER, timestampMillis);
  return Number(parts.hour) * 60 + Number(parts.minute);
}

function shanghaiDateKey(timestampMillis: number): string {
  const parts = formatParts(SHANGHAI_DATE_FORMATTER, timestampMillis);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function slotOfMinutes(minutes: number): number {
  return minutes - MARKET_OPEN_MINUTES
    - (minutes >= LUNCH_END_MINUTES ? LUNCH_END_MINUTES - LUNCH_START_MINUTES : 0);
}

function tradingMinuteSlot(timestampMillis: number): number {
  return slotOfMinutes(shanghaiMinutes(timestampMillis));
}

/** "HH:MM" 在交易日内的槽位；11:30 与 13:00 同槽。 */
function clockSlot(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return slotOfMinutes(hours! * 60 + minutes!);
}

function shanghaiClockMillis(date: string, time: string): number {
  return Date.parse(`${date}T${time}:00+08:00`);
}

/** 分时参考系的时刻：开盘、10:30、午休边界、14:00 与收盘。 */
const INTRADAY_FRAME_TIMES = ["09:30", "10:30", "11:30", "14:00", "15:00"] as const;

/** 用交易时间坐标压缩午休，避免 11:30–13:00 占据横轴宽度。 */
export function compressIntradayTimestamp(timestampMillis: number): number {
  return shanghaiMinutes(timestampMillis) >= LUNCH_END_MINUTES
    ? timestampMillis - LUNCH_DURATION_MILLIS
    : timestampMillis;
}

/** 将压缩横轴坐标还原为真实时间，仅用于坐标标签和 tooltip。 */
export function expandIntradayTimestamp(timestampMillis: number): number {
  return shanghaiMinutes(timestampMillis) >= LUNCH_START_MINUTES
    ? timestampMillis + LUNCH_DURATION_MILLIS
    : timestampMillis;
}

/** 行情所属交易日（上海日期），以最新一点为准，避免周末或回看旧行情时误用机器当天。 */
function intradayTradingDate(points: readonly StockIntradayPoint[]): string | null {
  const latest = points.reduce((time, point) => Math.max(time, point.timeMillis), -Infinity);
  return Number.isFinite(latest) ? shanghaiDateKey(latest) : null;
}

/** 以行情所属日期确定开收盘；返回午休压缩后的范围。 */
export function intradayAxisRange(points: readonly StockIntradayPoint[]): { min: number; max: number } | null {
  const date = intradayTradingDate(points);
  if (date === null) return null;
  return {
    min: shanghaiClockMillis(date, INTRADAY_FRAME_TIMES[0]),
    max: compressIntradayTimestamp(shanghaiClockMillis(date, INTRADAY_FRAME_TIMES[4])),
  };
}

/**
 * 分时参考系的竖向分隔：开盘、10:30、午休边界、14:00 与收盘，把交易日均分成四段；
 * 返回压缩后的横轴坐标，午休边界即 11:30 与 13:00 重合的那一条。
 */
export function intradayFrameTimeTicks(points: readonly StockIntradayPoint[]): number[] | null {
  const date = intradayTradingDate(points);
  if (date === null) return null;
  return INTRADAY_FRAME_TIMES.map((time) => compressIntradayTimestamp(shanghaiClockMillis(date, time)));
}

/**
 * 可缩放 K 线横轴的刻度下标：窗口首尾必有刻度线；中间按步长取 0 的整数倍（缩放平移时刻度
 * 不随窗口起点漂移），且与首尾刻度至少隔开一个步长，避免边界线旁边再贴一条只剩线没标签的刻度。
 * 步长由窗口内每根 K 线占的像素与标签宽度（含间距）决定。
 */
export function candlestickAxisTickIndices(
  window: { start: number; end: number },
  gridWidth: number,
  labelWidth: number,
): number[] {
  const start = Math.max(0, Math.floor(window.start));
  const end = Math.floor(window.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  if (end === start) return [start];
  const candleWidth = gridWidth / (end - start + 1);
  const step = candleWidth > 0 && Number.isFinite(candleWidth)
    ? Math.max(1, Math.ceil(labelWidth / candleWidth))
    : end - start;
  const ticks = [start];
  for (let index = Math.ceil((start + step) / step) * step; index <= end - step; index += step) {
    ticks.push(index);
  }
  ticks.push(end);
  return ticks;
}

export const INTRADAY_FRAME_STEPS = 4;

/** 按副图高度估算分段数，让相邻 y 轴刻度保持不小于目标纵向间距。 */
export function axisSplitNumberForHeight(height: number, targetGap = 18): number {
  if (!Number.isFinite(height) || height <= 0) return 1;
  return Math.min(6, Math.max(1, Math.floor(height / Math.max(targetGap, 1))));
}

/**
 * 固定 min/max 的 y 轴刻度要抹掉浮点尾差（如 5.09 + 0.1 = 5.1899999999999995）：echarts 会把对齐后的
 * 刻度范围按刻度精度取整（5.19），带尾差的上限比它小一丝，开发构建里的断言就会抛错并炸掉整棵渲染树。
 * 12 位有效数字远超行情精度，又足以吸收加减乘除带出的尾差。
 */
function cleanAxisValue(value: number): number {
  return Number(value.toPrecision(12));
}

/** MACD 必须保留 0 中轴；分段数取偶数后，正负两侧才能等距对称。 */
export function buildSymmetricAxisTicks(extent: number, splitNumber: number): number[] | null {
  if (!Number.isFinite(extent) || extent <= 0) return null;
  const intervals = Math.round(Math.max(2, splitNumber) / 2) * 2;
  return Array.from({ length: intervals + 1 }, (_, index) => cleanAxisValue(-extent + (2 * extent * index) / intervals));
}

/** 在实际上下限之间按刻度密度等距取值，供量比等非对称副图使用。 */
export function buildLinearAxisTicks(min: number, max: number, splitNumber: number): number[] | null {
  if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) return null;
  if (max === min) return [cleanAxisValue(min)];
  const intervals = Math.max(1, Math.round(splitNumber));
  return Array.from({ length: intervals + 1 }, (_, index) => cleanAxisValue(min + ((max - min) * index) / intervals));
}

export function buildRsiAxisTicks(splitNumber: number): number[] {
  return buildLinearAxisTicks(0, 100, splitNumber)!;
}

export interface StockIntradayFrame {
  /** 参考系中轴，即昨收（多日分时为第一日昨收）。 */
  previousClose: number;
  min: number;
  max: number;
  /** 自下而上的 9 个价格刻度，中间一个恰为昨收。 */
  priceTicks: number[];
  /** 与 priceTicks 一一对应的涨跌幅（百分数），跌幅为负，由展示层决定是否显示符号。 */
  percentTicks: number[];
}

/**
 * 分时参考系：以昨收为中轴，按当日最大偏离上下对称取范围，两侧各等分四档，
 * 价格刻度与涨跌幅刻度按同一偏移生成，保证左右两轴逐档对齐。
 * 平盘或尚无成交时给 1% 的最小偏离，避免范围退化成一条线。
 */
export function buildIntradayFrame(
  prices: readonly number[],
  previousClose: number | null | undefined,
): StockIntradayFrame | null {
  if (previousClose === null || previousClose === undefined
    || !Number.isFinite(previousClose) || previousClose <= 0) return null;
  let deviation = 0;
  for (const price of prices) {
    if (Number.isFinite(price)) deviation = Math.max(deviation, Math.abs(price - previousClose));
  }
  if (deviation === 0) deviation = previousClose * 0.01;
  const priceTicks: number[] = [];
  const percentTicks: number[] = [];
  for (let step = -INTRADAY_FRAME_STEPS; step <= INTRADAY_FRAME_STEPS; step += 1) {
    const offset = (deviation * step) / INTRADAY_FRAME_STEPS;
    priceTicks.push(cleanAxisValue(previousClose + offset));
    percentTicks.push(cleanAxisValue((offset / previousClose) * 100));
  }
  return {
    previousClose,
    min: priceTicks[0]!,
    max: priceTicks[priceTicks.length - 1]!,
    priceTicks,
    percentTicks,
  };
}

/** 图表入口已完成去重排序时直接复用数组；独立 helper 调用默认仍自行排序或规范化。 */
function orderedIntradayPoints(
  points: readonly StockIntradayPoint[],
  assumeSorted: boolean,
): readonly StockIntradayPoint[] {
  return assumeSorted
    ? points
    : [...points].sort((left, right) => left.timeMillis - right.timeMillis);
}

export function buildIntradayChartData(
  points: readonly StockIntradayPoint[],
  assumeSorted = false,
): StockIntradayChartPoint[] {
  return orderedIntradayPoints(points, assumeSorted).map((point) => [
    Number(compressIntradayTimestamp(point.timeMillis)),
    point.price.toNumber(),
  ]);
}

/** 分时价格、量柱与均价共用时间序列；同一时间保留最后一条，避免重复累计。 */
export function normalizeIntradayPoints(points: readonly StockIntradayPoint[]): StockIntradayPoint[] {
  return [...new Map(points.map((point) => [point.timeMillis, point])).values()]
    .sort((left, right) => left.timeMillis - right.timeMillis);
}

/** 使用实际分钟成交额累计，不能用分钟末价乘量近似；返回值与规范化后的价格序列对齐。 */
export function calculateIntradayVwap(
  points: readonly StockIntradayPoint[],
  assumeSorted = false,
): Array<Decimal | null> {
  let date = "";
  let amount = new Decimal(0);
  let volumeLots = new Decimal(0);
  let invalid = false;
  // 图表调用方已完成去重排序时直接消费该序列；独立调用仍保留原有规范化行为。
  const ordered = assumeSorted ? points : normalizeIntradayPoints(points);
  return ordered.map((point) => {
    const nextDate = shanghaiDateKey(point.timeMillis);
    // 午休继续累计，只有上海交易日期变化才恢复累计状态（包括上一日的坏数据状态）。
    if (nextDate !== date) {
      date = nextDate;
      amount = new Decimal(0);
      volumeLots = new Decimal(0);
      invalid = false;
    }
    // 缺失任何一分钟量额后都无法还原当日累计，不能跳过坏点继续输出看似有效的均价。
    if (!point.volume.isFinite() || !point.turnover.isFinite()
      || point.volume.lt(0) || point.turnover.lt(0)
      || (point.volume.isZero() && !point.turnover.isZero())) invalid = true;
    if (invalid) return null;
    amount = amount.plus(point.turnover);
    volumeLots = volumeLots.plus(point.volume);
    return volumeLots.isZero() ? null : amount.div(volumeLots.mul(CHART_MARKET.lotSize));
  });
}

export type StockIntradayVolumeDirection = "up" | "down" | "neutral";

export function buildIntradayVolumeDirections(
  points: readonly StockIntradayPoint[],
  previousClose?: Decimal | null,
  assumeSorted = false,
): StockIntradayVolumeDirection[] {
  const ordered = orderedIntradayPoints(points, assumeSorted);
  // 首点只能用有效昨收定向；其余点比较相邻价格，午休不重置，避免误用全天涨跌。
  let previousPrice = previousClose?.isFinite() && previousClose.gt(0) ? previousClose : null;
  let direction: StockIntradayVolumeDirection = "neutral";
  return ordered.map((point) => {
    if (previousPrice) {
      if (point.price.gt(previousPrice)) direction = "up";
      else if (point.price.lt(previousPrice)) direction = "down";
    }
    // 平价继承上一柱方向；尚无涨跌时保持中性，用 Decimal 避免浮点转换吞掉价差。
    previousPrice = point.price;
    return direction;
  });
}

export function buildIntradayVolumeChartData(
  points: readonly StockIntradayPoint[],
  assumeSorted = false,
): StockIntradayChartPoint[] {
  // 成交量必须复用价格图的排序和午休压缩坐标，悬浮时才能按同一索引对齐。
  return orderedIntradayPoints(points, assumeSorted).map((point) => [
    Number(compressIntradayTimestamp(point.timeMillis)),
    point.volume.toNumber(),
  ]);
}

/** 将最新 N 个上海交易日压到等宽连续坐标；每日开盘槽位紧随上一日收盘。 */
export function buildMultiDayChartData(
  points: readonly StockIntradayPoint[],
  dayCount: number,
  assumeSorted = false,
): StockMultiDayChartData {
  const count = Math.max(1, Math.min(10, Math.floor(dayCount)));
  const ordered = orderedIntradayPoints(points, assumeSorted);
  const entries = ordered
    .map((point) => ({ point, dateKey: shanghaiDateKey(point.timeMillis), slot: tradingMinuteSlot(point.timeMillis) }))
    // 盘前集合竞价等点位不属于标准分时横轴，避免它们挤压两日各半的固定布局。
    .filter(({ slot }) => slot >= 0 && slot < TRADING_DAY_SLOT_COUNT);
  const dateKeys = [...new Set(entries.map((entry) => entry.dateKey))].slice(-count);
  if (dateKeys.length === 0) {
    return {
      axis: [],
      sessions: [],
      points: [],
      sessionStartIndices: [],
      sessionDates: [],
      pointSessionIndices: [],
      baseline: null,
    };
  }

  const length = TRADING_DAY_SLOT_COUNT * dateKeys.length;
  const axis = Array.from({ length }, (_, index) => index);
  const sessions = Array.from({ length: dateKeys.length }, () => Array<number | null>(length).fill(null));
  const sessionIndexByPoint = new Map(entries.map((entry) => [entry.point, dateKeys.indexOf(entry.dateKey)]));
  const pointBySlot = Array<StockIntradayPoint | null>(length).fill(null);
  let baseline: number | null = null;

  for (const entry of entries) {
    const sessionIndex = dateKeys.indexOf(entry.dateKey);
    if (sessionIndex < 0) continue;
    const index = sessionIndex * TRADING_DAY_SLOT_COUNT + entry.slot;
    sessions[sessionIndex]![index] = entry.point.price.toNumber();
    pointBySlot[index] = entry.point;
    if (sessionIndex === 0) baseline = entry.point.price.toNumber();
  }

  return {
    axis,
    sessions,
    points: pointBySlot,
    sessionStartIndices: dateKeys.map((_, index) => index * TRADING_DAY_SLOT_COUNT),
    sessionDates: dateKeys,
    pointSessionIndices: ordered.map((point) => sessionIndexByPoint.get(point) ?? -1),
    baseline,
  };
}

/**
 * 多日分时参考系的竖向分隔槽位：每个后续交易日的开盘（日与日的分界）与最新一日的 11:30。
 * 只标最新一日的午休，更早的交易日靠分界线区分即可。
 */
export function multiDayFrameSlotTicks(sessionStartIndices: readonly number[]): number[] {
  const latestStart = sessionStartIndices[sessionStartIndices.length - 1];
  if (latestStart === undefined) return [];
  const lunchSlot = clockSlot("11:30");
  return [...sessionStartIndices.slice(1), latestStart + lunchSlot];
}

/**
 * 多日分时横轴的标签槽位（对齐同花顺）：每日开盘槽位标日期，最新一日再标 10:30、11:30、14:00、15:00。
 * 返回槽位到标签的映射：日期槽位是该日在 sessionDates 里的序号，时刻槽位是 HH:MM。
 * 午休槽位取 11:30（13:00 与它同槽），时刻按槽位给出而不取槽位上的点，最新一日盘中尚未走到的时刻也有标签。
 */
export function multiDayAxisLabelSlots(
  sessionStartIndices: readonly number[],
): Map<number, { session: number } | { time: string }> {
  const labels = new Map<number, { session: number } | { time: string }>(
    sessionStartIndices.map((slot, session) => [slot, { session }]),
  );
  const latestStart = sessionStartIndices[sessionStartIndices.length - 1];
  if (latestStart === undefined) return labels;
  for (const time of ["10:30", "11:30", "14:00", "15:00"]) {
    labels.set(latestStart + clockSlot(time), { time });
  }
  return labels;
}

/**
 * 多日分时的涨跌基准：第一个展示日之前最近一个交易日的收盘价，即第一日的昨收。
 * 基准点来自更长周期的历史行情（如量比基准），必须严格早于第一个展示日；找不到时返回 null。
 */
export function previousSessionClose(
  basePoints: readonly StockIntradayPoint[],
  firstSessionTimeMillis: number | null | undefined,
): Decimal | null {
  if (firstSessionTimeMillis === null || firstSessionTimeMillis === undefined) return null;
  const firstDate = shanghaiDateKey(firstSessionTimeMillis);
  let latest: StockIntradayPoint | null = null;
  for (const point of basePoints) {
    if (shanghaiDateKey(point.timeMillis) >= firstDate) continue;
    if (latest === null || point.timeMillis > latest.timeMillis) latest = point;
  }
  return latest && latest.price.isFinite() && latest.price.gt(0) ? latest.price : null;
}

/** 列表两日小图继续消费旧字段，避免为兼容改动画配置。 */
export function buildTwoDayChartData(
  points: readonly StockIntradayPoint[],
  assumeSorted = false,
): StockTwoDayChartData {
  const data = buildMultiDayChartData(points, 2, assumeSorted);
  // 两日各自独立成线，不把第一日收盘与第二日开盘连起来：开盘价通常带跳空，连线会画出一段并不存在的走势。
  const current = [...(data.sessions[data.sessions.length - 1] ?? [])];
  const previous = data.sessions.length > 1 ? [...(data.sessions[0] ?? [])] : [];
  return {
    ...data,
    previous,
    current,
    currentStartIndex: data.sessionStartIndices[1] ?? 0,
    baseline: data.sessions.length > 1 ? data.baseline : null,
  };
}

export function buildCandlestickChartData(
  candles: readonly StockCandlestick[],
): StockCandleChartData {
  const sorted = [...candles].sort((left, right) => left.closeTimeMillis - right.closeTimeMillis);
  return {
    timestamps: sorted.map((candle) => Number(candle.closeTimeMillis)),
    values: sorted.map((candle) => [
      candle.open.toNumber(),
      candle.close.toNumber(),
      candle.low.toNumber(),
      candle.high.toNumber(),
    ]),
    volumes: sorted.map((candle) => candle.volume.toNumber()),
  };
}

/** 序列简单移动平均；窗口未满时保留 null，避免把预热数据画成伪值。 */
export function calculateSimpleMovingAverage(
  values: readonly number[],
  period: number,
): IndicatorValues {
  const result = Array<number | null>(values.length).fill(null);
  if (period <= 0 || !Number.isInteger(period)) return result;
  for (let index = period - 1; index < values.length; index += 1) {
    const window = values.slice(index - period + 1, index + 1);
    const sum = window.reduce((total, value) => total + value, 0);
    result[index] = Number.isFinite(sum) ? sum / period : null;
  }
  return result;
}

/** EMA 首值取第一个数，后续按 2/(N+1) 平滑。 */
export function calculateExponentialMovingAverage(
  values: readonly number[],
  period: number,
): IndicatorValues {
  const result = Array<number | null>(values.length).fill(null);
  if (period <= 0 || !Number.isInteger(period) || values.length === 0 || !Number.isFinite(values[0])) return result;
  // 首值取第一个数（Y0 = X0），与通达信、Wind 一致：序列从第一个点起就有值，不必攒满一个周期。
  result[0] = values[0]!;
  const multiplier = 2 / (period + 1);
  for (let index = 1; index < values.length; index += 1) {
    const previous = result[index - 1];
    const value = values[index];
    result[index] = previous === null || !Number.isFinite(value)
      ? null
      : previous + (value - previous) * multiplier;
  }
  return result;
}

/** ENE(25,6,6)：上下轨以 25 日均线为中心对称偏移，中线取上下轨均值。 */
function calculateEnvelope(values: readonly number[], period = 25, upperPercent = 6, lowerPercent = 6): StockIndicatorLine[] {
  const middle = calculateSimpleMovingAverage(values, period);
  const upper = middle.map((value) => value === null ? null : value * (1 + upperPercent / 100));
  const lower = middle.map((value) => value === null ? null : value * (1 - lowerPercent / 100));
  return [
    { indicator: "ENE", line: "middle", values: middle },
    { indicator: "ENE", line: "upper", values: upper },
    { indicator: "ENE", line: "lower", values: lower },
  ];
}

/**
 * SAR(10,2,10)：用首个完整周期确定初始方向与极值，之后按步长递推并在转向时重置加速因子。
 * 只读取当前及历史 K 线，避免用未来数据确认转向；不足一个周期时不输出点位。
 */
function calculateParabolicSar(
  candles: readonly StockCandlestick[],
  period = 10,
  stepPercent = 2,
  maximumPercent = 10,
): IndicatorValues {
  const result = Array<number | null>(candles.length).fill(null);
  if (candles.length < period || period <= 0 || !Number.isInteger(period)) return result;

  const highs = candles.map((candle) => candle.high.toNumber());
  const lows = candles.map((candle) => candle.low.toNumber());
  const closes = candles.map((candle) => candle.close.toNumber());
  if ([...highs, ...lows, ...closes].some((value) => !Number.isFinite(value))) return result;

  const seedEnd = period - 1;
  const seedHigh = Math.max(...highs.slice(0, period));
  const seedLow = Math.min(...lows.slice(0, period));
  let bullish = closes[seedEnd]! >= closes[0]!;
  let sar = bullish ? seedLow : seedHigh;
  let extremePoint = bullish ? seedHigh : seedLow;
  const step = stepPercent / 100;
  const maximum = maximumPercent / 100;
  let acceleration = step;
  result[seedEnd] = sar;

  for (let index = seedEnd + 1; index < candles.length; index += 1) {
    sar += acceleration * (extremePoint - sar);
    if (bullish) {
      sar = Math.min(sar, lows[index - 1]!, lows[Math.max(0, index - 2)]!);
      if (lows[index]! < sar) {
        bullish = false;
        sar = extremePoint;
        extremePoint = lows[index]!;
        acceleration = step;
      } else if (highs[index]! > extremePoint) {
        extremePoint = highs[index]!;
        acceleration = Math.min(maximum, acceleration + step);
      }
    } else {
      sar = Math.max(sar, highs[index - 1]!, highs[Math.max(0, index - 2)]!);
      if (highs[index]! > sar) {
        bullish = true;
        sar = extremePoint;
        extremePoint = highs[index]!;
        acceleration = step;
      } else if (lows[index]! < extremePoint) {
        extremePoint = lows[index]!;
        acceleration = Math.min(maximum, acceleration + step);
      }
    }
    result[index] = sar;
  }
  return result;
}

function calculateBollinger(values: readonly number[], period = 20, deviations = 2): StockIndicatorLine[] {
  if (values.length < period) return [];
  const middle = calculateSimpleMovingAverage(values, period);
  const upper = Array<number | null>(values.length).fill(null);
  const lower = Array<number | null>(values.length).fill(null);
  for (let index = period - 1; index < values.length; index += 1) {
    const mean = middle[index];
    if (mean === null) continue;
    const window = values.slice(index - period + 1, index + 1);
    const variance = window.reduce((total, value) => total + (value - mean) ** 2, 0) / period;
    const deviation = Math.sqrt(variance);
    if (!Number.isFinite(deviation)) continue;
    upper[index] = mean + deviations * deviation;
    lower[index] = mean - deviations * deviation;
  }
  return [
    { indicator: "BOLL", line: "upper", values: upper },
    { indicator: "BOLL", line: "middle", values: middle },
    { indicator: "BOLL", line: "lower", values: lower },
  ];
}

function calculateBbi(values: readonly number[]): IndicatorValues {
  if (values.length < 24) return [];
  const averages = [3, 6, 12, 24].map((period) => calculateSimpleMovingAverage(values, period));
  return values.map((_value, index) => {
    const window = averages.map((average) => average[index]);
    return window.every((value): value is number => value !== null)
      ? window.reduce((total, value) => total + value, 0) / window.length
      : null;
  });
}

/** 详情页副图固定参数，避免在没有参数面板时出现同名指标口径不一致。 */
export const CANDLE_INDICATOR_PERIODS = {
  wr: { fast: 6, slow: 10 },
  cci: 14,
  dmi: { direction: 14, smoothing: 6, adxr: 6 },
  dma: { fast: 10, slow: 50, smoothing: 10 },
} as const;

/** DMA 的 AMA 只从首个有效 DDD 窗口开始计算，未满 50 根的前缀不可作为零参与均值。 */
function calculateDma(values: readonly number[]): StockIndicatorLine[] {
  const { fast, slow, smoothing } = CANDLE_INDICATOR_PERIODS.dma;
  const fastValues = calculateSimpleMovingAverage(values, fast);
  const slowValues = calculateSimpleMovingAverage(values, slow);
  const ddd = values.map((_value, index) => {
    const fastValue = fastValues[index];
    const slowValue = slowValues[index];
    return fastValue === null || slowValue === null ? null : fastValue - slowValue;
  });
  const ama = calculateSimpleMovingAverage(ddd.map((value) => value ?? Number.NaN), smoothing);
  return [
    { indicator: "DMA", line: "ddd", values: ddd },
    { indicator: "DMA", line: "ama", values: ama },
  ];
}

/** Williams %R 在区间高低点相等时返回空值，避免把无波动窗口误画成极值。 */
function calculateWilliamsRValues(candles: readonly StockCandlestick[], period: number): IndicatorValues {
  const result = Array<number | null>(candles.length).fill(null);
  for (let index = period - 1; index < candles.length; index += 1) {
    const window = candles.slice(index - period + 1, index + 1);
    const highest = Math.max(...window.map((candle) => candle.high.toNumber()));
    const lowest = Math.min(...window.map((candle) => candle.low.toNumber()));
    const range = highest - lowest;
    result[index] = range === 0 ? null : ((highest - candles[index]!.close.toNumber()) / range) * -100;
  }
  return result;
}

function calculateWilliamsR(candles: readonly StockCandlestick[]): StockIndicatorLine[] {
  return [
    { indicator: "WR", line: "wr6", values: calculateWilliamsRValues(candles, CANDLE_INDICATOR_PERIODS.wr.fast) },
    { indicator: "WR", line: "wr10", values: calculateWilliamsRValues(candles, CANDLE_INDICATOR_PERIODS.wr.slow) },
  ];
}

/** CCI 使用典型价格和平均偏差；平均偏差为零时没有可解释的偏离程度。 */
function calculateCci(candles: readonly StockCandlestick[]): IndicatorValues {
  const period = CANDLE_INDICATOR_PERIODS.cci;
  const typicalPrices = candles.map((candle) => (
    (candle.high.toNumber() + candle.low.toNumber() + candle.close.toNumber()) / 3
  ));
  const averagePrices = calculateSimpleMovingAverage(typicalPrices, period);
  const result = Array<number | null>(candles.length).fill(null);
  for (let index = period - 1; index < candles.length; index += 1) {
    const average = averagePrices[index];
    if (average === null) continue;
    const window = typicalPrices.slice(index - period + 1, index + 1);
    const meanDeviation = window.reduce((total, value) => total + Math.abs(value - average), 0) / period;
    result[index] = meanDeviation === 0 ? null : (typicalPrices[index]! - average) / (0.015 * meanDeviation);
  }
  return result;
}

/** OBV 从零开始累计，首值不携带任意绝对基准，只表达成交量方向变化。 */
function calculateObv(candles: readonly StockCandlestick[]): IndicatorValues {
  const result = Array<number | null>(candles.length).fill(null);
  if (candles.length === 0) return result;
  let obv = 0;
  result[0] = obv;
  for (let index = 1; index < candles.length; index += 1) {
    const change = candles[index]!.close.toNumber() - candles[index - 1]!.close.toNumber();
    if (change > 0) obv += candles[index]!.volume.toNumber();
    if (change < 0) obv -= candles[index]!.volume.toNumber();
    result[index] = obv;
  }
  return result;
}

/** DMI 采用 Wilder 平滑，DI 先用首个完整窗口初始化，ADX 再等待完整 DX 窗口。 */
function calculateDmi(candles: readonly StockCandlestick[]): StockIndicatorLine[] {
  const directionPeriod = CANDLE_INDICATOR_PERIODS.dmi.direction;
  const adxPeriod = CANDLE_INDICATOR_PERIODS.dmi.smoothing;
  const di1 = Array<number | null>(candles.length).fill(null);
  const di2 = Array<number | null>(candles.length).fill(null);
  const adx = Array<number | null>(candles.length).fill(null);
  const adxr = Array<number | null>(candles.length).fill(null);
  const lines = (): StockIndicatorLine[] => [
    { indicator: "DMI", line: "di1", values: di1 },
    { indicator: "DMI", line: "di2", values: di2 },
    { indicator: "DMI", line: "adx", values: adx },
    { indicator: "DMI", line: "adxr", values: adxr },
  ];
  if (candles.length <= directionPeriod) return lines();

  const trueRanges: number[] = [];
  const positiveDirections: number[] = [];
  const negativeDirections: number[] = [];
  for (let index = 1; index < candles.length; index += 1) {
    const current = candles[index]!;
    const previous = candles[index - 1]!;
    const high = current.high.toNumber();
    const low = current.low.toNumber();
    const previousHigh = previous.high.toNumber();
    const previousLow = previous.low.toNumber();
    const previousClose = previous.close.toNumber();
    trueRanges.push(Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose)));
    const upMove = high - previousHigh;
    const downMove = previousLow - low;
    positiveDirections.push(upMove > downMove && upMove > 0 ? upMove : 0);
    negativeDirections.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }

  let smoothedTrueRange = trueRanges.slice(0, directionPeriod).reduce((sum, value) => sum + value, 0);
  let smoothedPositive = positiveDirections.slice(0, directionPeriod).reduce((sum, value) => sum + value, 0);
  let smoothedNegative = negativeDirections.slice(0, directionPeriod).reduce((sum, value) => sum + value, 0);
  const dx = Array<number | null>(candles.length).fill(null);
  const setDirectionalValues = (index: number) => {
    const directionalSum = smoothedPositive + smoothedNegative;
    if (smoothedTrueRange === 0) {
      di1[index] = 0;
      di2[index] = 0;
      dx[index] = 0;
      return;
    }
    di1[index] = (smoothedPositive / smoothedTrueRange) * 100;
    di2[index] = (smoothedNegative / smoothedTrueRange) * 100;
    dx[index] = directionalSum === 0
      ? 0
      : (Math.abs(smoothedPositive - smoothedNegative) / directionalSum) * 100;
  };

  setDirectionalValues(directionPeriod);
  for (let index = directionPeriod + 1; index < candles.length; index += 1) {
    const sourceIndex = index - 1;
    smoothedTrueRange = smoothedTrueRange - smoothedTrueRange / directionPeriod + trueRanges[sourceIndex]!;
    smoothedPositive = smoothedPositive - smoothedPositive / directionPeriod + positiveDirections[sourceIndex]!;
    smoothedNegative = smoothedNegative - smoothedNegative / directionPeriod + negativeDirections[sourceIndex]!;
    setDirectionalValues(index);
  }

  const firstAdxIndex = directionPeriod + adxPeriod - 1;
  if (candles.length > firstAdxIndex) {
    const initialDx = dx.slice(directionPeriod, firstAdxIndex + 1).map((value) => value ?? 0);
    let smoothedAdx = initialDx.reduce((sum, value) => sum + value, 0) / adxPeriod;
    adx[firstAdxIndex] = smoothedAdx;
    for (let index = firstAdxIndex + 1; index < candles.length; index += 1) {
      smoothedAdx = (smoothedAdx * (adxPeriod - 1) + (dx[index] ?? 0)) / adxPeriod;
      adx[index] = smoothedAdx;
    }
  }

  const adxrPeriod = CANDLE_INDICATOR_PERIODS.dmi.adxr;
  for (let index = firstAdxIndex + adxrPeriod; index < candles.length; index += 1) {
    const current = adx[index];
    const previous = adx[index - adxrPeriod];
    if (current !== null && previous !== null) adxr[index] = (current + previous) / 2;
  }

  return lines();
}

export const RSI_PERIODS = [6, 12, 24] as const;

type RsiPeriod = typeof RSI_PERIODS[number];
type RsiLine = `rsi${RsiPeriod}`;

function calculateRsi(values: readonly number[], period: number): IndicatorValues {
  if (values.length < period + 1) return [];
  const result = Array<number | null>(values.length).fill(null);
  let gains = 0;
  let losses = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = values[index] - values[index - 1];
    gains += Math.max(change, 0);
    losses += Math.max(-change, 0);
  }
  let averageGain = gains / period;
  let averageLoss = losses / period;
  const rsi = () => averageLoss === 0
    ? averageGain === 0 ? 50 : 100
    : 100 - 100 / (1 + averageGain / averageLoss);
  result[period] = rsi();
  for (let index = period + 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    averageGain = (averageGain * (period - 1) + Math.max(change, 0)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
    result[index] = rsi();
  }
  return result;
}

function calculateRsiLines(values: readonly number[]): StockIndicatorLine[] {
  return RSI_PERIODS.flatMap((period) => {
    const rsiValues = calculateRsi(values, period);
    return rsiValues.length > 0
      ? [{ indicator: "RSI" as const, line: `rsi${period}` as const, values: rsiValues }]
      : [];
  });
}

/**
 * MACD 的金叉、死叉：DIF − DEA 由负转正为金叉、由正转负为死叉，记在转正（转负）的那一根上。
 * 差恰好为 0 的那根不算交叉，等它离开 0 再与上一个非零的方向比较；缺值的根跳过。
 */
export function calculateMacdCrosses(
  dif: readonly (number | null)[],
  dea: readonly (number | null)[],
): Array<{ index: number; kind: "golden" | "death" }> {
  const crosses: Array<{ index: number; kind: "golden" | "death" }> = [];
  let previous = 0;
  dif.forEach((value, index) => {
    const signal = dea[index];
    if (value === null || value === undefined || signal === null || signal === undefined) return;
    const sign = Math.sign(value - signal);
    if (sign === 0) return;
    if (previous !== 0 && sign !== previous) crosses.push({ index, kind: sign > 0 ? "golden" : "death" });
    previous = sign;
  });
  return crosses;
}

/** MACD(12,26,9)：DIF = EMA12 − EMA26，DEA = DIF 的 EMA9；副图头部的参数标注与计算共用这组值。 */
export const MACD_PERIODS = { fast: 12, slow: 26, signal: 9 } as const;

function calculateMacd(values: readonly number[]): StockIndicatorLine[] {
  if (values.length === 0) return [];
  const fast = calculateExponentialMovingAverage(values, MACD_PERIODS.fast);
  const slow = calculateExponentialMovingAverage(values, MACD_PERIODS.slow);
  const dif: IndicatorValues = values.map((_value, index) => (
    fast[index] === null || slow[index] === null ? null : fast[index]! - slow[index]!
  ));
  const compactDif = dif.filter((value): value is number => value !== null);
  const compactDea = calculateExponentialMovingAverage(compactDif, MACD_PERIODS.signal);
  const dea: IndicatorValues = Array<number | null>(values.length).fill(null);
  let compactIndex = 0;
  dif.forEach((value, index) => {
    if (value === null) return;
    dea[index] = compactDea[compactIndex] ?? null;
    compactIndex += 1;
  });
  const histogram = dif.map((value, index) => (
    value === null || dea[index] === null ? null : (value - dea[index]!) * 2
  ));
  return [
    { indicator: "MACD", line: "dif", values: dif },
    { indicator: "MACD", line: "dea", values: dea },
    { indicator: "MACD", line: "histogram", values: histogram },
  ];
}

/**
 * 分时 MACD 沿用 K 线参数，与 Wind 一致：只用传入的点（即图上窗口）从 0 起算，不拼窗口之前的历史；
 * 多日窗口内跨交易日连续、不重置。每天 09:30 及更早的点只是集合竞价，不参与计算、对应位置为 null，
 * Wind 把竞价并进第一分钟，计算从 09:31 开始。
 */
export function calculateIntradayMacd(
  points: readonly StockIntradayPoint[],
  assumeSorted = false,
): StockIndicatorLine[] {
  const ordered = assumeSorted ? points : normalizeIntradayPoints(points);
  const tradingIndices = ordered.flatMap((point, index) => tradingMinuteOf(CHART_MARKET, point.timeMillis).slot > 0 ? [index] : []);
  return calculateMacd(tradingIndices.map((index) => ordered[index]!.price.toNumber())).map((line) => {
    const values = Array<number | null>(ordered.length).fill(null);
    tradingIndices.forEach((index, position) => { values[index] = line.values[position] ?? null; });
    return { ...line, values };
  });
}

export const KDJ_PERIODS = { rsv: 9, k: 3, d: 3 } as const;

function calculateKdj(candles: readonly StockCandlestick[]): StockIndicatorLine[] {
  const kValues = Array<number | null>(candles.length).fill(null);
  const dValues = Array<number | null>(candles.length).fill(null);
  const jValues = Array<number | null>(candles.length).fill(null);
  let k = 50;
  let d = 50;
  for (let index = KDJ_PERIODS.rsv - 1; index < candles.length; index += 1) {
    const window = candles.slice(index - KDJ_PERIODS.rsv + 1, index + 1);
    const highest = Math.max(...window.map((candle) => candle.high.toNumber()));
    const lowest = Math.min(...window.map((candle) => candle.low.toNumber()));
    const close = candles[index]!.close.toNumber();
    const rsv = highest === lowest ? 50 : ((close - lowest) / (highest - lowest)) * 100;
    k = (2 * k + rsv) / 3;
    d = (2 * d + k) / 3;
    kValues[index] = k;
    dValues[index] = d;
    jValues[index] = 3 * k - 2 * d;
  }
  return [
    { indicator: "KDJ", line: "k", values: kValues },
    { indicator: "KDJ", line: "d", values: dValues },
    { indicator: "KDJ", line: "j", values: jValues },
  ];
}

function intradayIndicatorCandles(candles: readonly StockCandlestick[]): StockCandlestick[] {
  return [...candles]
    .sort((left, right) => left.closeTimeMillis - right.closeTimeMillis)
    .filter((candle) => tradingMinuteOf(CHART_MARKET, candle.closeTimeMillis).slot > 0);
}

export function calculateIntradayIndicatorLines(
  candles: readonly StockCandlestick[],
  pane: Exclude<IntradayPane, "volumeRatio">,
): StockIndicatorLine[] {
  const ordered = intradayIndicatorCandles(candles);
  if (ordered.length === 0) return [];
  if (pane === "KDJ") return calculateKdj(ordered);
  const points = ordered.map((candle) => ({
    timeMillis: candle.closeTimeMillis,
    price: candle.close,
    turnover: candle.turnover,
    volume: candle.volume,
  }));
  if (pane === "MACD") return calculateIntradayMacd(points, true);
  return calculateRsiLines(ordered.map((candle) => candle.close.toNumber()));
}

export function alignIntradayIndicatorLines(
  points: readonly StockIntradayPoint[],
  candles: readonly StockCandlestick[],
  lines: readonly StockIndicatorLine[],
): StockIndicatorLine[] {
  const ordered = intradayIndicatorCandles(candles);
  const candleIndexByTime = new Map(ordered.map((candle, index) => [candle.closeTimeMillis, index]));
  return lines.map((line) => ({
    ...line,
    values: points.map((point) => {
      const index = candleIndexByTime.get(tradingMinuteOf(CHART_MARKET, point.timeMillis).closeTimeMillis);
      return index === undefined ? null : line.values[index] ?? null;
    }),
  }));
}

/** K 线副图可切换的指标，顺序即详情页底部按钮的顺序。 */
export const CANDLE_PANES = ["VOL", "AMOUNT", "MACD", "RSI", "KDJ", "WR", "CCI", "OBV", "DMI", "DMA"] as const;
export type StockPane = typeof CANDLE_PANES[number];
/** 分时副图可切换的指标，顺序即切换按钮的顺序。 */
export const INTRADAY_PANES = ["volumeRatio", "MACD", "RSI", "KDJ"] as const;
export type IntradayPane = typeof INTRADAY_PANES[number];
/** 量比的基准取前 5 个交易日。 */
export const VOLUME_RATIO_BASE_DAYS = 5;
const TRADING_DAY_MINUTES = 240;
// 5 分钟 K 的首根在 09:35 收盘；缺这一根的基准日是被接口条数上限截掉了早盘，总量偏小，不能做基准。
const OPENING_BAR_SLOT = 5;

/**
 * 逐分钟计算量比，返回值与 points 一一对齐：
 * 量比 = (当日累计量 / 已开盘分钟数) / (前 N 日总量 / (N × 240))。
 * points 是主图的分钟点（按时间排序），只贡献当日累计量；basePoints 是基准日的 5 分钟 K，只用来求各日总量。
 * 每个交易日取 basePoints 里严格早于它、且含早盘的最近 N = 5 日，不足时按实际可得日数取均值，
 * 一日都没有或基准为 0 时输出 null。
 * 09:30 及更早的点只有集合竞价量，按行情终端的做法不单独成点（输出 null），竞价量并入第一分钟（09:31）累计；
 * 单独成点会让首值只有竞价量、远低于随后一分钟，画成先探底再拉起的尖刺，并把纵轴下限拉低。
 */
export function calculateIntradayVolumeRatios(
  points: readonly StockIntradayPoint[],
  basePoints: readonly StockIntradayPoint[],
): Record<"volumeRatio", IndicatorValues> {
  const volumeOf = (point: StockIntradayPoint) => {
    const volume = point.volume.toNumber();
    return Number.isFinite(volume) && volume > 0 ? volume : 0;
  };
  const baseDays = new Map<number, { total: number; complete: boolean }>();
  for (const point of basePoints) {
    const minute = tradingMinuteOf(CHART_MARKET, point.timeMillis);
    const day = baseDays.get(minute.dayStartMillis) ?? { total: 0, complete: false };
    day.total += volumeOf(point);
    day.complete ||= minute.slot <= OPENING_BAR_SLOT;
    baseDays.set(minute.dayStartMillis, day);
  }
  const baseDayStarts = [...baseDays]
    .filter(([, day]) => day.complete)
    .map(([start]) => start)
    .sort((left, right) => left - right);

  const volumeRatio: IndicatorValues = [];
  let dayStart: number | null = null;
  let total = 0;
  let perMinute = 0;
  for (const point of points) {
    const minute = tradingMinuteOf(CHART_MARKET, point.timeMillis);
    if (minute.dayStartMillis !== dayStart) {
      dayStart = minute.dayStartMillis;
      total = 0;
      const base = baseDayStarts.filter((start) => start < dayStart!).slice(-VOLUME_RATIO_BASE_DAYS);
      perMinute = base.length === 0
        ? 0
        : base.reduce((sum, start) => sum + baseDays.get(start)!.total, 0) / (base.length * TRADING_DAY_MINUTES);
    }
    total += volumeOf(point);
    volumeRatio.push(minute.slot > 0 && perMinute > 0 ? total / minute.slot / perMinute : null);
  }
  return { volumeRatio };
}

/** 成交量、成交额图固定的短期均线。 */
const VOLUME_MA_INDICATORS = ["MA5", "MA10", "MA20"] as const;

/** 将菜单选择转换为 K 线主图和副图所需的已对齐序列。 */
export function calculateStockIndicators(
  candles: readonly StockCandlestick[],
  indicators: readonly StockIndicator[],
): StockIndicatorResult {
  const values = candles.map((candle) => candle.close.toNumber());
  const volumeValues = candles.map((candle) => candle.volume.toNumber());
  const selected = new Set(indicators);
  const overlays: StockIndicatorLine[] = [];
  const volumeOverlays: StockIndicatorLine[] = [];
  const panes: StockIndicatorPane[] = [];
  // VOL 的短期均线是成交量图的固定参考线，不随主图叠加指标开关变化。
  for (const indicator of VOLUME_MA_INDICATORS) {
    const period = Number(indicator.slice(2));
    volumeOverlays.push({
      indicator,
      line: "value",
      values: calculateSimpleMovingAverage(volumeValues, period),
    });
  }
  // 长周期仍使用完整 candle 序列，不增加预热；未满窗口时跳过，已满窗口的前缀保留 null。
  STOCK_MA_INDICATORS.forEach((indicator) => {
    const period = Number(indicator.slice(2));
    if (!selected.has(indicator) || values.length < period) return;
    overlays.push({ indicator, line: "value", values: calculateSimpleMovingAverage(values, period) });
  });
  DETAIL_STOCK_EMA_INDICATORS.forEach((indicator) => {
    const period = Number(indicator.slice(3));
    if (!selected.has(indicator)) return;
    overlays.push({ indicator, line: "value", values: calculateExponentialMovingAverage(values, period) });
  });
  if (selected.has("BOLL")) overlays.push(...calculateBollinger(values));
  if (selected.has("BBI")) {
    const valuesForBbi = calculateBbi(values);
    if (valuesForBbi.length > 0) overlays.push({ indicator: "BBI", line: "value", values: valuesForBbi });
  }
  if (selected.has("SAR")) {
    const valuesForSar = calculateParabolicSar(candles);
    if (valuesForSar.some((value) => value !== null)) {
      overlays.push({ indicator: "SAR", line: "value", values: valuesForSar });
    }
  }
  if (selected.has("ENE")) overlays.push(...calculateEnvelope(values));
  // VOL（成交量，手）与成交额（turnover，元）共用一种副图：量柱 + 固定 MA5/10/20 参考线（首条为量柱本身）。
  const volumeStylePane = (
    indicator: "VOL" | "AMOUNT",
    series: number[],
    averages: StockIndicatorLine[],
  ): StockIndicatorPane => ({
    indicator,
    lines: [{ indicator, line: "value", values: series }, ...averages],
  });
  // VOL 的三条均线与上面的固定参考线是同一份数据，直接复用。
  if (selected.has("VOL")) panes.push(volumeStylePane("VOL", volumeValues, volumeOverlays));
  if (selected.has("AMOUNT")) {
    const turnovers = candles.map((candle) => candle.turnover.toNumber());
    panes.push(
      volumeStylePane(
        "AMOUNT",
        turnovers,
        VOLUME_MA_INDICATORS.map((indicator) => ({
          indicator,
          line: "value",
          values: calculateSimpleMovingAverage(turnovers, Number(indicator.slice(2))),
        })),
      ),
    );
  }
  if (selected.has("RSI")) {
    const rsiLines = calculateRsiLines(values);
    if (rsiLines.length > 0) panes.push({ indicator: "RSI", lines: rsiLines });
  }
  if (selected.has("MACD")) {
    const linesForMacd = calculateMacd(values);
    if (linesForMacd.length > 0) panes.push({ indicator: "MACD", lines: linesForMacd });
  }
  if (selected.has("KDJ") && candles.length > 0) {
    panes.push({ indicator: "KDJ", lines: calculateKdj(candles) });
  }
  if (selected.has("WR")) {
    panes.push({ indicator: "WR", lines: calculateWilliamsR(candles) });
  }
  if (selected.has("CCI")) {
    panes.push({ indicator: "CCI", lines: [{ indicator: "CCI", line: "value", values: calculateCci(candles) }] });
  }
  if (selected.has("OBV")) {
    panes.push({ indicator: "OBV", lines: [{ indicator: "OBV", line: "value", values: calculateObv(candles) }] });
  }
  if (selected.has("DMI")) panes.push({ indicator: "DMI", lines: calculateDmi(candles) });
  if (selected.has("DMA")) panes.push({ indicator: "DMA", lines: calculateDma(values) });
  return { overlays, volumeOverlays, panes };
}

/** 区间统计的一根：K 线带开盘价（数阳线阴线），分时点只有价格，最高最低都取它。 */
export interface StockRangeBar {
  open?: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: Decimal;
  turnover: Decimal;
}
export interface StockRangeStats {
  count: number;
  startPrice: Decimal;
  endPrice: Decimal;
  change: Decimal;
  /** 起始价不为正时为 null。 */
  changePercent: number | null;
  high: Decimal;
  low: Decimal;
  amplitudePercent: number | null;
  /** 成交额 ÷ 成交股数，是实际成交价、不复权；量为 0 时为 null。 */
  averagePrice: Decimal | null;
  /** 成交量（手）与成交额，选区内求和。 */
  volume: Decimal;
  turnover: Decimal;
  /** 成交量 ÷ 流通股本，没有流通股本（指数）时为 null。 */
  turnoverRate: Decimal | null;
  up: number;
  down: number;
  flat: number;
}

/**
 * 区间统计：起始价由调用方给（选区前一个周期的收盘，分时第一分钟前取昨收；前面没有数据时取首根开盘），
 * 终止价取末根收盘。涨跌幅、振幅都对起始价算，所以整天或整段选中时与行情涨跌幅一致。
 */
export function calculateRangeStats(
  bars: readonly StockRangeBar[],
  startPrice: Decimal,
  floatShares: Decimal | null | undefined,
): StockRangeStats | null {
  const last = bars[bars.length - 1];
  if (!last) return null;
  let high = bars[0]!.high,
    low = bars[0]!.low,
    volume = new Decimal(0),
    turnover = new Decimal(0),
    up = 0,
    down = 0,
    flat = 0;
  for (const bar of bars) {
    if (bar.high.gt(high)) high = bar.high;
    if (bar.low.lt(low)) low = bar.low;
    volume = volume.add(bar.volume);
    turnover = turnover.add(bar.turnover);
    if (bar.open) {
      const order = bar.close.cmp(bar.open);
      if (order > 0) up++;
      else if (order < 0) down++;
      else flat++;
    }
  }
  const base = startPrice.gt(0) ? startPrice : null;
  const percent = (value: Decimal) => (base ? value.div(base).mul(100).toNumber() : null);
  const change = last.close.sub(startPrice);
  return {
    count: bars.length,
    startPrice,
    endPrice: last.close,
    change,
    changePercent: percent(change),
    high,
    low,
    amplitudePercent: percent(high.sub(low)),
    averagePrice: calculateCandlestickAveragePrice({ turnover, volume }),
    volume,
    turnover,
    turnoverRate: calculateTurnoverRate(volume, floatShares),
    up,
    down,
    flat,
  };
}
