import Decimal from "decimal.js";
import {
  createMarketData,
  marketOfSymbol,
  resolveMarketStatus,
  StockMarketError,
  type MarketDefinition,
  type StockInstrumentType,
  type StockMarketStatus,
  type StockQuote,
  type StockSeries,
} from "@ftai/market-data";
import { logger } from "@/lib/logger";
import { isRecord } from "@/lib/utils";
import { ftaiMarket } from "./rust/market.rust";
import type {
  StockCardInterval,
  StockCardParams,
  StockCardSnapshot,
  StockQuoteSnapshot,
  StockSeriesSnapshot,
} from "@/types/stock-quote";

/**
 * 聊天里行情卡片的行情：卡片参数、首次调用时保存的快照与恢复，以及绑定到本应用宿主连接的行情加载。
 * 行情接口的解析与加载本身在 `@ftai/market-data`，与自选插件共用；请求经宿主的行情插件（@ftai/plugin-market）发出。
 */

export const STOCK_INTERVALS: readonly StockCardInterval[] = ["intraday", "1d", "1w", "1mo"];
const STOCK_INSTRUMENT_TYPES: readonly StockInstrumentType[] = ["stock", "index"];

/** 失败日志带 `[stock-market]` 前缀，主动取消不记。 */
const market = createMarketData({
  remote: ftaiMarket,
  logger: {
    warn: (message, details) => logger.warn(`[stock-market] ${message}`, details),
    debug: (message, details) => logger.debug(`[stock-market] ${message}`, details),
  },
});

export const { loadStockQuote, loadStockSeries } = market;

function isStockInterval(value: unknown): value is StockCardInterval {
  return typeof value === "string" && STOCK_INTERVALS.includes(value as StockCardInterval);
}

function isStockInstrumentType(value: unknown): value is StockInstrumentType {
  return typeof value === "string" && STOCK_INSTRUMENT_TYPES.includes(value as StockInstrumentType);
}

/** 旧消息未携带 instrumentType，继续按股票渲染，避免历史会话中的卡片失效。 */
export function parseStockCardParams(value: unknown): StockCardParams | null {
  if (!isRecord(value)) return null;
  const symbol = typeof value.symbol === "string" ? value.symbol.trim() : "";
  if (!symbol || symbol.length > 32 || !isStockInterval(value.interval)) return null;
  const instrumentType = value.instrumentType ?? "stock";
  if (!isStockInstrumentType(instrumentType)) return null;
  return {
    ...value,
    symbol,
    interval: value.interval,
    instrumentType,
  };
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new StockMarketError(`Invalid market field: ${key}`);
  return value;
}

function requiredMillis(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new StockMarketError(`Invalid market timestamp field: ${key}`);
  }
  return value;
}

function positiveMillis(record: Record<string, unknown>, key: string): number {
  const value = requiredMillis(record, key);
  if (value <= 0) throw new StockMarketError(`Invalid market timestamp field: ${key}`);
  return value;
}

function snapshotDecimal(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new StockMarketError(`Invalid market snapshot decimal field: ${key}`);
  }
  try {
    const decimal = new Decimal(value);
    if (!decimal.isFinite()) throw new Error("not finite");
    return value;
  } catch {
    throw new StockMarketError(`Invalid market snapshot decimal field: ${key}`);
  }
}

function nullableSnapshotDecimal(record: Record<string, unknown>, key: string): string | null {
  return record[key] === null ? null : snapshotDecimal(record, key);
}

function parseArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new StockMarketError(`Invalid ${label} response`);
  return value;
}

function serializeQuote(quote: StockQuote): StockQuoteSnapshot {
  return {
    instrumentType: quote.instrumentType,
    updatedAtMillis: quote.updatedAtMillis,
    symbol: quote.symbol,
    name: quote.name,
    price: quote.price?.toString() ?? null,
    change: quote.change.toString(),
    changePercent: quote.changePercent.toString(),
    previousClose: quote.previousClose?.toString() ?? null,
    open: quote.open?.toString() ?? null,
    high: quote.high?.toString() ?? null,
    low: quote.low?.toString() ?? null,
    volume: quote.volume.toString(),
    turnover: quote.turnover.toString(),
  };
}

