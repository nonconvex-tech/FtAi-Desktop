import { MINI_MARKET_INDEX_SYMBOLS } from './market-overview.ts'
import { MARKET_INDEX_NAMES } from './market-index-names.ts'

/** 小窗底部指数条：固定 3 格，默认上证、深成、创业板；用户换过的记进偏好（见 runtime 的 setMiniIndices）。 */
export const MINI_INDEX_DEFAULT: readonly string[] = ['000001.SH', '399001.SZ', '399006.SZ']

/** 偏好读回的值：必须是 3 只互不重复、在名称表里的指数，否则整份作废、用默认（不拼半份）。 */
export function normalizeMiniIndices(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length !== MINI_INDEX_DEFAULT.length) return null
  if (!value.every((symbol) => typeof symbol === 'string' && MARKET_INDEX_NAMES.has(symbol))) return null
  return new Set(value).size === value.length ? (value as string[]) : null
}

/** 把第 slot 格换成 symbol；它已在另一格时两格互换，底部条不出现重复。 */
export function replaceMiniIndex(current: readonly string[], slot: number, symbol: string): readonly string[] {
  const next = [...current]
  const from = next.indexOf(symbol)
  if (from === slot) return current
  if (from >= 0) next[from] = next[slot]!
  next[slot] = symbol
  return next
}

export interface MiniIndexOption {
  symbol: string
  name: string
}

/**
 * 选择菜单的候选：没输入时常用 6 只（同「市场行情」的沪深大盘）在前、其余按名称表顺序；
 * 有输入时按代码（不分大小写，可带后缀）或名称包含匹配，顺序同上。
 */
export function searchMiniIndices(query: string): MiniIndexOption[] {
  const featured = MINI_MARKET_INDEX_SYMBOLS.filter((symbol) => MARKET_INDEX_NAMES.has(symbol))
  const ordered = [...new Set([...featured, ...MARKET_INDEX_NAMES.keys()])]
  const needle = query.trim().toUpperCase()
  return ordered
    .map((symbol) => ({ symbol, name: MARKET_INDEX_NAMES.get(symbol)! }))
    .filter(({ symbol, name }) => !needle || symbol.includes(needle) || name.toUpperCase().includes(needle))
}
