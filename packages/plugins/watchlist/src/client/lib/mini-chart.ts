/**
 * 小窗盯盘的大图与小图（方案 A）：分时点、日 K 与均线换成画图用的普通数字和纵轴范围。纯计算，不依赖界面。
 * @module @ftai/plugin-watchlist/client/lib/mini-chart
 */
import {
  STOCK_SHARES_PER_LOT,
  type StockCandlestick,
  type StockIntradayPoint,
  tradingMinuteOf,
} from "@ftai/market-data";

/** 沪深一个交易日的分钟槽数（9:30–11:30、13:00–15:00，含开盘那一分钟）。 */
export const INTRADAY_SLOTS = 241;
/** 日 K 大图的根数（约三个月）。 */
export const KLINE_COUNT = 60;
/** 小图日 K 每根占的宽度（px）：最窄 108px 放 16 根，小窗拉宽时按宽度多放，最多 KLINE_COUNT 根。 */
export const MINI_KLINE_WIDTH = 108 / 16;
/** 均线的窗口（日）。 */
export const MA_WINDOWS = [5, 10, 20] as const;
export type MaWindow = (typeof MA_WINDOWS)[number];
/** 取日 K 时多取的根数：最长窗口减一，画出来的第一根也有均线。 */
export const MA_PREHEAT = Math.max(...MA_WINDOWS) - 1;
/** 各窗口按 K 线逐根对齐的均线值；窗口没攒满的位置为 null。 */
export type MovingAverages = Partial<Record<MaWindow, readonly (number | null)[]>>;

/** 各窗口的收盘价简单均线，只留最后 `count` 根对应的值，与画出来的 K 线逐根对齐。 */
export function movingAverages(candles: readonly StockCandlestick[], count: number): MovingAverages {
  const closes = candles.map((candle) => candle.close.toNumber());
  return Object.fromEntries(MA_WINDOWS.map((window) => [
    window,
    closes
      .map((_, index) => index + 1 < window
        ? null
        : closes.slice(index + 1 - window, index + 1).reduce((sum, close) => sum + close, 0) / window)
      .slice(-count),
  ]));
}

