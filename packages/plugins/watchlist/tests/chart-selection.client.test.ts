import { describe, expect, it } from 'vitest'
import { stockChartOptions } from '@ftai/plugin-sdk/app'
import {
  createChartSelection,
  createDefaultChartSelection,
  normalizeMaIndicators,
} from '../src/client/lib/chart-selection.ts'

const { selectionKlineIndicators } = createChartSelection(stockChartOptions)

describe('watchlist chart selection', () => {
  it('主图叠加展开成各条线，再接副图', () => {
    expect(selectionKlineIndicators(createDefaultChartSelection()))
      .toEqual(['VOL'])
    expect(selectionKlineIndicators(createDefaultChartSelection(), true))
      .toEqual(['VOL'])
    expect(selectionKlineIndicators({ overlay: 'EMA', candlePane: null, intradayPane: null }, true))
      .toEqual(['EMA5', 'EMA10', 'EMA20'])
    expect(selectionKlineIndicators({ overlay: 'EMA', candlePane: null, intradayPane: null }))
      .toEqual(stockChartOptions.emaIndicators)
    expect(selectionKlineIndicators({ overlay: 'BOLL', candlePane: null, intradayPane: 'MACD' })).toEqual(['BOLL'])
    expect(selectionKlineIndicators({ overlay: 'BOLL', candlePane: null, intradayPane: 'MACD' }, true)).toEqual(['BOLL'])
    expect(selectionKlineIndicators({ overlay: 'MA', candlePane: 'RSI', intradayPane: null })).toEqual(['MA5', 'MA10', 'MA20', 'RSI'])
    expect(selectionKlineIndicators({ overlay: 'MA', candlePane: null, intradayPane: null }, false, ['MA30', 'MA250'])).toEqual(['MA30', 'MA250'])
    expect(selectionKlineIndicators({ overlay: 'MA', candlePane: null, intradayPane: null }, true, ['MA30'])).toEqual(['MA5', 'MA10', 'MA20'])
    expect(selectionKlineIndicators({ overlay: null, candlePane: null, intradayPane: null })).toEqual([])
  })
})

describe('均线勾选读回', () => {
  const options = ['MA5', 'MA10', 'MA20', 'MA30', 'MA60', 'MA250'] as const
  it('只留可选周期并按可选顺序排', () => {
    expect(normalizeMaIndicators(['MA250', 'MA120', 'MA5', 'BOLL'], options)).toEqual(['MA5', 'MA250'])
  })
  it('坏值或一条不剩返回 null', () => {
    expect(normalizeMaIndicators('MA5', options)).toBeNull()
    expect(normalizeMaIndicators(['MA120'], options)).toBeNull()
  })
})
