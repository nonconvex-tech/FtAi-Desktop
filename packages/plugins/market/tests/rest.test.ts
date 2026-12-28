/**
 * 行情 REST 的纯逻辑：服务端下发的行情源只留 wss 且带私有 CA 的（规则同旧版界面的 market-realtime 服务）；响应的读取与可缓存时长。
 */
import { describe, expect, it } from 'vitest'
import {
  freshForMs, marketCatalogPath, marketIndicesPath, marketStatusPath, parseRealtimeSources, readMarketJson,
} from '../src/rest.ts'

describe('行情源', () => {
  it('只留 wss、带 CA 且声明了交易所的，交易所统一成大写，保持服务端给的顺序；形状不对时为空', () => {
    expect(parseRealtimeSources([
      { id: 'a', url: 'wss://a.test/ws', ca_pem: 'CA-A', exchanges: ['SH', 'sz'] },
      { id: 'b', url: 'ws://b.test/ws', ca_pem: 'CA-B', exchanges: ['SH'] },
      { id: 'c', url: 'wss://c.test/ws', ca_pem: '  ', exchanges: ['SH'] },
      { id: 'd', url: 'wss://d.test/ws', exchanges: ['SH'] },
      { id: 'f', url: 'wss://f.test/ws', ca_pem: 'CA-F' },
      { id: 'g', url: 'wss://g.test/ws', ca_pem: 'CA-G', exchanges: [] },
      { id: 'h', url: 'wss://h.test/ws', ca_pem: 'CA-H', exchanges: ['SH', 1] },
      'junk',
      { id: 'e', url: 'wss://e.test/ws', ca_pem: 'CA-E', exchanges: ['SH'] },
    ])).toEqual([
      { id: 'a', url: 'wss://a.test/ws', caPem: 'CA-A', exchanges: ['SH', 'SZ'] },
      { id: 'e', url: 'wss://e.test/ws', caPem: 'CA-E', exchanges: ['SH'] },
    ])
    expect(parseRealtimeSources({ sources: [] })).toEqual([])
    expect(parseRealtimeSources(null)).toEqual([])
  })
})

describe('路径', () => {
  it('按市场拼交易状态路径，市场标识形状不对时拒绝', () => {
    expect(marketStatusPath('cn')).toBe('/api/v2/market/markets/cn/status')
    for (const market of ['', 'CN', '../x', 'c n']) {
      expect(() => marketStatusPath(market)).toThrow(expect.objectContaining({ code: 'ftai-market/invalid-argument' }))
    }
  })

  it('按市场拼目录与批量指数路径；symbols 缺省或为空时不带查询参数，代码逐个编码后逗号连接', () => {
    expect(marketCatalogPath('cn')).toBe('/api/v2/market/markets/cn/catalog')
    expect(marketIndicesPath('cn')).toBe('/api/v2/market/markets/cn/indices')
    expect(marketIndicesPath('cn', [])).toBe('/api/v2/market/markets/cn/indices')
    expect(marketIndicesPath('cn', ['000001.SH', '399001.SZ']))
      .toBe('/api/v2/market/markets/cn/indices?symbols=000001.SH,399001.SZ')
    expect(marketIndicesPath('cn', ['A/B.SH'])).toBe('/api/v2/market/markets/cn/indices?symbols=A%2FB.SH')
    for (const market of ['', 'CN', '../x']) {
      expect(() => marketCatalogPath(market)).toThrow(expect.objectContaining({ code: 'ftai-market/invalid-argument' }))
      expect(() => marketIndicesPath(market)).toThrow(expect.objectContaining({ code: 'ftai-market/invalid-argument' }))
    }
    for (const symbols of [[''], ['x'.repeat(33)], Array.from({ length: 601 }, (_, index) => `${index}.SH`)]) {
      expect(() => marketIndicesPath('cn', symbols)).toThrow(expect.objectContaining({ code: 'ftai-market/invalid-argument' }))
    }
    expect(() => marketIndicesPath('cn', Array.from({ length: 600 }, (_, index) => `${index}.SH`))).not.toThrow()
  })
})

describe('响应', () => {
  it('200 + null 原样给出；空响应与非 JSON 为 invalid-response；失败不带响应体', () => {
    expect(readMarketJson({ status: 200, body: 'null' })).toBeNull()
    expect(() => readMarketJson({ status: 200, body: '' })).toThrow(expect.objectContaining({ code: 'ftai-market/invalid-response' }))
    let rejected: unknown
    try {
      readMarketJson({ status: 500, body: '{"access_token":"secret"}' })
    } catch (error) {
      rejected = error
    }
    expect(rejected).toMatchObject({ code: 'ftai-market/rejected', details: { status: 500 } })
    expect(JSON.stringify(rejected)).not.toContain('secret')
  })
})

describe('可缓存时长', () => {
  const ttl = (headers: Record<string, string>) => freshForMs(new Headers(headers))
  it('按 max-age 减去 Age；不可缓存的指令、没写或写错 max-age 时为 0', () => {
    expect(ttl({ 'cache-control': 'public, max-age=3599' })).toBe(3_599_000)
    expect(ttl({ 'cache-control': 'Max-Age=60', age: '20' })).toBe(40_000)
    expect(ttl({ 'cache-control': 'max-age=60', age: '90' })).toBe(0)
    for (const cacheControl of ['no-store', 'no-cache, max-age=60', 'private, max-age=60', 'public', 'max-age=abc', 'max-age=-5']) {
      expect(ttl({ 'cache-control': cacheControl })).toBe(0)
    }
    expect(ttl({})).toBe(0)
  })
})
