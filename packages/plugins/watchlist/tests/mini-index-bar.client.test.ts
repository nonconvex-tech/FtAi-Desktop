import { describe, expect, it } from 'vitest'
import { MINI_INDEX_DEFAULT, normalizeMiniIndices, replaceMiniIndex } from '../src/client/lib/mini-index-bar.ts'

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
})
