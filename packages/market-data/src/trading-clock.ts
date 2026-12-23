/**
 * 按市场的交易时钟：当地日期与时刻、交易分钟槽位、数据时间与交易状态。替代原先写死上海时区与 9:30–15:00 的计算。
 *
 * 时区换算靠 Intl 求某一时刻的 UTC 偏移，按 15 分钟分桶缓存：图表每个数据点都要换算，逐点格式化太慢；
 * 夏令时切换总落在 15 分钟整点上（含半小时、45 分钟偏移的时区），同一桶内偏移不变。
 * @module @ftai/market-data/trading-clock
 */
import type { MarketDefinition } from './markets.ts'
import type { StockMarketStatus } from './model.ts'

const MINUTE_MILLIS = 60_000
const DAY_MILLIS = 86_400_000
const OFFSET_BUCKET_MILLIS = 15 * MINUTE_MILLIS
/** 每个时区缓存的偏移桶数上限；超过时整个清空（只是缓存，重新算一遍即可）。 */
const OFFSET_CACHE_LIMIT = 20_000

const formatters = new Map<string, Intl.DateTimeFormat>()
const offsetCaches = new Map<string, Map<number, number>>()

function formatterOf(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

/** `timeMillis` 时刻该时区相对 UTC 的偏移（毫秒，东八区为 +8 小时）。 */
function offsetAt(timeZone: string, timeMillis: number): number {
  const bucket = Math.floor(timeMillis / OFFSET_BUCKET_MILLIS)
  let cache = offsetCaches.get(timeZone)
  if (!cache) {
    cache = new Map()
    offsetCaches.set(timeZone, cache)
  }
  const cached = cache.get(bucket)
  if (cached !== undefined) return cached
  const instant = bucket * OFFSET_BUCKET_MILLIS
  const parts = Object.fromEntries(
    formatterOf(timeZone).formatToParts(instant).filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]),
  ) as Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second', number>
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  const offset = wall - instant
  if (cache.size >= OFFSET_CACHE_LIMIT) cache.clear()
  cache.set(bucket, offset)
  return offset
}

/** 当地墙上时间（按 UTC 编码的毫秒）对应的时刻。夏令时跳过的那段墙上时间顺延，重复的那段取先出现的。 */
function fromWallMillis(timeZone: string, wallMillis: number): number {
  const guess = wallMillis - offsetAt(timeZone, wallMillis)
  return wallMillis - offsetAt(timeZone, guess)
}

/** 某一时刻在市场当地的日期与时刻。 */
export interface MarketClock {
  /** 当地日期 `YYYY-MM-DD`。 */
  dateKey: string
  /** 当地星期（0 为周日）。 */
  weekday: number
  /** 当地自 0 点起的分钟数。 */
  minutes: number
  /** 当地这一天 0 点对应的时刻。 */
  dayStartMillis: number
}

export function marketClock(market: MarketDefinition, timeMillis: number): MarketClock {
  const wall = timeMillis + offsetAt(market.timeZone, timeMillis)
  const wallDay = Math.floor(wall / DAY_MILLIS) * DAY_MILLIS
  const date = new Date(wallDay)
  return {
    dateKey: date.toISOString().slice(0, 10),
    weekday: date.getUTCDay(),
    minutes: Math.floor((wall - wallDay) / MINUTE_MILLIS),
    dayStartMillis: fromWallMillis(market.timeZone, wallDay),
  }
}

/** 当地日期 `YYYY-MM-DD` 那天第 `minutes` 分钟对应的时刻。 */
export function marketTimeMillis(market: MarketDefinition, dateKey: string, minutes: number): number {
  return fromWallMillis(market.timeZone, Date.parse(`${dateKey}T00:00:00Z`) + minutes * MINUTE_MILLIS)
}

/** 当地日期 `YYYY-MM-DD`。 */
export function marketDateKey(market: MarketDefinition, timeMillis: number): string {
  return marketClock(market, timeMillis).dateKey
}

/** 一个交易日的交易分钟数（A 股为 240）。 */
export function tradingMinutesPerDay(market: MarketDefinition): number {
  return market.sessions.reduce((sum, session) => sum + session.close - session.open, 0)
}

/**
 * 当地 `minutes` 之前已经过去的交易分钟数：取开盘不晚于它的最后一个时段，按该时段线性延伸
 * （早于首个开盘为负数，落在午休里继续累加，晚于收盘继续累加）。A 股 9:30 为 0、11:30 为 120、13:01 为 121、15:00 为 240。
 */
export function elapsedTradingMinutes(market: MarketDefinition, minutes: number): number {
  let elapsed = 0
  let index = 0
  for (let next = 1; next < market.sessions.length && market.sessions[next]!.open <= minutes; next += 1) {
    elapsed += market.sessions[index]!.close - market.sessions[index]!.open
    index = next
  }
  return elapsed + minutes - market.sessions[index]!.open
}

