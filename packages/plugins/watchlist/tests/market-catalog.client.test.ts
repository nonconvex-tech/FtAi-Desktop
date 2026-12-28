import { describe, expect, it, vi } from 'vitest'
import type { MarketCatalog } from '@ftai/market-data'
import {
  createMarketCatalogCache,
  defaultCatalogPageSymbol,
  fallbackMarketCatalog,
  isCatalogPageSymbol,
  labelOrId,
  resolveExchangeFilter,
  resolveMarketCatalog,
  resolveMiniIndices,
  visibleExchanges,
  visibleKeyIndexGroups,
  visibleSectorSeries,
} from '../src/client/lib/market-catalog.ts'
import {
  normalizeMiniIndices,
  normalizeStoredMiniIndices,
  searchMiniIndices,
} from '../src/client/lib/mini-index-bar.ts'

function serverCatalog(overrides: Partial<MarketCatalog> = {}): MarketCatalog {
  return {
    market: 'cn',
    exchanges: ['SH', 'SZ'],
    keyIndexGroups: [
      { id: 'broad', symbols: ['000001.SH', '399001.SZ'] },
      { id: 'sse', symbols: ['000001.SH', '000688.SH'] },
    ],
    sectorSeries: [
      { id: 'sseIndustry', kind: 'industry', symbols: ['000032.SH', '000033.SH'] },
      { id: 'theme', kind: 'theme', symbols: ['399997.SZ', '399001.SZ'] },
    ],
    indices: [
      { symbol: '000001.SH', name: '上证指数', exchange: 'SH' },
      { symbol: '399001.SZ', name: '深证成指', exchange: 'SZ' },
      { symbol: '000688.SH', name: '科创50', exchange: 'SH' },
      { symbol: '399006.SZ', name: '创业板指', exchange: 'SZ' },
    ],
    miniIndices: {
      featured: ['000001.SH', '399001.SZ', '000688.SH'],
      defaults: ['000001.SH', '399001.SZ', '399006.SZ'],
    },
    ...overrides,
  }
}