const SHANGHAI_DATE_FORMATTER = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** K 线所属的上海交易日 `YYYY-MM-DD`。 */
export function candleTradeDate(candle: Pick<StockCandlestick, 'closeTimeMillis'>): string {
  const parts = Object.fromEntries(
    SHANGHAI_DATE_FORMATTER.formatToParts(candle.closeTimeMillis).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export interface IntradayPlot {
  prices: number[];
  /** 每个点的时刻（毫秒），悬停读数用。 */
  times: number[];
  /** 均价线；指数没有成交均价，全为 null。 */
  vwap: (number | null)[];
  volumes: number[];
  /** 每分钟相对上一分钟（首点相对昨收）涨没涨，给成交量柱着色。 */
  rising: boolean[];
  /** 每个点所在的横轴槽（从 0 起），与 prices 一一对应。 */
  xs: number[];
  /** 横轴的槽数：盘中只画到当前分钟。 */
  slots: number;
  /** 纵轴中线（昨收）与上下对称的半幅：最高刻度 reference + span，最低 reference - span。 */
  reference: number;
  span: number;
}

/**
 * 分时：以昨收为中线上下对称，半幅取价格与均价离昨收最远的距离再留 8% 边。
 * 均价按当日累计成交额 ÷ 累计成交股数算（与详情图同口径，量的单位是手）。
 */
export function intradayPlot(
  points: readonly StockIntradayPoint[],
  previousClose: number | null,
  withVwap: boolean,
): IntradayPlot | null {
  if (!points.length) return null;
  const prices = points.map((point) => point.price.toNumber());
  const reference =
    previousClose !== null && previousClose > 0 ? previousClose : prices[0]!;
  let amount = 0,
    lots = 0;
  const vwap = points.map((point) => {
    if (!withVwap) return null;
    amount += point.turnover.toNumber();
    lots += point.volume.toNumber();
    return lots > 0 ? amount / (lots * STOCK_SHARES_PER_LOT) : null;
  });
  let far = 0;
  for (const value of [...prices, ...vwap])
    if (value !== null && Number.isFinite(value))
      far = Math.max(far, Math.abs(value - reference));
  return {
    prices,
    times: points.map((point) => point.timeMillis),
    vwap,
    volumes: points.map((point) => point.volume.toNumber()),
    rising: prices.map((price, index) => price >= (index ? prices[index - 1]! : reference)),
    // 沪深按时间落到所在分钟的槽上（与详情图同口径）：冷门股缺了几分钟、或实时推送跨分钟只补一个点时，
    // 后面的点不会往左挤。点数超过 241 的（港股等更长的交易日）没有沪深的时段可对，仍按下标铺满。
    // ponytail: 只认沪深时段；要按市场画真实时段时改用交易时段表。
    xs: points.map((point, index) =>
      points.length > INTRADAY_SLOTS ? index : tradingMinuteOf(point.timeMillis).slot,
    ),
    slots: Math.max(points.length, INTRADAY_SLOTS),
    reference,
    span: far > 0 ? far * 1.08 : reference * 0.01 || 1,
  };
}

/** 日 K 的纵轴范围：K 线的最高、最低与各均线一起取，均线不出界。 */
export function klineRange(
  candles: readonly StockCandlestick[],
  averages: MovingAverages = {},
): { high: number; low: number } | null {
  if (!candles.length) return null;
  let high = -Infinity,
    low = Infinity;
  for (const candle of candles) {
    high = Math.max(high, candle.high.toNumber());
    low = Math.min(low, candle.low.toNumber());
  }
  for (const line of Object.values(averages))
    for (const value of line ?? [])
      if (value !== null) {
        high = Math.max(high, value);
        low = Math.min(low, value);
      }
  // 一字板等最高等于最低时撑开一点，避免除以零
  return high > low ? { high, low } : { high: high + 0.01, low: low - 0.01 };
}

/**
 * 日 K 时间轴的月份刻度，文字左对齐在刻度上：第一根 K 线标它所在的「年/月」，之后每月第一根 K 线标两位月份（一月写「年/月」）。
 * 第一个月初离左端不足 `wide` 根时，左端的标签让给月初并带上年份。离右边不足 `narrow`（两位月份）或 `wide`（年/月）根的刻度放不下文字，不标。
 * 只有数字，中英文一样，不走语言相关的日期格式。
 */
export function monthTicks(
  dates: readonly string[],
  narrow = 3,
  wide = 8,
): { index: number; label: string }[] {
  if (!dates.length) return [];
  const ticks: { index: number; label: string }[] = [
    { index: 0, label: dates[0]!.slice(0, 7).replace("-", "/") },
  ];
  for (let index = 1; index < dates.length; index++) {
    const [year, month] = dates[index]!.split("-");
    if (month === dates[index - 1]!.slice(5, 7)) continue;
    const first = ticks[0]!.index === 0 && index < wide;
    if (first) ticks.shift();
    const label = first || month === "01" ? `${year}/${month}` : month!;
    // ponytail: 按根数估文字宽度（最窄的小窗一根约 4px），不随小窗变宽多标；要按像素排布时改成测量文字
    if (index <= dates.length - (label.length > 2 ? wide : narrow)) ticks.push({ index, label });
  }
  return ticks;
}

/**
 * 悬停位置对应的点：fraction 是指针在大图横向的位置（0–1），点画在槽中间（xs + 0.5）。
 * xs 升序，取横向离指针最近的点；分时盘中只画到当前分钟，指针在右侧空白处时落到最后一个点。
 */
export function nearestPoint(xs: readonly number[], slots: number, fraction: number): number | null {
  if (!xs.length) return null;
  const target = fraction * slots - 0.5;
  let best = 0;
  for (let index = 1; index < xs.length; index++)
    // 正好在两点中间（日 K 两根的分界）时取右边那根，与「指针落在哪根的格子里」一致
    if (Math.abs(xs[index]! - target) <= Math.abs(xs[best]! - target)) best = index;
  return best;
}

