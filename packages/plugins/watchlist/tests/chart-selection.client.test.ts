import { describe, expect, it } from 'vitest'
import { stockChartOptions } from '@ftai/plugin-sdk/app'
import {
  createChartSelection,
  createDefaultChartSelection,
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
    expect(selectionKlineIndicators({ overlay: 'MA', candlePane: 'RSI', intradayPane: null })).toEqual([...stockChartOptions.maIndicators, 'RSI'])
    expect(selectionKlineIndicators({ overlay: 'MA', candlePane: null, intradayPane: null }, true)).toEqual(['MA5', 'MA10', 'MA20'])
    expect(selectionKlineIndicators({ overlay: null, candlePane: null, intradayPane: null })).toEqual([])
  })
})