describe('市场目录解析与回退', () => {
  it('后端目录映射成统一视图：去重、保序、生成系列映射与小窗指数集合', () => {
    const catalog = resolveMarketCatalog(serverCatalog())
    expect(catalog.exchanges).toEqual(['SH', 'SZ'])
    expect(catalog.keyIndexGroups).toEqual(serverCatalog().keyIndexGroups)
    expect(catalog.keyIndexSymbols).toEqual(['000001.SH', '399001.SZ', '000688.SH'])
    expect(catalog.sectorSymbols).toEqual(['000032.SH', '000033.SH', '399997.SZ', '399001.SZ'])
    expect(catalog.sectorSeriesBySymbol.get('399997.SZ')).toBe('theme')
    expect(catalog.sectorSeriesBySymbol.get('000032.SH')).toBe('sseIndustry')
    expect(catalog.indexSymbols).toEqual(['000001.SH', '399001.SZ', '000688.SH', '399006.SZ'])
    expect(catalog.indexNames.get('000688.SH')).toBe('科创50')
    expect(catalog.miniFeatured).toEqual(['000001.SH', '399001.SZ', '000688.SH'])
    expect(catalog.miniDefaults).toEqual(['000001.SH', '399001.SZ', '399006.SZ'])
    expect(catalog.miniIndustrySymbols).toEqual(['000032.SH', '000033.SH'])
    expect(catalog.miniThemeSymbols).toEqual(['399997.SZ', '399001.SZ'])
  })

  it('后端目录重复指数只留第一次出现的名称与顺序', () => {
    const catalog = resolveMarketCatalog(serverCatalog({
      indices: [
        { symbol: '000001.SH', name: '上证指数', exchange: 'SH' },
        { symbol: '000001.SH', name: '重复', exchange: 'SH' },
      ],
    }))
    expect(catalog.indexSymbols).toEqual(['000001.SH'])
    expect(catalog.indexNames.get('000001.SH')).toBe('上证指数')
  })

  it('本地静态回退目录保留北交所，仅在后端没有目录接口或请求失败时使用', () => {
    const catalog = fallbackMarketCatalog()
    expect(catalog.exchanges).toContain('BJ')
    expect(catalog.keyIndexGroups.some((group) => group.id === 'bse')).toBe(true)
    expect(catalog.indexNames.has('899050.BJ')).toBe(true)
    expect(catalog.miniDefaults).toEqual(['000001.SH', '399001.SZ', '399006.SZ'])
  })

  it('目录缓存同一代只加载一次；404 与请求失败都回退静态目录；换主体中止旧请求且迟到结果不写入', async () => {
    let resolveLoad!: (value: MarketCatalog | null) => void
    const signals: AbortSignal[] = []
    let calls = 0
    const cache = createMarketCatalogCache((signal) => {
      calls += 1
      signals.push(signal)
      if (calls === 1) return new Promise((resolve) => { resolveLoad = resolve })
      return Promise.resolve(null)
    })
    expect(cache.catalogFor('A|1')).toBeNull()
    cache.setOwner('A|1')
    cache.setOwner('A|1')
    expect(calls).toBe(1)
    expect(cache.catalogFor('A|1')).toBeNull()

    cache.setOwner('B|2')
    expect(signals[0]!.aborted).toBe(true)
    expect(calls).toBe(2)
    resolveLoad(serverCatalog())
    await Promise.resolve()
    await Promise.resolve()
    expect(cache.catalogFor('A|1')).toBeNull()
    expect(cache.catalogFor('B|2')?.exchanges).toContain('BJ')

    cache.setOwner('C|3')
    await Promise.resolve()
    await Promise.resolve()
    expect(cache.catalogFor('C|3')?.exchanges).toContain('BJ')

    cache.setOwner(null)
    expect(cache.catalogFor(null)).toBeNull()
    cache.dispose()
  })

  it('后端目录成功时缓存解析结果', async () => {
    const cache = createMarketCatalogCache(async () => serverCatalog())
    cache.setOwner('A|1')
    await Promise.resolve()
    await Promise.resolve()
    const catalog = cache.catalogFor('A|1')
    expect(catalog?.keyIndexSymbols).toEqual(['000001.SH', '399001.SZ', '000688.SH'])
    expect(catalog?.miniThemeSymbols).toEqual(['399997.SZ', '399001.SZ'])
    cache.dispose()
  })

  it('后端目录过期后静默刷新：刷新期间保留旧目录，成功后替换；未过期与在途时不重复请求', async () => {
    let clock = 0
    let calls = 0
    let resolveRefresh: ((value: MarketCatalog | null) => void) | undefined
    const first = serverCatalog({ exchanges: ['SH'] })
    const second = serverCatalog({ exchanges: ['SH', 'SZ'] })
    const load = vi.fn(() => {
      calls += 1
      if (calls === 1) return Promise.resolve(first)
      return new Promise<MarketCatalog | null>((resolve) => {
        resolveRefresh = resolve
      })
    })
    const cache = createMarketCatalogCache(load, { now: () => clock, staleMs: 30_000 })
    cache.revalidate('A|1')
    await Promise.resolve()
    await Promise.resolve()
    expect(cache.catalogFor('A|1')?.exchanges).toEqual(['SH'])
    expect(calls).toBe(1)

    clock = 29_999
    cache.revalidate('A|1')
    expect(calls).toBe(1)

    clock = 30_000
    cache.revalidate('A|1')
    expect(calls).toBe(2)
    expect(cache.catalogFor('A|1')?.exchanges).toEqual(['SH'])
    cache.revalidate('A|1', true)
    expect(calls).toBe(2)

    resolveRefresh!(second)
    await Promise.resolve()
    await Promise.resolve()
    expect(cache.catalogFor('A|1')?.exchanges).toEqual(['SH', 'SZ'])

    // 强制刷新即使未过期也发起请求，且刷新期间仍显示已有目录。
    cache.revalidate('A|1', true)
    expect(calls).toBe(3)
    expect(cache.catalogFor('A|1')?.exchanges).toEqual(['SH', 'SZ'])
    resolveRefresh!(null)
    await Promise.resolve()
    await Promise.resolve()
    cache.dispose()
  })

  it('瞬时失败不覆盖已有后端目录；首次失败回退后下次触发静默重试', async () => {
    let clock = 0
    const serverOne = serverCatalog({ exchanges: ['SH'] })
    const serverTwo = serverCatalog({ exchanges: ['SH', 'SZ'] })
    const responses: Array<() => Promise<MarketCatalog | null>> = []
    const load = vi.fn(() => {
      const next = responses.shift()
      return next ? next() : Promise.resolve(null)
    })
    const cache = createMarketCatalogCache(load, { now: () => clock, staleMs: 30_000 })

    responses.push(() => Promise.reject(new Error('network blip')))
    cache.setOwner('A|1')
    await Promise.resolve()
    await Promise.resolve()
    expect(cache.catalogFor('A|1')?.exchanges).toContain('BJ')
    expect(load).toHaveBeenCalledTimes(1)

    // fallback-error 不等过期，下次触发即静默重试并换回后端目录。
    responses.push(() => Promise.resolve(serverOne))
    cache.revalidate('A|1')
    await Promise.resolve()
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(2)
    expect(cache.catalogFor('A|1')?.exchanges).toEqual(['SH'])

    // 已有有效后端目录时刷新瞬时失败：保留后端目录，不换成含北交所的静态回退，且下次触发继续重试。
    clock = 30_000
    responses.push(() => Promise.reject(new Error('503')))
    cache.revalidate('A|1')
    await Promise.resolve()
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(3)
    expect(cache.catalogFor('A|1')?.exchanges).toEqual(['SH'])

    responses.push(() => Promise.resolve(serverTwo))
    cache.revalidate('A|1')
    await Promise.resolve()
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(4)
    expect(cache.catalogFor('A|1')?.exchanges).toEqual(['SH', 'SZ'])

    // 强制刷新在未过期时失败也不清空有效目录，并把过期标记留上，下一次普通触发可重试。
    clock = 30_001
    responses.push(() => Promise.reject(new Error('timeout')))
    cache.revalidate('A|1', true)
    await Promise.resolve()
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(5)
    expect(cache.catalogFor('A|1')?.exchanges).toEqual(['SH', 'SZ'])

    responses.push(() => Promise.resolve(serverOne))
    cache.revalidate('A|1')
    await Promise.resolve()
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(6)
    expect(cache.catalogFor('A|1')?.exchanges).toEqual(['SH'])
    cache.dispose()
  })

  it('旧后端 404 回退只在强制刷新时重试；revalidate 遇到新属主委托 setOwner', async () => {
    let calls = 0
    const load = vi.fn(() => {
      calls += 1
      return Promise.resolve(null)
    })
    const cache = createMarketCatalogCache(load, { now: () => 0 })
    cache.revalidate('A|1')
    await Promise.resolve()
    await Promise.resolve()
    expect(cache.catalogFor('A|1')?.exchanges).toContain('BJ')
    expect(calls).toBe(1)

    cache.revalidate('A|1')
    await Promise.resolve()
    expect(calls).toBe(1)

    cache.revalidate('A|1', true)
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toBe(2)

    cache.revalidate('B|2')
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toBe(3)
    expect(cache.catalogFor('A|1')).toBeNull()
    expect(cache.catalogFor('B|2')).not.toBeNull()
    cache.dispose()
  })
})

