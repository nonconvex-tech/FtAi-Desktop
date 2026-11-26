import type { FinancialReport, SecurityInfo, StockCandlestick } from '@ftai/market-data'
import Decimal from 'decimal.js'
import { describe, expect, it } from 'vitest'
import {
  annualizedPe,
  annualReports,
  indicatorPeriods,
  mergeIntraday,
  priorYearReport,
  profitBars,
  range52w,
  reportPeriodLabel,
  reportType,
  shanghaiDay,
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
  it('recognises report periods and builds language-independent labels', () => {
    expect(['2025-03-31', '2025-06-30', '2025-09-30', '2025-12-31'].map(reportType))
      .toEqual(['q1', 'h1', 'q3', 'annual'])
    expect(reportType('2025-05-31')).toBeNull()
    expect(reportPeriodLabel('2024-12-31')).toBe('2024')
    expect(reportPeriodLabel('2025-03-31')).toBe('2025Q1')
    expect(reportPeriodLabel('2025-06-30')).toBe('2025H1')
    expect(reportPeriodLabel('2025-09-30')).toBe('2025Q3')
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

  it('keys trading days by Shanghai date regardless of the local time zone', () => {
    // UTC 2026-10-19 16:30 已是上海 10 月 20 日 00:30。
    expect(shanghaiDay(Date.UTC(2026, 9, 19, 16, 30))).toBe('2026-10-20')
    expect(shanghaiDay(Date.UTC(2026, 9, 19, 15, 59))).toBe('2026-10-19')
  })

  it('converts share counts to whole lots and keeps missing values empty', () => {
    expect(toLots(new Decimal(90029))).toBe(900)
    expect(toLots(new Decimal(-10345901))).toBe(-103459)
    expect(toLots(new Decimal(0))).toBe(0)
    expect(toLots(null)).toBeNull()
    expect(toLots(undefined)).toBeNull()
  })

  it('builds indicator columns from two annual reports and a newer interim report', () => {
    const reports = [
      report('2025-06-30', '25'), report('2024-12-31', '40'),
      report('2023-12-31', '30'), report('2022-12-31', '20'),
    ]
    expect(indicatorPeriods(reports).map((item) => item.reporting_period))
      .toEqual(['2023-12-31', '2024-12-31', '2025-06-30'])
  })

  it('builds five annual bars, a newer interim bar, and two forecast slots', () => {
    const reports = [
      report('2025-06-30', '25'),
      ...[2024, 2023, 2022, 2021, 2020, 2019].map((year) => report(`${year}-12-31`, String(year))),
    ]
    const bars = profitBars(reports)
    expect(bars.map((bar) => bar.label + bar.suffix)).toEqual(['20', '21', '22', '23', '24', '25H1', '25E', '26E'])
    expect(bars.slice(-2).every((bar) => bar.kind === 'forecast' && bar.net_profit === null)).toBe(true)
    expect(profitBars([report('2024-12-31', '1'), report('2024-09-30', '1')]).some((bar) => bar.kind === 'interim')).toBe(false)
    expect(profitBars([])).toEqual([])
  })
})
