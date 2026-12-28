/**
 * 市场页与小窗共用的市场目录：优先后端 `/markets/{market}/catalog`，旧后端没有这个接口（404）或请求失败时回退到本地静态表。
 * 后端目录已按可见性规则过滤（如隐藏北交所），界面只按目录渲染，不再自己判断哪些市场可见。
 */
import type { MarketCatalog, MarketCatalogGroup, MarketCatalogSectorSeries } from '@ftai/market-data'
import { MARKET_INDEX_CATALOG, MARKET_INDEX_EXCHANGES } from './market-index-catalog.ts'
import { MARKET_INDEX_NAMES } from './market-index-names.ts'
import { MINI_INDEX_DEFAULT, normalizeMiniIndices } from './mini-index-bar.ts'
import {
  MARKET_KEY_INDEX_GROUP_IDS,
  MARKET_KEY_INDEX_GROUPS,
  MARKET_KEY_INDEX_SYMBOLS,
  MARKET_SECTOR_SERIES,
  MARKET_SECTOR_SERIES_IDS,
  MARKET_SECTOR_SYMBOLS,
  MINI_MARKET_INDEX_SYMBOLS,
  MINI_MARKET_INDUSTRY_SYMBOLS,
  MINI_MARKET_THEME_SYMBOLS,
  type MarketPageId,
} from './market-overview.ts'

/** 界面渲染用的统一目录视图，来源可以是后端目录或本地静态回退。 */
export interface ResolvedMarketCatalog {
  exchanges: readonly string[]
  keyIndexGroups: readonly MarketCatalogGroup[]
  keyIndexSymbols: readonly string[]
  sectorSeries: readonly MarketCatalogSectorSeries[]
  sectorSymbols: readonly string[]
  sectorSeriesBySymbol: ReadonlyMap<string, string>
  indexSymbols: readonly string[]
  indexNames: ReadonlyMap<string, string>
  miniFeatured: readonly string[]
  miniDefaults: readonly string[]
  miniIndustrySymbols: readonly string[]
  miniThemeSymbols: readonly string[]
}

function flatUnique(lists: readonly (readonly string[])[]): readonly string[] {
  return [...new Set(lists.flat())]
}

function seriesBySymbol(series: readonly MarketCatalogSectorSeries[]): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  for (const entry of series) {
    for (const symbol of entry.symbols) {
      if (!result.has(symbol)) result.set(symbol, entry.id)
    }
  }
  return result
}

/** 旧后端没有目录接口时的本地静态目录（含北交所；北交所代码若不可用会被逐只请求的 missing 过滤掉）。 */
export function fallbackMarketCatalog(): ResolvedMarketCatalog {
  const keyIndexGroups: readonly MarketCatalogGroup[] = MARKET_KEY_INDEX_GROUP_IDS.map((id) => ({
    id,
    symbols: MARKET_KEY_INDEX_GROUPS[id],
  }))
  const sectorSeries: readonly MarketCatalogSectorSeries[] = MARKET_SECTOR_SERIES_IDS.map((id) => ({
    id,
    kind: id === 'theme' ? 'theme' : 'industry',
    symbols: MARKET_SECTOR_SERIES[id],
  }))
  return {
    exchanges: MARKET_INDEX_EXCHANGES,
    keyIndexGroups,
    keyIndexSymbols: MARKET_KEY_INDEX_SYMBOLS,
    sectorSeries,
    sectorSymbols: MARKET_SECTOR_SYMBOLS,
    sectorSeriesBySymbol: seriesBySymbol(sectorSeries),
    indexSymbols: MARKET_INDEX_CATALOG,
    indexNames: MARKET_INDEX_NAMES,
    miniFeatured: MINI_MARKET_INDEX_SYMBOLS,
    miniDefaults: MINI_INDEX_DEFAULT,
    miniIndustrySymbols: MINI_MARKET_INDUSTRY_SYMBOLS,
    miniThemeSymbols: MINI_MARKET_THEME_SYMBOLS,
  }
}

/** 把后端目录映射成界面视图；指数顺序与名称保持后端给的原顺序（同一代码只留第一次出现）。 */
export function resolveMarketCatalog(catalog: MarketCatalog): ResolvedMarketCatalog {
  const indexSymbols: string[] = []
  const indexNames = new Map<string, string>()
  for (const index of catalog.indices) {
    if (indexNames.has(index.symbol)) continue
    indexNames.set(index.symbol, index.name)
    indexSymbols.push(index.symbol)
  }
  return {
    exchanges: catalog.exchanges,
    keyIndexGroups: catalog.keyIndexGroups,
    keyIndexSymbols: flatUnique(catalog.keyIndexGroups.map((group) => group.symbols)),
    sectorSeries: catalog.sectorSeries,
    sectorSymbols: flatUnique(catalog.sectorSeries.map((series) => series.symbols)),
    sectorSeriesBySymbol: seriesBySymbol(catalog.sectorSeries),
    indexSymbols,
    indexNames,
    miniFeatured: catalog.miniIndices.featured,
    miniDefaults: catalog.miniIndices.defaults,
    miniIndustrySymbols: flatUnique(
      catalog.sectorSeries.filter((series) => series.kind === 'industry').map((series) => series.symbols),
    ),
    miniThemeSymbols: flatUnique(
      catalog.sectorSeries.filter((series) => series.kind === 'theme').map((series) => series.symbols),
    ),
  }
}