/** 快照里的成交量按股存（与接口同口径），读回时按代码所属市场的每手股数换回手。 */
function serializeSeries(series: StockSeries, lotSize: number): StockSeriesSnapshot {
  if (series.kind === "intraday") {
    return {
      kind: "intraday",
      points: series.points.map((point) => ({
        timeMillis: point.timeMillis,
        price: point.price.toString(),
        turnover: point.turnover.toString(),
        volume: point.volume.mul(lotSize).toString(),
      })),
    };
  }
  return {
    kind: "candlesticks",
    candles: series.candles.map((candle) => ({
      openTimeMillis: candle.openTimeMillis,
      closeTimeMillis: candle.closeTimeMillis,
      open: candle.open.toString(),
      high: candle.high.toString(),
      low: candle.low.toString(),
      close: candle.close.toString(),
      turnover: candle.turnover.toString(),
      volume: candle.volume.mul(lotSize).toString(),
    })),
  };
}

export function createStockCardSnapshot(
  turnId: string,
  cardId: string,
  cardIndex: number,
  params: StockCardParams,
  quote: StockQuote,
  series: ReadonlyMap<StockCardInterval, StockSeries>,
  capturedAtMillis = Date.now(),
): StockCardSnapshot | null {
  // 不属于已登记市场的代码取不到行情，也就没有快照
  const market = marketOfSymbol(params.symbol);
  if (!market) return null;
  const serializedSeries = {} as Record<StockCardInterval, StockSeriesSnapshot>;
  for (const interval of STOCK_INTERVALS) {
    const value = series.get(interval);
    if (!value) return null;
    serializedSeries[interval] = serializeSeries(value, market.lotSize);
  }
  return {
    schemaVersion: 1,
    turnId,
    cardId,
    cardIndex,
    capturedAtMillis,
    quoteUpdatedAtMillis: quote.updatedAtMillis,
    params: {
      symbol: params.symbol,
      interval: params.interval,
      instrumentType: params.instrumentType,
    },
    marketStatus: resolveMarketStatus(market, quote.updatedAtMillis, capturedAtMillis),
    quote: serializeQuote(quote),
    series: serializedSeries,
  };
}

function parseQuoteSnapshot(value: unknown): StockQuoteSnapshot {
  if (!isRecord(value)) throw new StockMarketError("Invalid stock-card quote snapshot");
  if (!isStockInstrumentType(value.instrumentType)) {
    throw new StockMarketError("Invalid stock-card quote instrument type");
  }
  return {
    instrumentType: value.instrumentType,
    updatedAtMillis: positiveMillis(value, "updatedAtMillis"),
    symbol: requiredString(value, "symbol"),
    name: requiredString(value, "name"),
    price: nullableSnapshotDecimal(value, "price"),
    change: snapshotDecimal(value, "change"),
    changePercent: snapshotDecimal(value, "changePercent"),
    previousClose: nullableSnapshotDecimal(value, "previousClose"),
    open: nullableSnapshotDecimal(value, "open"),
    high: nullableSnapshotDecimal(value, "high"),
    low: nullableSnapshotDecimal(value, "low"),
    volume: snapshotDecimal(value, "volume"),
    turnover: snapshotDecimal(value, "turnover"),
  };
}

function parseSeriesSnapshot(value: unknown, interval: StockCardInterval): StockSeriesSnapshot {
  if (!isRecord(value)) throw new StockMarketError(`Invalid ${interval} stock-card snapshot`);
  if (interval === "intraday") {
    if (value.kind !== "intraday") throw new StockMarketError("Invalid intraday snapshot kind");
    return {
      kind: "intraday",
      points: parseArray(value.points, "intraday snapshot").map((entry) => {
        if (!isRecord(entry)) throw new StockMarketError("Invalid intraday snapshot item");
        return {
          timeMillis: positiveMillis(entry, "timeMillis"),
          price: snapshotDecimal(entry, "price"),
          turnover: snapshotDecimal(entry, "turnover"),
          volume: snapshotDecimal(entry, "volume"),
        };
      }),
    };
  }
  if (value.kind !== "candlesticks") throw new StockMarketError("Invalid candle snapshot kind");
  return {
    kind: "candlesticks",
    candles: parseArray(value.candles, "candlestick snapshot").map((entry) => {
      if (!isRecord(entry)) throw new StockMarketError("Invalid candlestick snapshot item");
      return {
        openTimeMillis: positiveMillis(entry, "openTimeMillis"),
        closeTimeMillis: positiveMillis(entry, "closeTimeMillis"),
        open: snapshotDecimal(entry, "open"),
        high: snapshotDecimal(entry, "high"),
        low: snapshotDecimal(entry, "low"),
        close: snapshotDecimal(entry, "close"),
        turnover: snapshotDecimal(entry, "turnover"),
        volume: snapshotDecimal(entry, "volume"),
      };
    }),
  };
}

