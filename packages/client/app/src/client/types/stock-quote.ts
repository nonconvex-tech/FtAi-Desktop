import type { StockInstrumentType, StockInterval, StockMarketStatus } from "@ftai/market-data";

/**
 * 聊天里行情卡片的模型：卡片参数与会话持久化的快照。会话模型（types/index）要用到它们，因此放在基础层；
 * 行情本身的模型（图表数据点、序列、报价）与接口解析在 `@ftai/market-data`，与自选插件共用。
 */

/** 卡片快照只保存四个周期；更细的周期只用于自选详情图表。 */
export type StockCardInterval = Extract<StockInterval, "intraday" | "1d" | "1w" | "1mo">;

export interface StockCardParams {
  symbol: string;
  interval: StockCardInterval;
  instrumentType: StockInstrumentType;
  [key: string]: unknown;
}

type DecimalSnapshot = string;

export interface StockQuoteSnapshot {
  instrumentType: StockInstrumentType;
  updatedAtMillis: number;
  symbol: string;
  name: string;
  price: DecimalSnapshot | null;
  change: DecimalSnapshot;
  changePercent: DecimalSnapshot;
  previousClose: DecimalSnapshot | null;
  open: DecimalSnapshot | null;
  high: DecimalSnapshot | null;
  low: DecimalSnapshot | null;
  volume: DecimalSnapshot;
  turnover: DecimalSnapshot;
}

export type StockSeriesSnapshot =
  | {
      kind: "intraday";
      points: Array<{
        timeMillis: number;
        price: DecimalSnapshot;
        turnover: DecimalSnapshot;
        /** v1 快照为兼容历史数据，仍按股持久化。 */
        volume: DecimalSnapshot;
      }>;
    }
  | {
      kind: "candlesticks";
      candles: Array<{
        openTimeMillis: number;
        closeTimeMillis: number;
        open: DecimalSnapshot;
        high: DecimalSnapshot;
        low: DecimalSnapshot;
        close: DecimalSnapshot;
        turnover: DecimalSnapshot;
        /** v1 快照为兼容历史数据，仍按股持久化。 */
        volume: DecimalSnapshot;
      }>;
    };

/** 一张卡片在首次调用时保存的完整、不可变行情。 */
export interface StockCardSnapshot {
  schemaVersion: 1;
  turnId: string;
  cardId: string;
  cardIndex: number;
  capturedAtMillis: number;
  quoteUpdatedAtMillis: number;
  params: StockCardParams;
  marketStatus: StockMarketStatus;
  quote: StockQuoteSnapshot;
  series: Record<StockCardInterval, StockSeriesSnapshot>;
}