/** 目录来自后端的缓存有效期（与后端 `Cache-Control: public, max-age=30` 一致）。 */
export const MARKET_CATALOG_STALE_MS = 30_000

type MarketCatalogSource = 'server' | 'fallback-404' | 'fallback-error'

/** 目录加载缓存：按主体与连接代际加载，支持过期后的静默刷新；旧代或已取消的迟到结果不写回。 */
export interface MarketCatalogCache {
  subscribe(listener: () => void): () => void
  /** 指定主体与连接代际下的目录；还没加载完成（或不是这一代）时为 null，界面显示加载态。 */
  catalogFor(owner: string | null): ResolvedMarketCatalog | null
  setOwner(owner: string | null): void
  /**
   * 检查并刷新目录：不同属主走 setOwner；同属主且无在途请求时，强制刷新、上次回退失败或后端目录过期才静默重取，
   * 重取期间保留已有目录，界面不闪回骨架。旧后端 404 回退只在强制刷新时重试。
   */
  revalidate(owner: string | null, force?: boolean): void
  dispose(): void
}

export interface MarketCatalogCacheOptions {
  /** 当前时间（毫秒），单测可注入假时钟。 */
  now?: () => number
  /** 后端目录过期阈值（毫秒），缺省 30 秒。 */
  staleMs?: number
}

/** 运行时快照推出当前目录属主（主体 + 连接代际）；未连接或未设主体时为 null。 */
export function marketCatalogOwner(
  connected: boolean,
  account: string | null,
  generation: number,
): string | null {
  return connected && account ? `${account}|${generation}` : null
}

/**
 * @param load - 请求后端目录；返回 null 表示旧后端没有接口（404），与请求失败一样回退到静态目录。
 */
export function createMarketCatalogCache(
  load: (signal: AbortSignal) => Promise<MarketCatalog | null>,
  options: MarketCatalogCacheOptions = {},
): MarketCatalogCache {
  const now = options.now ?? Date.now
  const staleMs = options.staleMs ?? MARKET_CATALOG_STALE_MS
  const listeners = new Set<() => void>()
  let disposed = false
  let owner: string | null = null
  let resolvedOwner: string | null = null
  let resolved: ResolvedMarketCatalog | null = null
  let source: MarketCatalogSource | null = null
  let fetchedAt = 0
  let pending: { owner: string; controller: AbortController } | null = null
  const notify = () => {
    for (const listener of listeners) listener()
  }
  const fallback = fallbackMarketCatalog()

  function startRequest(targetOwner: string): void {
    const entry = { owner: targetOwner, controller: new AbortController() }
    pending = entry
    void load(entry.controller.signal).then(
      (catalog) => {
        if (disposed || pending !== entry) return
        pending = null
        resolvedOwner = entry.owner
        resolved = catalog === null ? fallback : resolveMarketCatalog(catalog)
        source = catalog === null ? 'fallback-404' : 'server'
        fetchedAt = now()
        notify()
      },
      () => {
        if (disposed || pending !== entry) return
        pending = null
        resolvedOwner = entry.owner
        if (resolved === null) {
          // 首次加载失败：先用静态目录兜底，同时记为 fallback-error，下次触发会静默重试。
          resolved = fallback
          source = 'fallback-error'
          fetchedAt = now()
        } else if (source !== 'server') {
          // 已有回退目录：保留它，改记失败以便下次触发重试。
          source = 'fallback-error'
          fetchedAt = now()
        } else {
          // 已有有效后端目录：保留目录与 source='server'，保持过期标记让下次触发继续重试，
          // 不能因为一次瞬时失败把有效目录覆盖成含北交所的静态回退。
          fetchedAt = now() - staleMs
        }
        notify()
      },
    )
  }

  function setOwner(next: string | null): void {
    if (disposed || next === owner) return
    owner = next
    pending?.controller.abort()
    pending = null
    resolvedOwner = null
    resolved = null
    source = null
    fetchedAt = 0
    notify()
    if (next !== null) startRequest(next)
  }

  function revalidate(next: string | null, force = false): void {
    if (disposed) return
    if (next !== owner) {
      setOwner(next)
      return
    }
    if (next === null || pending !== null) return
    if (resolved === null) {
      startRequest(next)
      return
    }
    const stale =
      force ||
      source === 'fallback-error' ||
      (source === 'server' && now() - fetchedAt >= staleMs)
    if (stale) startRequest(next)
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    catalogFor(ownerKey) {
      return ownerKey !== null && resolvedOwner === ownerKey ? resolved : null
    },
    setOwner,
    revalidate,
    dispose() {
      disposed = true
      pending?.controller.abort()
      pending = null
      resolved = null
      resolvedOwner = null
      source = null
      fetchedAt = 0
      listeners.clear()
    },
  }
}

