import { describe, expect, it } from 'vitest'
import { MINI_INDEX_DEFAULT, normalizeMiniIndices, replaceMiniIndex, searchMiniIndices } from '../src/client/lib/mini-index-bar.ts'

describe('小窗底部指数条', () => {
  it('偏好只认 3 只不重复、名称表里有的指数，否则整份作废', () => {
    expect(normalizeMiniIndices(['000300.SH', '000688.SH', '899050.BJ'])).toEqual(['000300.SH', '000688.SH', '899050.BJ'])
    expect(normalizeMiniIndices(['000300.SH', '000300.SH', '899050.BJ'])).toBeNull()
    expect(normalizeMiniIndices(['000300.SH', '000688.SH'])).toBeNull()
    expect(normalizeMiniIndices(['000300.SH', '000688.SH', '600519.SH'])).toBeNull()
    expect(normalizeMiniIndices(null)).toBeNull()
  })
  it('换成已在另一格的指数时两格互换，换成自己不变', () => {
    expect(replaceMiniIndex(MINI_INDEX_DEFAULT, 0, '000300.SH')).toEqual(['000300.SH', '399001.SZ', '399006.SZ'])
    expect(replaceMiniIndex(MINI_INDEX_DEFAULT, 0, '399006.SZ')).toEqual(['399006.SZ', '399001.SZ', '000001.SH'])
    expect(replaceMiniIndex(MINI_INDEX_DEFAULT, 1, '399001.SZ')).toBe(MINI_INDEX_DEFAULT)
  })
  it('空输入常用 6 只在前；按名称或代码（不分大小写、可带后缀）搜得到指数', () => {
    expect(searchMiniIndices('').slice(0, 3).map((o) => o.symbol)).toEqual(['000001.SH', '399001.SZ', '000300.SH'])
    expect(searchMiniIndices('').length).toBeGreaterThan(400)
    expect(searchMiniIndices('沪深300').map((o) => o.symbol)).toContain('000300.SH')
    expect(searchMiniIndices('000905.sh').map((o) => o.name)).toEqual(['中证500'])
    expect(searchMiniIndices('北证').map((o) => o.symbol)).toEqual(['899050.BJ', '899601.BJ'])
    expect(searchMiniIndices('不存在的指数')).toEqual([])
  })
})