/** session JSON 和 rollout 都是不可信持久化输入，恢复前统一做严格结构校验。 */
export function parseStockCardSnapshot(value: unknown): StockCardSnapshot | null {
  try {
    if (!isRecord(value) || value.schemaVersion !== 1) return null;
    const params = parseStockCardParams(value.params);
    if (!params || typeof value.turnId !== "string" || !value.turnId
      || typeof value.cardId !== "string" || !value.cardId
      || typeof value.cardIndex !== "number" || !Number.isSafeInteger(value.cardIndex)
      || value.cardIndex < 0 || value.cardIndex > 1024 || !isRecord(value.series)) return null;
    const seriesRecord = value.series;
    const capturedAtMillis = positiveMillis(value, "capturedAtMillis");
    const quoteUpdatedAtMillis = positiveMillis(value, "quoteUpdatedAtMillis");
    const quote = parseQuoteSnapshot(value.quote);
    if (quote.updatedAtMillis !== quoteUpdatedAtMillis
      || quote.symbol !== params.symbol
      || quote.instrumentType !== params.instrumentType) return null;
    const marketStatuses: readonly StockMarketStatus[] = ["preOpen", "trading", "lunchBreak", "closed"];
    if (!marketStatuses.includes(value.marketStatus as StockMarketStatus)) return null;
    const series = Object.fromEntries(
      STOCK_INTERVALS.map((interval) => [interval, parseSeriesSnapshot(seriesRecord[interval], interval)]),
    ) as Record<StockCardInterval, StockSeriesSnapshot>;
    return {
      schemaVersion: 1,
      turnId: value.turnId,
      cardId: value.cardId,
      cardIndex: value.cardIndex,
      capturedAtMillis,
      quoteUpdatedAtMillis,
      params,
      marketStatus: value.marketStatus as StockMarketStatus,
      quote,
      series,
    };
  } catch {
    return null;
  }
}

export function stockQuoteFromSnapshot(snapshot: StockCardSnapshot): StockQuote {
  const quote = snapshot.quote;
  const decimal = (value: string) => new Decimal(value);
  return {
    ...quote,
    price: quote.price === null ? null : decimal(quote.price),
    change: decimal(quote.change),
    changePercent: decimal(quote.changePercent),
    previousClose: quote.previousClose === null ? null : decimal(quote.previousClose),
    open: quote.open === null ? null : decimal(quote.open),
    high: quote.high === null ? null : decimal(quote.high),
    low: quote.low === null ? null : decimal(quote.low),
    volume: decimal(quote.volume),
    turnover: decimal(quote.turnover),
  };
}

/** 快照所属的市场（按卡片代码）；只会为已登记市场的代码写快照，认不出时按快照不合法处理。 */
function snapshotMarket(snapshot: StockCardSnapshot): MarketDefinition {
  const market = marketOfSymbol(snapshot.params.symbol);
  if (!market) throw new StockMarketError("Unsupported stock-card snapshot symbol");
  return market;
}

export function stockSeriesFromSnapshot(
  snapshot: StockCardSnapshot,
  interval: StockCardInterval,
): StockSeries {
  const value = snapshot.series[interval];
  const { lotSize } = snapshotMarket(snapshot);
  const decimal = (entry: string) => new Decimal(entry);
  if (value.kind === "intraday") {
    return {
      kind: "intraday",
      points: value.points.map((point) => ({
        timeMillis: point.timeMillis,
        price: decimal(point.price),
        turnover: decimal(point.turnover),
        volume: decimal(point.volume).div(lotSize),
      })),
    };
  }
  return {
    kind: "candlesticks",
    candles: value.candles.map((candle) => ({
      openTimeMillis: candle.openTimeMillis,
      closeTimeMillis: candle.closeTimeMillis,
      open: decimal(candle.open),
      high: decimal(candle.high),
      low: decimal(candle.low),
      close: decimal(candle.close),
      turnover: decimal(candle.turnover),
      volume: decimal(candle.volume).div(lotSize),
    })),
  };
}
