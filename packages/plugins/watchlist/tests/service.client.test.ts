/**
 * 界面一半的自选服务：宿主给回的 JSON 按信任边界逐条校验，宿主的错误码换成界面的两类错误。
 * 路径、方法与登录头在宿主一半（见 service.test.ts）；这里替身两个 remote 命名空间。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import { createWatchlistService } from '../src/client/services/watchlist-api.ts'
import { createLogger, logs } from './app-stub.ts'

const remote = {
  ftaiWatchlist: { list: vi.fn(), addSymbol: vi.fn(), removeSymbol: vi.fn(), newsFeed: vi.fn() },
  ftaiMarket: { searchSecurities: vi.fn() },
}
const ready = async () => ({ remote }) as unknown as Context
const { addWatchlist, fetchStockNewsFeed, fetchWatchlist, removeWatchlist, searchSecurities } = createWatchlistService({
  watchlist: ready,
  market: ready,
  logger: createLogger('watchlist'),
})

const ok = (value: unknown) => ({ ok: true, value })
const fail = (code: string, details: Record<string, unknown> = {}) => ({ ok: false, error: { code, message: code, details } })

const item = { board: 'sh', change_rate: 0.0123, close: '12.30', name: '示例证券', pinned: true, symbol: '600000' }
const searchItem = { name: '贵州茅台', symbol_id: '600519.SH', symbol: 'sh.600519' }
const newsItem = {
  id: 'news:601318.XSHG:1',
  type: 'news_summary',
  data: { title: '示例标题', summary: '**摘要**', source_urls: ['https://example.com/a'], source_domains: ['example.com', null] },
  cursor: 'opaque-cursor',
  date_time: '2026-09-15T10:32:00+08:00',
}

beforeEach(() => {
  for (const method of [...Object.values(remote.ftaiWatchlist), ...Object.values(remote.ftaiMarket)]) method.mockReset()
  logs.length = 0
})

describe('自选列表', () => {
  it('原样保留服务端的值，详细行情字段兼容字符串与数字两种编码', async () => {
    const detail = { ...item, change: '-10.07', avg: 1324.09, volume: 1553251, turnover: '2056646602.3', ts_nanos: '1780000000000000000' }
    remote.ftaiWatchlist.list.mockResolvedValue(ok([item, detail]))
    await expect(fetchWatchlist(['cn'])).resolves.toEqual([item, detail])
  })

  it('标的类型原样带给界面（判断指数用），不校验取值，缺失或意外都不拒绝整张列表', async () => {
    const items = [{ ...item, type: 'index' }, { ...item, symbol: '600001', type: 42 }, item]
    remote.ftaiWatchlist.list.mockResolvedValue(ok(items))
    await expect(fetchWatchlist(['cn'])).resolves.toEqual(items)
  })

  it('缺失的行情字段与 null 的板块、价格都接受，字段形状不对整批不可用', async () => {
    remote.ftaiWatchlist.list.mockResolvedValue(ok([{ ...item, board: null, close: null, change_rate: null, name: null, pe_ttm: null }]))
    await expect(fetchWatchlist(['cn'])).resolves.toHaveLength(1)
    for (const bad of [{ ...item, pinned: 'yes' }, { ...item, pe_ttm: 'abc' }, { ...item, change_rate: Number.NaN }]) {
      remote.ftaiWatchlist.list.mockResolvedValue(ok([bad]))
      await expect(fetchWatchlist(['cn'])).rejects.toMatchObject({ kind: 'unavailable' })
    }
    remote.ftaiWatchlist.list.mockResolvedValue(ok({ items: [item] }))
    await expect(fetchWatchlist(['cn'])).rejects.toMatchObject({ kind: 'unavailable' })
  })

  it('未登录是 unauthorized、不记日志；其余失败是 unavailable，日志只记错误码', async () => {
    remote.ftaiWatchlist.list.mockResolvedValue(fail('ftai-watchlist/signed-out'))
    await expect(fetchWatchlist(['cn'])).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(logs).toEqual([])

    remote.ftaiWatchlist.list.mockResolvedValue(fail('ftai-watchlist/unavailable'))
    await expect(fetchWatchlist(['cn'])).rejects.toMatchObject({ kind: 'unavailable' })
    remote.ftaiWatchlist.list.mockRejectedValue(new Error('connection lost'))
    await expect(fetchWatchlist(['cn'])).rejects.toMatchObject({ kind: 'unavailable' })
    expect(logs.map((entry) => [entry.level, entry.details[0]])).toEqual([
      ['warn', { request: 'watchlist', error: 'ftai-watchlist/unavailable' }],
      ['warn', { request: 'watchlist', error: 'remote_failed', detail: 'connection lost' }],
    ])
  })

  it('主动取消原样抛出，不记日志', async () => {
    const before = new AbortController()
    before.abort()
    await expect(fetchWatchlist(['cn'], before.signal)).rejects.toBe(before.signal.reason)
    expect(remote.ftaiWatchlist.list).not.toHaveBeenCalled()

    // 请求途中取消：宿主随后报错也按取消处理。
    const during = new AbortController()
    remote.ftaiWatchlist.list.mockImplementation(async () => {
      during.abort()
      return fail('ftai-watchlist/unavailable')
    })
    const error = await fetchWatchlist(['cn'], during.signal).catch((reason: unknown) => reason)
    expect(error).toBe(during.signal.reason)
    expect(logs).toEqual([])
  })
})

describe('个股资讯', () => {
  it('游标原样交给宿主，条目只校验类型', async () => {
    remote.ftaiWatchlist.newsFeed.mockResolvedValue(ok([newsItem]))
    await expect(fetchStockNewsFeed('601318.SH', null)).resolves.toEqual([newsItem])
    await fetchStockNewsFeed('601318.SH', 'a b/c=')
    expect(remote.ftaiWatchlist.newsFeed).toHaveBeenLastCalledWith('601318.SH', 'a b/c=', undefined)

    remote.ftaiWatchlist.newsFeed.mockResolvedValue(ok([{ ...newsItem, data: { ...newsItem.data, source_urls: 'x' } }]))
    await expect(fetchStockNewsFeed('601318.SH', null)).rejects.toMatchObject({ kind: 'unavailable' })
    remote.ftaiWatchlist.newsFeed.mockResolvedValue(fail('ftai-watchlist/signed-out'))
    await expect(fetchStockNewsFeed('601318.SH', null)).rejects.toMatchObject({ kind: 'unauthorized' })
  })
})

describe('证券搜索与加减自选', () => {
  it('搜索词去掉首尾空白、固定条数交给行情插件，只留展示用的字段', async () => {
    remote.ftaiMarket.searchSecurities.mockResolvedValue(ok([{ ...searchItem, exchange: 'SSE' }]))
    await expect(searchSecurities('  茅台 A  ', ['cn'])).resolves.toEqual([searchItem])
    expect(remote.ftaiMarket.searchSecurities).toHaveBeenLastCalledWith('茅台 A', 50, ['cn'], undefined)
  })

  it('数据源没有名称的标的用代码当名称', async () => {
    remote.ftaiMarket.searchSecurities.mockResolvedValue(ok([{ name: null, symbol_id: 'AAPL', symbol: 'AAPL.US' }]))
    await expect(searchSecurities('aapl', ['cn', 'us'])).resolves.toEqual([{ name: 'AAPL', symbol_id: 'AAPL', symbol: 'AAPL.US' }])
  })

  it('带状态前缀的简称搜不到时去掉前缀再搜，前缀后不是汉字时不去', async () => {
    remote.ftaiMarket.searchSecurities.mockReset()
    remote.ftaiMarket.searchSecurities.mockResolvedValueOnce(ok([])).mockResolvedValueOnce(ok([searchItem]))
    await expect(searchSecurities('c联亚', ['cn'])).resolves.toEqual([searchItem])
    expect(remote.ftaiMarket.searchSecurities.mock.calls.map((call) => call[0])).toEqual(['c联亚', '联亚'])

    for (const [query, retry] of [['*ST康佳', '康佳'], ['XD中国平安', '中国平安'], ['N联亚', '联亚']]) {
      remote.ftaiMarket.searchSecurities.mockReset()
      remote.ftaiMarket.searchSecurities.mockResolvedValue(ok([]))
      await searchSecurities(query, ['cn'])
      expect(remote.ftaiMarket.searchSecurities).toHaveBeenLastCalledWith(retry, 50, ['cn'], undefined)
    }

    // 有结果、或前缀后不是汉字（拼音缩写、英文名）时只搜一次。
    for (const [query, result] of [['C联亚', [searchItem]], ['CATL', []], ['ST', []]] as const) {
      remote.ftaiMarket.searchSecurities.mockReset()
      remote.ftaiMarket.searchSecurities.mockResolvedValue(ok([...result]))
      await searchSecurities(query, ['cn'])
      expect(remote.ftaiMarket.searchSecurities).toHaveBeenCalledTimes(1)
    }
  })

  it('空搜索不发请求，结果形状不对时不可用，行情插件的错误记日志', async () => {
    await expect(searchSecurities(' \t', ['cn'])).resolves.toEqual([])
    expect(remote.ftaiMarket.searchSecurities).not.toHaveBeenCalled()
    remote.ftaiMarket.searchSecurities.mockResolvedValue(ok([{ ...searchItem, symbol: ' ' }]))
    await expect(searchSecurities('茅台', ['cn'])).rejects.toMatchObject({ kind: 'unavailable' })
    remote.ftaiMarket.searchSecurities.mockResolvedValue(fail('ftai-market/rejected', { status: 502 }))
    await expect(searchSecurities('茅台', ['cn'])).rejects.toMatchObject({ kind: 'unavailable' })
    expect(logs.at(-1)?.details[0]).toEqual({ request: 'market search', error: 'ftai-market/rejected' })
  })

  it('加减自选交给宿主一半，未登录与不可用分开', async () => {
    remote.ftaiWatchlist.addSymbol.mockResolvedValue(ok(undefined))
    remote.ftaiWatchlist.removeSymbol.mockResolvedValue(ok(undefined))
    await addWatchlist('sh/600519?raw')
    await removeWatchlist('sh/600519?raw')
    expect(remote.ftaiWatchlist.addSymbol).toHaveBeenCalledWith('sh/600519?raw', undefined)
    expect(remote.ftaiWatchlist.removeSymbol).toHaveBeenCalledWith('sh/600519?raw', undefined)

    remote.ftaiWatchlist.addSymbol.mockResolvedValue(fail('ftai-watchlist/signed-out'))
    await expect(addWatchlist(searchItem.symbol)).rejects.toMatchObject({ kind: 'unauthorized' })
    remote.ftaiWatchlist.removeSymbol.mockResolvedValue(fail('ftai-watchlist/invalid-argument'))
    await expect(removeWatchlist(searchItem.symbol)).rejects.toMatchObject({ kind: 'unavailable' })
  })
})
