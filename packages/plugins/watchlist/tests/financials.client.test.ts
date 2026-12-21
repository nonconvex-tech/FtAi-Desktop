import type { FinancialReport, SecurityInfo, StockCandlestick } from '@ftai/market-data'
import Decimal from 'decimal.js'
import { describe, expect, it } from 'vitest'
import {
  annualizedPe,
  annualReports,
  indicatorPeriods,
  matrixReports,
  mergeIntraday,
  priorYearReport,
  range52w,
  reportPeriodLabel,
  reportScale,
  reportType,
  toLots,
  yoy,
} from '../src/client/components/watchlist-financials.ts'

const report = (reporting_period: string, net_profit: string, revenue = '100'): FinancialReport => ({
  reporting_period,
  revenue,
  net_profit,
  eps: '1',
})

describe('watchlist financial helpers', () => {
  it('compares magnitudes within a period and plots losses below the same zero line', () => {
    const scale = reportScale([-30, null, 10, 0])
    expect(scale.length(-30)).toBe(1)
    expect(scale.length(10)).toBeCloseTo(1 / 3)
    expect(scale.baseline).toBe(0.75)
    expect(scale.height(10)).toBe(0.25)
    expect(scale.height(-30)).toBe(0.75)
    expect(reportScale([-5, -10]).baseline).toBe(1)
    const empty = reportScale([null, 0])
    expect(empty.height(0)).toBe(0)
    expect(empty.length(0)).toBe(0)
  })

  it('recognises report periods and builds language-independent labels', () => {
    expect(['2025-03-31', '2025-06-30', '2025-09-30', '2025-12-31'].map(reportType))
      .toEqual(['q1', 'h1', 'q3', 'annual'])
    expect(reportType('2025-05-31')).toBeNull()
    expect(reportPeriodLabel('2024-12-31')).toBe('2024')
    expect(reportPeriodLabel('2025-03-31')).toBe('2025Q1')
    expect(reportPeriodLabel('2025-06-30')).toBe('2025H1')
    expect(reportPeriodLabel('2025-09-30')).toBe('2025Q3')
  })

  it('keeps valid matrix periods even when other reports have invalid dates', () => {
    const annual = report('2025-12-31', '40')
    const invalid = ['N/A', 'xxxx-12-31', '2025-05-31'].map(date => report(date, '10'))
    expect(matrixReports([annual, ...invalid])).toEqual([annual])
    expect(matrixReports(invalid)).toEqual([])
  })

  it('selects annual and prior-year reports', () => {
    const reports = [
      report('2024-12-31', '40'), report('2025-03-31', '12'),
      report('2024-03-31', '10'), report('2023-12-31', '30'),
    ]
    expect(annualReports(reports).map((item) => item.reporting_period)).toEqual(['2024-12-31', '2023-12-31'])
    expect(priorYearReport(reports, '2025-03-31')?.reporting_period).toBe('2024-03-31')
    expect(priorYearReport(reports, '2023-03-31')).toBeNull()
  })

  it('calculates YoY and annualised PE with loss and missing-value guards', () => {
    expect(yoy(120, 100)).toBe(0.2)
    expect(yoy(-80, -100)).toBe(0.2)
    expect(yoy(1, 0)).toBeNull()
    expect(yoy(null, 1)).toBeNull()
    expect(annualizedPe(1000, 50, '2025-06-30')).toBe(10)
    expect(annualizedPe(1000, -50, '2025-06-30')).toBeNull()
  })

  it('finds the 52-week candle range', () => {
    const candle = (high: number, low: number): StockCandlestick => ({
      openTimeMillis: 1,
      closeTimeMillis: 2,
      open: new Decimal(1),
      high: new Decimal(high),
      low: new Decimal(low),
      close: new Decimal(1),
      turnover: new Decimal(1),
      volume: new Decimal(1),
    })
    expect(range52w([])).toBeNull()
    expect(range52w([candle(12, 9), candle(15, 10)])).toEqual({ high: 15, low: 9 })
  })

  it('extends the 52-week range with the live intraday high and low', () => {
    const history = { high: 15, low: 9 }
    expect(mergeIntraday(history, 16, 10)).toEqual({ high: 16, low: 9 })
    expect(mergeIntraday(history, 14, 8.5)).toEqual({ high: 15, low: 8.5 })
    expect(mergeIntraday(history, null, null)).toEqual(history)
  })

  it('converts share counts to whole lots and keeps missing values empty', () => {
    expect(toLots(new Decimal(90029), 100)).toBe(900)
    expect(toLots(new Decimal(-10345901), 100)).toBe(-103459)
    expect(toLots(new Decimal(0), 100)).toBe(0)
    expect(toLots(new Decimal(90029), 1)).toBe(90029)
    expect(toLots(null, 100)).toBeNull()
    expect(toLots(undefined, 100)).toBeNull()
  })

  it('builds indicator columns from two annual reports and a newer interim report', () => {
    const reports = [
      report('2025-06-30', '25'), report('2024-12-31', '40'),
      report('2023-12-31', '30'), report('2022-12-31', '20'),
    ]
    expect(indicatorPeriods(reports).map((item) => item.reporting_period))
      .toEqual(['2023-12-31', '2024-12-31', '2025-06-30'])
  })

  it('does not use a different reporting period or skip a missing year for growth', () => {
    const reports = [report('2025-06-30', '25'), report('2024-03-31', '20'), report('2023-06-30', '15')]
    expect(yoy(reports[0]!.net_profit, priorYearReport(reports, '2025-06-30')?.net_profit)).toBeNull()
  })
})
