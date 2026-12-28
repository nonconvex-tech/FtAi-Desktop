import { describe, expect, it } from 'vitest'
import {
  MINI_INDEX_DEFAULT,
  normalizeMiniIndices,
  normalizeStoredMiniIndices,
  replaceMiniIndex,
} from '../src/client/lib/mini-index-bar.ts'

describe('小窗底部指数条', () => {
  it('偏好只认 3 只不重复、名称表里有的指数，否则整份作废', () => {
    expect(normalizeMiniIndices(['000300.SH', '000688.SH', '899050.BJ'])).toEqual(['000300.SH', '000688.SH', '899050.BJ'])
    expect(normalizeMiniIndices(['000300.SH', '000300.SH', '899050.BJ'])).toBeNull()
    expect(normalizeMiniIndices(['000300.SH', '000688.SH'])).toBeNull()
    expect(normalizeMiniIndices(['000300.SH', '000688.SH', '600519.SH'])).toBeNull()
    expect(normalizeMiniIndices(null)).toBeNull()
  })
  it('偏好结构校验不依赖本地名称表，后端新增指数重启后保留；目录校验仍可将其拒掉', () => {
    const added = ['999999.SH', '000300.SH', '000688.SH']
    expect(normalizeStoredMiniIndices(added)).toEqual(added)
    expect(normalizeStoredMiniIndices(['000300.SH', '000300.SH', '899050.BJ'])).toBeNull()
    expect(normalizeStoredMiniIndices(['', '000300.SH', '000688.SH'])).toBeNull()
    expect(normalizeStoredMiniIndices(['  ', '000300.SH', '000688.SH'])).toBeNull()
    expect(normalizeStoredMiniIndices('nope')).toBeNull()
    expect(normalizeMiniIndices(added)).toBeNull()
    expect(normalizeMiniIndices(added, new Map([['999999.SH', '新指数'], ['000300.SH', '沪深300'], ['000688.SH', '科创50']])))
      .toEqual(added)
  })
  it('换成已在另一格的指数时两格互换，换成自己不变', () => {
    expect(replaceMiniIndex(MINI_INDEX_DEFAULT, 0, '000300.SH')).toEqual(['000300.SH', '399001.SZ', '399006.SZ'])
    expect(replaceMiniIndex(MINI_INDEX_DEFAULT, 0, '399006.SZ')).toEqual(['399006.SZ', '399001.SZ', '000001.SH'])
    expect(replaceMiniIndex(MINI_INDEX_DEFAULT, 1, '399001.SZ')).toBe(MINI_INDEX_DEFAULT)
  })
})