describe('市场页目录驱动与缺失过滤', () => {
  it('MarketOverview 过滤掉 missing 指数并移除空分组与空系列', () => {
    const catalog = resolveMarketCatalog(serverCatalog({
      keyIndexGroups: [
        { id: 'broad', symbols: ['000001.SH', '899050.BJ'] },
        { id: 'bse', symbols: ['899050.BJ'] },
        { id: 'sse', symbols: ['000001.SH'] },
      ],
      sectorSeries: [
        { id: 'sseIndustry', kind: 'industry', symbols: ['000032.SH', '899050.BJ'] },
        { id: 'theme', kind: 'theme', symbols: ['899050.BJ'] },
      ],
    }))
    const missing = new Set(['899050.BJ'])
    expect(visibleKeyIndexGroups(catalog, missing)).toEqual([
      { id: 'broad', symbols: ['000001.SH'] },
      { id: 'sse', symbols: ['000001.SH'] },
    ])
    expect(visibleSectorSeries(catalog, missing)).toEqual([
      { id: 'sseIndustry', kind: 'industry', symbols: ['000032.SH'] },
    ])
  })

  it('MarketIndices 在目录没有 BJ 或 BJ 指数全部缺失时隐藏交易所，并只列出可见交易所', () => {
    const catalog = resolveMarketCatalog(serverCatalog())
    expect(catalog.exchanges).toEqual(['SH', 'SZ'])
    expect(resolveExchangeFilter(catalog, 'BJ')).toBe('all')
    expect(resolveExchangeFilter(catalog, 'SH')).toBe('SH')
    expect(resolveExchangeFilter(catalog, 'all')).toBe('all')
    expect(labelOrId((key) => key, 'market.indices.exchanges.', 'HK')).toBe('HK')
    expect(labelOrId((key) => (key === 'market.indices.exchanges.SH' ? '沪市' : key), 'market.indices.exchanges.', 'SH')).toBe('沪市')

    const fallback = fallbackMarketCatalog()
    const allBjMissing = new Set(['899050.BJ', '899601.BJ'])
    expect(visibleExchanges(fallback, new Set())).toContain('BJ')
    expect(visibleExchanges(fallback, new Set(['899050.BJ']))).toContain('BJ')
    expect(visibleExchanges(fallback, allBjMissing)).toEqual(['SH', 'SZ'])
    expect(resolveExchangeFilter(fallback, 'BJ', allBjMissing)).toBe('all')
    expect(resolveExchangeFilter(fallback, 'BJ', new Set())).toBe('BJ')

    const withBj = resolveMarketCatalog(serverCatalog({
      exchanges: ['SH', 'SZ', 'BJ', 'HK'],
      indices: [
        ...serverCatalog().indices,
        { symbol: '899050.BJ', name: '北证50', exchange: 'BJ' },
      ],
    }))
    expect(visibleExchanges(withBj, new Set())).toEqual(['SH', 'SZ', 'BJ'])
    expect(visibleExchanges(withBj, new Set(['899050.BJ']))).toEqual(['SH', 'SZ'])
  })

  it('MarketView 默认选目录第一只；选中 899050.BJ 等目录外指数时换成可用默认值', () => {
    const catalog = resolveMarketCatalog(serverCatalog())
    expect(defaultCatalogPageSymbol(catalog, 'overview')).toBe('000001.SH')
    expect(defaultCatalogPageSymbol(catalog, 'indices')).toBe('000001.SH')
    expect(defaultCatalogPageSymbol(catalog, 'sectors')).toBe('000032.SH')
    expect(isCatalogPageSymbol(catalog, 'indices', '899050.BJ')).toBe(false)
    expect(isCatalogPageSymbol(catalog, 'overview', '399997.SZ')).toBe(true)
    expect(isCatalogPageSymbol(catalog, 'sectors', '399997.SZ')).toBe(true)
    expect(isCatalogPageSymbol(catalog, 'indices', '000688.SH')).toBe(true)

    const fallback = fallbackMarketCatalog()
    expect(isCatalogPageSymbol(fallback, 'indices', '899050.BJ')).toBe(true)
  })

  it('IndexBar 把已不在目录的 899050.BJ 偏好整份清洗成目录默认值，合法偏好原样保留', () => {
    const catalog = resolveMarketCatalog(serverCatalog())
    expect(resolveMiniIndices(['000001.SH', '000688.SH', '899050.BJ'], catalog))
      .toEqual(['000001.SH', '399001.SZ', '399006.SZ'])
    expect(normalizeMiniIndices(['000001.SH', '000688.SH', '899050.BJ'], catalog.indexNames)).toBeNull()
    const stored = ['000001.SH', '000688.SH', '399006.SZ']
    expect(resolveMiniIndices(stored, catalog)).toBe(stored)
  })

  it('IndexPicker 按目录名称与常用列表搜索，不列出目录外的指数', () => {
    const catalog = resolveMarketCatalog(serverCatalog())
    const all = searchMiniIndices('', catalog)
    expect(all.map((option) => option.symbol)).toEqual([
      '000001.SH', '399001.SZ', '000688.SH', '399006.SZ',
    ])
    expect(all.some((option) => option.symbol === '899050.BJ')).toBe(false)
    expect(searchMiniIndices('科创', catalog).map((option) => option.symbol)).toEqual(['000688.SH'])
    expect(searchMiniIndices('北证', catalog)).toEqual([])
  })
})
