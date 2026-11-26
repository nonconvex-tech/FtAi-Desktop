/**
 * 上游的占位行情：非交易时段行情接口会给出 `close=0` 的快照、OHLC 为 0 的 K 线与价格为 0 的分时点。
 * 快照无效时整份回退到最近一份有效的（同一时点的字段不拼凑），没有备份时按昨收显示（见 {@link atPreviousClose}）；
 * K 线与分时只丢掉无效的那几根，前面的历史照常展示。
 * @module @ftai/plugin-market/last-valid
 */

import type { JsonValue } from './types.ts'

type JsonRecord = { [key: string]: JsonValue }

function isRecord(value: JsonValue): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 服务端数值有数字与数字字符串两种编码；缺失、不是数时为 NaN。 */
function numberOf(value: JsonValue | undefined): number {
  return typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
}

function positive(value: JsonValue | undefined): boolean {
  return numberOf(value) > 0
}

/** 有效快照：带正的收盘价。`close` 是整份快照的锚点，它是占位值时其余字段也不可信。 */
export function isValidSnapshot(value: JsonValue): value is JsonRecord {
  return isRecord(value) && positive(value.close)
}

/**
 * 没有备份可回退时的占位快照：现价取昨收、涨跌记 0，开高低置空（界面显示占位符）。
 * 停牌股整天只有占位快照，宿主刚启动时没有备份；原样给出会显示成现价 0、跌 100%。
 * 昨收也无效时原样返回，由界面按缺数据显示。占位快照的区间涨幅同样按现价 0 算成 -100%，一并置空。
 */
export function atPreviousClose(value: JsonValue): JsonValue {
  if (!isRecord(value) || !positive(value.prev_close)) return value
  return {
    ...value,
    close: value.prev_close!,
    change: '0',
    change_rate: 0,
    open: null,
    high: null,
    low: null,
    ...Object.fromEntries(PERIOD_CHANGE_KEYS.map((key) => [key, null])),
  }
}

const PERIOD_CHANGE_KEYS = ['change_rate_ytd', 'change_rate_day5', 'change_rate_day10', 'change_rate_day20', 'change_rate_day60']

/** 有效 K 线：OHLC 都为正，且开收落在高低之间。 */
function isValidCandle(value: JsonValue): boolean {
  if (!isRecord(value) || !['open', 'high', 'low', 'close'].every((key) => positive(value[key]))) return false
  const [open, high, low, close] = ['open', 'high', 'low', 'close'].map((key) => numberOf(value[key])) as [number, number, number, number]
  return low <= Math.min(open, close) && high >= Math.max(open, close)
}

function isValidIntradayPoint(value: JsonValue): boolean {
  return isRecord(value) && positive(value.price)
}

/** 丢掉无效的 K 线；不是数组（如 null 表示没有数据）时原样返回。 */
export function dropInvalidCandles(value: JsonValue): JsonValue {
  return Array.isArray(value) ? value.filter(isValidCandle) : value
}

/** 丢掉价格无效的分时点；不是数组时原样返回。 */
export function dropInvalidIntradayPoints(value: JsonValue): JsonValue {
  return Array.isArray(value) ? value.filter(isValidIntradayPoint) : value
}