/** 过滤掉不可用的指数后仍非空的重点指数分组；只保留目录里已有的分组。 */
export function visibleKeyIndexGroups(
  catalog: ResolvedMarketCatalog,
  missing: ReadonlySet<string>,
): readonly MarketCatalogGroup[] {
  return catalog.keyIndexGroups.flatMap((group) => {
    const symbols = group.symbols.filter((symbol) => !missing.has(symbol))
    return symbols.length > 0 ? [{ id: group.id, symbols }] : []
  })
}

/** 过滤掉不可用的指数后仍非空的行业与主题指数系列。 */
export function visibleSectorSeries(
  catalog: ResolvedMarketCatalog,
  missing: ReadonlySet<string>,
): readonly MarketCatalogSectorSeries[] {
  return catalog.sectorSeries.flatMap((series) => {
    const symbols = series.symbols.filter((symbol) => !missing.has(symbol))
    return symbols.length > 0 ? [{ ...series, symbols }] : []
  })
}

/**
 * 交易所筛选里实际有可显示指数的交易所：目录里的交易所若其全部指数都被标为缺失（如旧后端过滤掉的北交所），
 * 不再显示空的筛选页。
 */
export function visibleExchanges(
  catalog: ResolvedMarketCatalog,
  missing: ReadonlySet<string>,
): readonly string[] {
  return catalog.exchanges.filter((exchange) => {
    const suffix = `.${exchange}`
    return catalog.indexSymbols.some(
      (symbol) => symbol.endsWith(suffix) && !missing.has(symbol),
    )
  })
}

/** 交易所筛选值若已不在可见交易所里（如北交所被隐藏或符号全部缺失），回到「全部」。 */
export function resolveExchangeFilter(
  catalog: ResolvedMarketCatalog,
  exchange: string,
  available: readonly string[] | ReadonlySet<string> = catalog.exchanges,
): string {
  const exchanges = Array.isArray(available)
    ? available
    : visibleExchanges(catalog, available as ReadonlySet<string>)
  return exchange === 'all' || exchanges.includes(exchange) ? exchange : 'all'
}

/**
 * 小窗底部指数条的显示值：偏好里存的指数若已不在后端目录（如之前的 899050.BJ），整份换成目录默认值，
 * 底部条不显示失效格。只在显示时清洗，不主动回写偏好。
 */
export function resolveMiniIndices(
  stored: readonly string[],
  catalog: Pick<ResolvedMarketCatalog, 'indexNames' | 'miniDefaults'>,
): readonly string[] {
  return normalizeMiniIndices(stored, catalog.indexNames) ?? catalog.miniDefaults
}

/** 各市场子页默认选中的第一只可用指数。 */
export function defaultCatalogPageSymbol(catalog: ResolvedMarketCatalog, page: MarketPageId): string | null {
  switch (page) {
    case 'overview':
      return catalog.keyIndexGroups[0]?.symbols[0] ?? catalog.indexSymbols[0] ?? null
    case 'indices':
      return catalog.indexSymbols[0] ?? null
    case 'sectors':
      return catalog.sectorSeries[0]?.symbols[0] ?? catalog.sectorSymbols[0] ?? null
  }
}

/** 选中项是否属于该子页在当前目录里展示的标的；不属于时改选默认第一只。 */
export function isCatalogPageSymbol(
  catalog: ResolvedMarketCatalog,
  page: MarketPageId,
  symbol: string,
): boolean {
  switch (page) {
    case 'overview':
      return catalog.keyIndexSymbols.includes(symbol) || catalog.sectorSymbols.includes(symbol)
    case 'indices':
      return catalog.indexSymbols.includes(symbol)
    case 'sectors':
      return catalog.sectorSymbols.includes(symbol)
  }
}

/** 目录里的分组、系列或交易所 id 在当前语言没有译文时退回 id 本身（兼容后端新增的 id）。 */
export function labelOrId(t: (key: string) => string, prefix: string, id: string): string {
  const key = `${prefix}${id}`
  const text = t(key)
  return text === key || text.length === 0 ? id : text
}
