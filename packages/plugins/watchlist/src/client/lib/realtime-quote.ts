import {
  minuteCandleIndex,
  type OrderLevel,
  type SecurityInfo,
  STOCK_SHARES_PER_LOT,
  type StockCandleAdjust,
  type StockCandlestick,
  type StockInterval,
  type StockIntradayPoint,
  type StockSeries,
  tradingMinuteOf,
} from "@ftai/market-data";
import Decimal from "decimal.js";
import type { WatchlistItem } from "../services/watchlist-api.ts";

/**
 * 实时行情：宿主（@ftai/plugin-market）按身份向服务端取行情源并直连，渲染层把推送的报价叠加到拉取结果上。
 *
 * 拉取接口仍是数据底座：首屏、北交所等行情源不支持的代码、收盘后行情源无缓存时都只有拉取数据，
 * 交易时段内报价与图表还会每 10 秒轮询一次；实时报价只覆盖它带来的字段，缺失（上游填 0）的字段保留拉取值，
 * 两路数据按行情时间取新。图表由报价推着走最后一根，轮询负责校正已走完的 K 线和跨日切换。
 */

export interface RealtimeQuote {
  /** 与自选一致的代码形态，如 `600000.SH`。 */
  symbol: string;
  timeMillis: number;
  price: Decimal | null;
  prevClose: Decimal | null;
  change: Decimal | null;
  /** 小数形式，与拉取接口的 `change_rate` 一致（0.0198 表示 1.98%）。 */
  changeRate: Decimal | null;
  open: Decimal | null;
  high: Decimal | null;
  low: Decimal | null;
  volume: Decimal | null;
  turnover: Decimal | null;
  bids: OrderLevel[];
  asks: OrderLevel[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const REALTIME_SYMBOL_PATTERN = /^\d{6}\.(SH|SZ)$/;

/**
 * 行情源只支持沪深两市；一次订阅里混入任何不支持的代码，整个订阅都会被拒，
 * 所以北交所、港股等代码必须在这里剔除，继续走拉取。
 */
export function isRealtimeSymbol(symbol: string): boolean {
  return REALTIME_SYMBOL_PATTERN.test(symbol);
}

const EXCHANGE_SUFFIX: Record<string, string> = {
  XSHG: "SH",
  XSHE: "SZ",
  SH: "SH",
  SZ: "SZ",
};

/** 行情源回推的是 `600000.XSHG` 形态，换回自选使用的 `600000.SH`。 */
function toWatchlistSymbol(symbol: string): string | null {
  const [code, suffix] = symbol.split(".");
  const exchange = suffix ? EXCHANGE_SUFFIX[suffix.toUpperCase()] : undefined;
  return code && exchange ? `${code}.${exchange}` : null;
}

/** 上游未提供的数值填 0，价格与成交量为 0 时一律按缺失处理，不覆盖拉取值。 */
function positiveDecimal(value: unknown): Decimal | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    return null;
  return new Decimal(value);
}

function parseLevels(value: unknown): OrderLevel[] {
  if (!Array.isArray(value)) return [];
  return value.map((level) => ({
    price: isRecord(level) ? positiveDecimal(level.price) : null,
    volume: isRecord(level) ? positiveDecimal(level.volume) : null,
  }));
}

export function parseRealtimeQuote(value: unknown): RealtimeQuote | null {
  if (
    !isRecord(value) ||
    value.type !== "quote" ||
    typeof value.symbol !== "string"
  )
    return null;
  const symbol = toWatchlistSymbol(value.symbol);
  const time = value.time;
  if (
    !symbol ||
    typeof time !== "number" ||
    !Number.isSafeInteger(time) ||
    time <= 0
  )
    return null;

  const price = positiveDecimal(value.lastPrice);
  // 沪市指数的推送按手计量，其余标的（含深市指数、沪市个股）与拉取接口一样按股计；不换算的话，
  // 推送与 10 秒一次的轮询交替覆盖，成交量来回跳 100 倍。2026-11-05 盘中实测 26 个沪市指数皆如此。
  const volume = positiveDecimal(value.totalVolume)?.mul(
    value.exchange === "sse" && value.securityType === "index"
      ? STOCK_SHARES_PER_LOT
      : 1,
  ) ?? null;
  // 深市盘后定价的帧没有最新价，累计量额与盘口都只属于盘后定价，盖上去全天成交就只剩几百手，整条丢弃。
  // 集合竞价同样没有最新价，但还没有成交（量为 0），它的盘口照常采用。
  if (!price && volume) return null;
  const prevClose = positiveDecimal(value.preClosePrice);
  // 涨跌由服务端按最新价与昨收计算，两者任一缺失时算出来的值没有意义。
  const hasChange =
    price !== null &&
    prevClose !== null &&
    typeof value.change === "number" &&
    Number.isFinite(value.change) &&
    typeof value.changePercent === "number" &&
    Number.isFinite(value.changePercent);
  return {
    symbol,
    timeMillis: time,
    price,
    prevClose,
    change: hasChange ? new Decimal(value.change as number) : null,
    changeRate: hasChange
      ? new Decimal(value.changePercent as number).div(100)
      : null,
    open: positiveDecimal(value.openPrice),
    high: positiveDecimal(value.highPrice),
    low: positiveDecimal(value.lowPrice),
    volume,
    turnover: positiveDecimal(value.totalAmount),
    bids: parseLevels(value.bids),
    asks: parseLevels(value.asks),
  };
}

function amplitude(
  high: Decimal | null,
  low: Decimal | null,
  prevClose: Decimal | null,
): Decimal | null {
  return high && low && prevClose ? high.minus(low).div(prevClose) : null;
}

function toDecimal(value: WatchlistItem["prev_close"]): Decimal | null {
  if (value === null || value === undefined) return null;
  try {
    const decimal = new Decimal(value);
    return decimal.isFinite() ? decimal : null;
  } catch {
    return null;
  }
}

/**
 * 把报价叠加到自选行上。与详情一致按行情时间取新：轮询拉回的行比缓存报价新时保留拉取值，
 * 否则缓存报价重新盖上，避免每轮轮询把实时价格短暂回退成较旧的拉取值。
 * 没带详细行情的行没有时间，任何报价都比它新。
 */
export function applyQuoteToWatchlistItem(
  item: WatchlistItem,
  quote: RealtimeQuote,
): WatchlistItem {
  const itemNanos = toDecimal(item.ts_nanos);
  if (
    itemNanos &&
    quote.timeMillis < itemNanos.div(1_000_000).floor().toNumber()
  )
    return item;
  const high = quote.high ?? toDecimal(item.high);
  const low = quote.low ?? toDecimal(item.low);
  const prevClose = quote.prevClose ?? toDecimal(item.prev_close);
  const nextAmplitude =
    quote.high || quote.low || quote.prevClose
      ? amplitude(high, low, prevClose)
      : null;
  return {
    ...item,
    close: quote.price?.toString() ?? item.close,
    change_rate: quote.changeRate?.toNumber() ?? item.change_rate,
    change: quote.change?.toString() ?? item.change,
    prev_close: quote.prevClose?.toString() ?? item.prev_close,
    open: quote.open?.toString() ?? item.open,
    high: quote.high?.toString() ?? item.high,
    low: quote.low?.toString() ?? item.low,
    volume: quote.volume?.toString() ?? item.volume,
    turnover: quote.turnover?.toString() ?? item.turnover,
    amplitude: nextAmplitude?.toString() ?? item.amplitude,
    ts_nanos: new Decimal(quote.timeMillis).mul(1_000_000).toFixed(0),
  };
}

function sumVolume(levels: readonly OrderLevel[]): Decimal {
  return levels.reduce(
    (sum, level) => sum.plus(level.volume ?? 0),
    new Decimal(0),
  );
}

/**
 * 报价带的盘口：五档、委差与委比，三者同源。没带有效盘口时为 null，调用方沿用拉取值。
 * 上游没有盘口时也可能回一组全 0 档位（解析后全为 null），只认至少一档有价的才算带盘口，否则会把拉取到的五档清空；
 * 单边有价（涨跌停封板）仍算带盘口。有价但各档量合计为 0 时委比无从计算，同样不算。
 */
export function quoteOrderBook(quote: RealtimeQuote) {
  const bidVolume = sumVolume(quote.bids);
  const askVolume = sumVolume(quote.asks);
  const bookVolume = bidVolume.plus(askVolume);
  if (!quote.bids.concat(quote.asks).some((level) => level.price !== null) || bookVolume.isZero()) return null;
  return {
    bids: quote.bids,
    asks: quote.asks,
    orderDiff: bidVolume.minus(askVolume),
    bidAskRatio: bidVolume.minus(askVolume).div(bookVolume),
  };
}

/** 把报价叠加到标的信息上。标的信息带行情时间，比它旧的报价（断线前缓存的最后一笔）不覆盖新拉到的数据。 */
export function applyQuoteToSecurityInfo(info: SecurityInfo, quote: RealtimeQuote): SecurityInfo {
  if (quote.timeMillis < info.updatedAtMillis) return info;
  const high = quote.high ?? info.high;
  const low = quote.low ?? info.low;
  const prevClose = quote.prevClose ?? info.prev_close;
  return {
    ...info,
    updatedAtMillis: quote.timeMillis,
    ts_nanos: new Decimal(quote.timeMillis).mul(1_000_000).toFixed(0),
    close: quote.price ?? info.close,
    change: quote.change ?? info.change,
    change_rate: quote.changeRate ?? info.change_rate,
    prev_close: prevClose,
    open: quote.open ?? info.open,
    high,
    low,
    volume: quote.volume ?? info.volume,
    turnover: quote.turnover ?? info.turnover,
    amplitude: amplitude(high, low, prevClose) ?? info.amplitude,
    bid_ask_ratio: quoteOrderBook(quote)?.bidAskRatio ?? info.bid_ask_ratio,
  };
}

type Amounts = Pick<StockIntradayPoint, "volume" | "turnover">;

/**
 * 当前这根的成交量与成交额。推送给的是当日累计（单位与接口一致：股、元），当日各根之和恰为累计值，
 * 所以当前这根 = 累计 − 当日更早各根之和，不需要另记上一笔报价。缺字段时沿用被替换那根的值。
 */
function currentAmounts<T extends Amounts>(
  earlier: readonly T[],
  time: (item: T) => number,
  dayStartMillis: number,
  quote: RealtimeQuote,
  replaced: T | null,
): Amounts {
  let volume = new Decimal(0);
  let turnover = new Decimal(0);
  for (
    let index = earlier.length - 1;
    index >= 0 && time(earlier[index]!) > dayStartMillis;
    index -= 1
  ) {
    volume = volume.plus(earlier[index]!.volume);
    turnover = turnover.plus(earlier[index]!.turnover);
  }
  return {
    volume: quote.volume
      ? Decimal.max(0, quote.volume.div(STOCK_SHARES_PER_LOT).minus(volume))
      : replaced?.volume ?? new Decimal(0),
    turnover: quote.turnover
      ? Decimal.max(0, quote.turnover.minus(turnover))
      : replaced?.turnover ?? new Decimal(0),
  };
}

function applyQuoteToCandles(
  candles: readonly StockCandlestick[],
  interval: StockInterval,
  quote: RealtimeQuote,
  price: Decimal,
): StockCandlestick[] | null {
  const last = candles[candles.length - 1];
  const minute = tradingMinuteOf(quote.timeMillis);
  if (
    !last ||
    last.closeTimeMillis <= minute.dayStartMillis ||
    minute.closeTimeMillis < last.closeTimeMillis
  )
    return null;
  const index = minuteCandleIndex(minute.slot, interval);
  if (index === null) {
    // 日及以上周期：最后一根就是含当日的这根。日 K 的量额即当日累计；周 K、月 K 拆不出当日之前的部分，量额留给轮询。
    const daily = interval === "1d";
    return [
      ...candles.slice(0, -1),
      {
        ...last,
        closeTimeMillis: minute.closeTimeMillis,
        high: Decimal.max(last.high, quote.high ?? price),
        low: Decimal.min(last.low, quote.low ?? price),
        close: price,
        volume:
          daily && quote.volume
            ? quote.volume.div(STOCK_SHARES_PER_LOT)
            : last.volume,
        turnover: daily && quote.turnover ? quote.turnover : last.turnover,
      },
    ];
  }
  const sameCandle =
    index ===
    minuteCandleIndex(tradingMinuteOf(last.closeTimeMillis).slot, interval);
  const earlier = sameCandle ? candles.slice(0, -1) : candles;
  const amounts = currentAmounts(
    earlier,
    (candle) => candle.closeTimeMillis,
    minute.dayStartMillis,
    quote,
    sameCandle ? last : null,
  );
  if (sameCandle) {
    return [
      ...earlier,
      {
        ...last,
        ...amounts,
        closeTimeMillis: minute.closeTimeMillis,
        high: Decimal.max(last.high, price),
        low: Decimal.min(last.low, price),
        close: price,
      },
    ];
  }
  // 新开一根时去掉最早一根，保持根数与接口返回一致：用户缩放过的百分比窗口不会随根数增减来回跳。
  return [
    ...earlier.slice(1),
    {
      ...amounts,
      openTimeMillis: minute.closeTimeMillis - 60_000,
      closeTimeMillis: minute.closeTimeMillis,
      open: price,
      high: price,
      low: price,
      close: price,
    },
  ];
}

function applyQuoteToPoints(
  points: readonly StockIntradayPoint[],
  quote: RealtimeQuote,
  price: Decimal,
): StockIntradayPoint[] | null {
  const last = points[points.length - 1];
  const minute = tradingMinuteOf(quote.timeMillis);
  if (
    !last ||
    last.timeMillis <= minute.dayStartMillis ||
    minute.closeTimeMillis < last.timeMillis
  )
    return null;
  const sameMinute = minute.closeTimeMillis === last.timeMillis;
  const earlier = sameMinute ? points.slice(0, -1) : points;
  return [
    ...earlier,
    {
      ...currentAmounts(
        earlier,
        (point) => point.timeMillis,
        minute.dayStartMillis,
        quote,
        sameMinute ? last : null,
      ),
      timeMillis: minute.closeTimeMillis,
      price,
    },
  ];
}

/**
 * 把报价并入图表：分时与分钟 K 更新当前这一分钟（或新开一根），日/周/月 K 更新含当日的最后一根。
 * 接口只返回已走完的分钟，正在走的这一分钟完全由报价补出。
 *
 * 只处理最后一根已属于当日的序列：开盘前拉到的还是上一交易日，等轮询换成当日数据再接着推，
 * 不拿集合竞价的报价凭空开出新的一天。比最后一根还旧的报价（断线前缓存的最后一笔）不覆盖。
 * 不适用时原样返回同一个对象，图表不必重绘。
 * 后复权 K 线的价格按上市首日的口径放大过，实时报价是实际成交价，接上会让最后一根跳变，所以不接，只靠轮询刷新；
 * 前复权的最新一根就是实际价，不复权更不用说。分时总是实际价，不看 `adjust`。
 */
export function applyQuoteToSeries(
  series: StockSeries,
  interval: StockInterval,
  quote: RealtimeQuote,
  adjust: StockCandleAdjust = "Forward",
): StockSeries {
  const price = quote.price;
  if (!price) return series;
  if (series.kind === "intraday") {
    const points = applyQuoteToPoints(series.points, quote, price);
    return points ? { kind: "intraday", points } : series;
  }
  if (adjust === "Backward") return series;
  const candles = applyQuoteToCandles(series.candles, interval, quote, price);
  return candles ? { kind: "candlesticks", candles } : series;
}
