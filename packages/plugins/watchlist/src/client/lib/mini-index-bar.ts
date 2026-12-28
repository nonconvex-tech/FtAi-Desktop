import { MINI_MARKET_INDEX_SYMBOLS } from './market-overview.ts'
import { MARKET_INDEX_NAMES } from './market-index-names.ts'

/** 小窗底部指数条：固定 3 格，默认上证、深成、创业板；用户换过的记进偏好（见 runtime 的 setMiniIndices）。 */
export const MINI_INDEX_DEFAULT: readonly string[] = ['000001.SH', '399001.SZ', '399006.SZ']

/**
 * 偏好读回的结构校验：固定 3 只互不重复的非空字符串。不比对本地静态名称表，
 * 后端目录新增的指数（用户选中后写进偏好）重启后不会被丢掉；是否仍在目录里等目录到达后再清洗。
 */
export function normalizeStoredMiniIndices(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length !== MINI_INDEX_DEFAULT.length) return null
  if (!value.every((symbol) => typeof symbol === 'string' && symbol.trim().length > 0)) return null
  return new Set(value).size === value.length ? (value as string[]) : null
}

/** 按给定名称表校验偏好：必须是 3 只互不重复、在表里的指数，否则整份作废、用默认（不拼半份）。 */
export function normalizeMiniIndices(
  value: unknown,
  validNames: ReadonlyMap<string, string> = MARKET_INDEX_NAMES,
): readonly string[] | null {
  const stored = normalizeStoredMiniIndices(value)
  return stored && stored.every((symbol) => validNames.has(symbol)) ? stored : null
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

/** 选择菜单用的目录视图；缺省用本地静态表（兼容旧用法与单测）。 */
export interface MiniIndexCatalog {
  indexNames: ReadonlyMap<string, string>
  /** 常用指数在前；也接受目录视图里的同义字段 `featured`。 */
  miniFeatured?: readonly string[]
  featured?: readonly string[]
}

const DEFAULT_MINI_INDEX_CATALOG: MiniIndexCatalog = {
  indexNames: MARKET_INDEX_NAMES,
  miniFeatured: MINI_MARKET_INDEX_SYMBOLS,
}

/**
 * 选择菜单的候选：没输入时常用 6 只（同「市场行情」的沪深大盘）在前、其余按名称表顺序；
 * 有输入时按代码（不分大小写，可带后缀）或名称包含匹配，顺序同上。
 */
export function searchMiniIndices(
  query: string,
  catalog: MiniIndexCatalog = DEFAULT_MINI_INDEX_CATALOG,
): MiniIndexOption[] {
  const featuredList = catalog.miniFeatured ?? catalog.featured ?? MINI_MARKET_INDEX_SYMBOLS
  const featured = featuredList.filter((symbol) => catalog.indexNames.has(symbol))
  const ordered = [...new Set([...featured, ...catalog.indexNames.keys()])]
  const needle = query.trim().toUpperCase()
  return ordered
    .map((symbol) => ({ symbol, name: catalog.indexNames.get(symbol)! }))
    .filter(({ symbol, name }) => !needle || symbol.includes(needle) || name.toUpperCase().includes(needle))
}
