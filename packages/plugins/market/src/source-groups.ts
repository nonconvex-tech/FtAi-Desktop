/**
 * 实时行情源的分组：每个源声明覆盖哪些交易所，覆盖范围相同的源为一组，组内按下发顺序主备切换、共用一条连接；
 * 代码按交易所后缀分到第一个覆盖它的组。
 * @module @ftai/plugin-market/source-groups
 */

import { exchangeOf } from './rest.ts'
import type { MarketStreamSource } from './types.ts'

export interface SourceGroup {
  /** 排好序、去重的交易所，用逗号连接；同一组跨多次更新保持不变，用来复用连接。 */
  key: string
  exchanges: ReadonlySet<string>
  sources: MarketStreamSource[]
}

/** 按覆盖的交易所把行情源分组，组的顺序按各组第一个源的下发顺序（即优先级）。 */
export function groupSources(sources: readonly MarketStreamSource[]): SourceGroup[] {
  const groups = new Map<string, SourceGroup>()
  for (const source of sources) {
    const key = [...new Set(source.exchanges)].sort().join(',')
    const group = groups.get(key)
    if (group) group.sources.push(source)
    else groups.set(key, { key, exchanges: new Set(source.exchanges), sources: [source] })
  }
  return [...groups.values()]
}

/**
 * 每组要订阅的代码（按组的 key 存，每组都有一项，可能为空）。代码只进第一个覆盖它的组，不重复订阅；
 * 没有组覆盖的代码不订阅：一次订阅里混入行情源不支持的代码，整个订阅都会被拒。
 */
export function assignToGroups(groups: readonly SourceGroup[], symbols: readonly string[]): Map<string, string[]> {
  const assigned = new Map<string, string[]>(groups.map((group) => [group.key, []]))
  for (const symbol of symbols) {
    const exchange = exchangeOf(symbol)
    const group = groups.find((item) => item.exchanges.has(exchange))
    if (group) assigned.get(group.key)!.push(symbol)
  }
  return assigned
}
