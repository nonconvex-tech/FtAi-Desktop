/**
 * 市场注册表：每个市场的静态交易规则（时区、交易时段、交易日的星期、每手股数、币种、代码后缀、价格位数）。
 * 行情的时间轴、单位与代码换算都从这里取，界面与加载逻辑不再写死某个市场的常量。
 *
 * 为什么放在桌面端而不是由服务端下发：聊天历史里的行情卡片离线时也要按交易时段画分时轴，
 * 而新增市场本来就要随桌面版发布（推送解析与界面适配）。服务端为交易状态与缓存另有一份同样的时段，新增市场时两边各加一份。
 * 数据能力（有没有盘口、财报等）不在这里：它随标的由服务端下发（见 `SecurityInfo.capabilities`）。
 * @module @ftai/market-data/markets
 */

/** 市场标识，与服务端 `/api/v2/market` 的 `market` 字段一致。 */
export type MarketId = 'cn' | 'us'

/** 一个常规交易时段，当地时间自 0 点起的分钟数，左闭右闭（收盘那一分钟属于本时段）。 */
export interface TradingSession {
  open: number
  close: number
}

/** 市场里的一个交易所（代码后缀）。 */
export interface MarketExchange {
  /** 代码里使用的短后缀，如 `SH`。 */
  suffix: string
  /** 同一交易所的其他写法（行情源推送、服务端内部用的长后缀），如 `XSHG`。 */
  aliases: readonly string[]
  /** 代码部分（后缀之前）的格式。 */
  code: RegExp
}

export interface MarketDefinition {
  id: MarketId
  /** IANA 时区；夏令时由时区数据处理。 */
  timeZone: string
  /** 常规交易时段，按时间先后排列、互不重叠。 */
  sessions: readonly TradingSession[]
  /** 交易日的星期（0 为周日）。节假日只有服务端的交易日历知道，这里不管。 */
  weekdays: readonly number[]
  /** 每手股数：行情接口的成交量单位为股，界面按手显示。 */
  lotSize: number
  /** ISO 4217 币种。 */
  currency: string
  exchanges: readonly MarketExchange[]
  /**
   * 标的信息里 `ts_nanos` 的含义：`response` 是服务端生成响应的时刻，休市后仍往后走，显示时收到最近一段的收盘；
   * `trade` 是这笔价格自己的时刻（可能在常规时段之外），原样显示。
   */
  quoteTime: 'response' | 'trade'
  /** 价格小数位：按服务端标的类型（`stock`、`etf`、`index` 等），表外的类型用 `default`。 */
  priceDecimals: { default: number; byType: Readonly<Record<string, number>> }
}

const hm = (hour: number, minute: number): number => hour * 60 + minute

const SIX_DIGITS = /^\d{6}$/

const CN: MarketDefinition = {
  id: 'cn',
  timeZone: 'Asia/Shanghai',
  // 集合竞价不单独成段：9:30 之前的数据并入 9:30 那一分钟（见 trading-clock 的 tradingMinuteOf）
  sessions: [{ open: hm(9, 30), close: hm(11, 30) }, { open: hm(13, 0), close: hm(15, 0) }],
  weekdays: [1, 2, 3, 4, 5],
  lotSize: 100,
  currency: 'CNY',
  quoteTime: 'response',
  exchanges: [
    { suffix: 'SH', aliases: ['XSHG'], code: SIX_DIGITS },
    { suffix: 'SZ', aliases: ['XSHE'], code: SIX_DIGITS },
    { suffix: 'BJ', aliases: ['BJSE'], code: SIX_DIGITS },
  ],
  // LOF、转债等品种暂按两位，需要时在这里加
  priceDecimals: { default: 2, byType: { etf: 3 } },
}

const US: MarketDefinition = {
  id: 'us',
  timeZone: 'America/New_York',
  // 只列常规时段；盘前、盘后与夜盘也有报价，但不画进分时轴
  sessions: [{ open: hm(9, 30), close: hm(16, 0) }],
  weekdays: [1, 2, 3, 4, 5],
  // 按股显示
  lotSize: 1,
  currency: 'USD',
  quoteTime: 'trade',
  // 不区分交易所，统一一个后缀；股份类别用点隔开（BRK.B）
  exchanges: [{ suffix: 'US', aliases: [], code: /^[A-Z]+(?:\.[A-Z]+)*$/ }],
  priceDecimals: { default: 2, byType: {} },
}

/** 应用的本土市场：一直开放，标题栏的同步时间也按它的当地时间显示。 */
export const HOME_MARKET: MarketDefinition = CN

/** 按登记顺序排列，本土市场在最前。 */
export const MARKETS: Readonly<Record<MarketId, MarketDefinition>> = { cn: CN, us: US }

const MARKET_LIST: readonly MarketDefinition[] = Object.values(MARKETS)

export function isMarketId(value: unknown): value is MarketId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(MARKETS, value)
}

/** 拆开的代码：所属市场、交易所与代码部分；`symbol` 为短后缀的标准写法（如 `600000.SH`）。 */
export interface MarketSymbol {
  market: MarketDefinition
  exchange: MarketExchange
  code: string
  symbol: string
}

/**
 * 解析 `代码.后缀`：后缀认短写与长写、不分大小写，代码部分须符合该交易所的格式。
 * 不属于任何已登记市场或格式不对时为 null。
 */
export function parseMarketSymbol(symbol: string): MarketSymbol | null {
  const dot = symbol.lastIndexOf('.')
  if (dot <= 0) return null
  const code = symbol.slice(0, dot)
  const suffix = symbol.slice(dot + 1).toUpperCase()
  for (const market of MARKET_LIST) {
    const exchange = market.exchanges.find((item) => item.suffix === suffix || item.aliases.includes(suffix))
    if (exchange) return exchange.code.test(code) ? { market, exchange, code, symbol: `${code}.${exchange.suffix}` } : null
  }
  return null
}

/** 代码所属的市场；不属于已登记市场或格式不对时为 null。 */
export function marketOfSymbol(symbol: string): MarketDefinition | null {
  return parseMarketSymbol(symbol)?.market ?? null
}

/** 标的类型对应的价格小数位。 */
export function priceDecimalsOf(market: MarketDefinition, type: string | null | undefined): number {
  return (type ? market.priceDecimals.byType[type] : undefined) ?? market.priceDecimals.default
}
