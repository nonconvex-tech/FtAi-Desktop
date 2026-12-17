/**
 * remote 边界上的类型（界面从 `@ftai/plugin-market/types` 引用）。
 * @module @ftai/plugin-market/types
 */

/** remote 的错误码与 `details`。 */
export interface MarketErrorDetails {
  /** 代码或行情请求的参数不合格（代码数与长度有上限，K 线根数、搜索词长度等）。 */
  'ftai-market/invalid-argument': {}
  /** 行情接口返回非 2xx；`status` 是状态码（404 表示没有这个标的或这段数据）。 */
  'ftai-market/rejected': { status: number }
  /** 行情接口不可达、超时，或发请求的账号服务不在。 */
  'ftai-market/unreachable': {}
  /** 行情接口的响应不是 JSON（如网关错误页）。 */
  'ftai-market/invalid-response': {}
  /** 快照不合格；`message` 是技术说明。 */
  'ftai-market/invalid-snapshot': { message: string }
  /** 会话不在本宿主上运行（界面要先持有它的引用；并存期对话还在 0.12 宿主时也是这个）。 */
  'ftai-market/not-live': {}
}

// 并存期界面一侧还按 0.12 的同名表取错误码与 details，由比较错误码的一方另行登记（@ftai/market-data 的 load.ts）
declare module '@ftai/plugin-sdk/host' {
  interface RemoteErrorDetailsMap extends MarketErrorDetails {}
}

/** 行情卡片快照的日志记录类型（界面解析历史时按它认）。 */
export const STOCK_CARD_RECORD = 'plugin:ftai/stock-card'

/** 任意 JSON 值：行情源推来的原始消息、快照正文。typert 要求递归类型定义在本插件的 types 子路径里。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** 服务端的 K 线周期（更长的分钟 K 由界面用 5 分钟 K 聚合）。 */
export type CandlestickInterval = 'Minute' | 'Minute5' | 'Day' | 'Week' | 'Month'

/** K 线的复权口径，即上游的 `adjust_kind`。 */
export type CandlestickAdjust = 'None' | 'Forward' | 'Backward'

/** 一次 K 线请求（`/candlesticks` 的查询参数）。 */
export interface CandlestickQuery {
  interval: CandlestickInterval
  /** 根数；服务端单次至多给 500 根。 */
  limit: number
  /** 复权口径：不复权、前复权或后复权。 */
  adjust: CandlestickAdjust
  /** 只要这一时刻（毫秒）之后的。 */
  sinceTsMillis?: number
  /** 只要这一时刻（毫秒）之前的。 */
  untilTsMillis?: number
}

/** 标的的列表数据：财报、分红、相关股票。 */
export type SecurityListKind = 'financial-reports' | 'dividends' | 'related'

/** 服务端下发的一个行情源：只认 `wss://`，证书由 `caPem` 这张私有 CA 签发。 */
export interface MarketStreamSource {
  id: string
  url: string
  caPem: string
  /** 覆盖的交易所（大写短后缀，如 `SH`）：只有这些后缀的代码订阅到这个源。 */
  exchanges: string[]
}

/** 一张行情卡片的快照（字段同旧版 `thread/stockCardSnapshot/put`；`turn` 是会话里的轮次序号）。 */
export interface StockCardSnapshotInput {
  turn: number
  /** 卡片在这一轮里的标识（界面的卡片 id 去掉轮次前缀：轮次 id 带着会话 id，分叉后会变）。 */
  cardId: string
  cardIndex: number
  schemaVersion: number
  capturedAtMillis: number
  quoteUpdatedAtMillis: number | null
  /** 卡片的行情正文（参数、交易状态、报价与各周期序列），由界面校验与解析。 */
  snapshot: { [key: string]: JsonValue }
}