/** 把当地分钟数收进交易时段：开盘前收到首个开盘，两段之间（含下一段开盘那一分钟）收到前一段收盘，收盘后收到末段收盘。 */
function clampToSessions(market: MarketDefinition, minutes: number): number {
  const { sessions } = market
  if (minutes <= sessions[0]!.open) return sessions[0]!.open
  for (let index = 1; index < sessions.length; index += 1) {
    if (minutes <= sessions[index]!.open) return Math.min(minutes, sessions[index - 1]!.close)
  }
  return Math.min(minutes, sessions[sessions.length - 1]!.close)
}

export interface TradingMinute {
  /** 所属当地交易日 0 点，用于判断序列里哪些数据属于当天。 */
  dayStartMillis: number
  /** 所属分钟 K 的收盘时刻，与接口的分钟 K、分时点一致。 */
  closeTimeMillis: number
  /** 交易分钟序号：首个开盘为 0，之后每个交易分钟加一（A 股 11:30 为 120，13:01 为 121，15:00 为 240）。 */
  slot: number
}

/**
 * 某一时刻所属的分钟 K。接口的分钟 K 与分时点都以收盘时刻标记，所以向上取整到整分；
 * 开盘前（集合竞价）并入首个开盘那一分钟，两段之间并入前一段收盘，收盘后并入末段收盘。
 */
export function tradingMinuteOf(market: MarketDefinition, timeMillis: number): TradingMinute {
  const ceiled = Math.ceil(timeMillis / MINUTE_MILLIS) * MINUTE_MILLIS
  const clock = marketClock(market, ceiled)
  const clamped = clampToSessions(market, clock.minutes)
  return {
    dayStartMillis: clock.dayStartMillis,
    closeTimeMillis: marketTimeMillis(market, clock.dateKey, clamped),
    slot: elapsedTradingMinutes(market, clamped),
  }
}

/**
 * 行情数据所对应的时刻，用于「数据时间」的显示。`quoteTime` 为 `trade` 的市场给的就是这笔价格的时刻，原样返回；
 * 为 `response` 的是生成响应的时刻、不是最后成交时刻，时段之间与收盘后仍随请求往后走（收盘后打开详情会显示 16:09 之类的时刻），所以交易日的这两段收到前一段收盘与末段收盘；
 * 盘中、盘前与非交易日原样返回。不认节假日，与 resolveMarketStatus 相同；要认时接交易日历。
 */
export function quoteDataTimeMillis(market: MarketDefinition, updatedAtMillis: number): number {
  if (market.quoteTime === 'trade') return updatedAtMillis
  const clock = marketClock(market, updatedAtMillis)
  if (!market.weekdays.includes(clock.weekday)) return updatedAtMillis
  const { sessions } = market
  const last = sessions[sessions.length - 1]!
  if (clock.minutes >= last.close) return marketTimeMillis(market, clock.dateKey, last.close)
  for (let index = 0; index + 1 < sessions.length; index += 1) {
    if (clock.minutes >= sessions[index]!.close && clock.minutes < sessions[index + 1]!.open) {
      return marketTimeMillis(market, clock.dateKey, sessions[index]!.close)
    }
  }
  return updatedAtMillis
}

/**
 * 按常规交易时段推算状态。交易时段内还要求行情属于当地当天，
 * 这样周末、节假日或停更数据不会因本地时间落在盘中而误显示「交易中」。两段之间为 `lunchBreak`。
 */
export function resolveMarketStatus(
  market: MarketDefinition,
  updatedAtMillis: number,
  nowMillis = Date.now(),
): StockMarketStatus {
  const now = marketClock(market, nowMillis)
  if (!market.weekdays.includes(now.weekday)) return 'closed'
  const { sessions } = market
  if (now.minutes < sessions[0]!.open) return 'preOpen'
  if (marketDateKey(market, updatedAtMillis) !== now.dateKey) return 'closed'
  for (let index = 0; index < sessions.length; index += 1) {
    if (now.minutes < sessions[index]!.close) return 'trading'
    const next = sessions[index + 1]
    if (next && now.minutes < next.open) return 'lunchBreak'
  }
  return 'closed'
}

/** `timeMillis` 所在当地自然月的起止：本月 1 日当地 0 点到下月 1 日当地 0 点（左闭右开）。 */
export function marketMonthRange(market: MarketDefinition, timeMillis: number): { start: number; end: number } {
  const [year, month] = marketDateKey(market, timeMillis).split('-').map(Number) as [number, number]
  // Date.UTC 的月份溢出自动进位到下一年
  const monthStart = (offset: number) => fromWallMillis(market.timeZone, Date.UTC(year, month - 1 + offset, 1))
  return { start: monthStart(0), end: monthStart(1) }
}

/** 当地日期那天末段收盘后一分钟：按「该时刻之前最近 N 根」取数时的游标，覆盖当天最后一根分钟 K。 */
export function afterCloseCursorMillis(market: MarketDefinition, dateKey: string): number {
  return marketTimeMillis(market, dateKey, market.sessions[market.sessions.length - 1]!.close + 1)
}
