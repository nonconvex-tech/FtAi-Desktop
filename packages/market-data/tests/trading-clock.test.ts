/**
 * 按市场的交易时钟与市场注册表：A 股的槽位与原先写死的 9:30–15:00 一致；夏令时用一个虚构的纽约时区市场验证。
 */
import { describe, expect, test } from 'vitest'
import {
  afterCloseCursorMillis,
  elapsedTradingMinutes,
  MARKETS,
  marketClock,
  marketMonthRange,
  marketOfSymbol,
  parseMarketSymbol,
  priceDecimalsOf,
  quoteDataTimeMillis,
  resolveMarketStatus,
  tradingMinuteOf,
  tradingMinutesPerDay,
  type MarketDefinition,
} from '../src/index.ts'

const CN = MARKETS.cn
/** 虚构的单时段市场：纽约时区 9:30–16:00，用来验证夏令时与单时段的换算，不代表任何真实市场的规则。 */
const NY: MarketDefinition = {
  ...CN,
  timeZone: 'America/New_York',
  sessions: [{ open: 9 * 60 + 30, close: 16 * 60 }],
  lotSize: 1,
  currency: 'USD',
}
/** 上海时间某日某刻。 */
const sh = (day: number, hour: number, minute: number) => Date.UTC(2026, 6, day, hour - 8, minute)

describe('A 股交易分钟', () => {
  test('开盘前并入 9:30、午休并入 11:30、收盘后并入 15:00，槽位扣掉午休', () => {
    const dayStartMillis = Date.UTC(2026, 6, 27, -8)
    const cases: Array<[number, number, number]> = [
      [sh(27, 9, 15), sh(27, 9, 30), 0],
      [sh(27, 9, 30), sh(27, 9, 30), 0],
      [sh(27, 9, 30) + 1, sh(27, 9, 31), 1],
      [sh(27, 11, 30), sh(27, 11, 30), 120],
      [sh(27, 12, 0), sh(27, 11, 30), 120],
      [sh(27, 13, 0), sh(27, 11, 30), 120],
      [sh(27, 13, 1), sh(27, 13, 1), 121],
      [sh(27, 15, 0), sh(27, 15, 0), 240],
      [sh(27, 16, 9), sh(27, 15, 0), 240],
    ]
    for (const [time, closeTimeMillis, slot] of cases) {
      expect(tradingMinuteOf(CN, time)).toEqual({ dayStartMillis, closeTimeMillis, slot })
    }
    expect(tradingMinutesPerDay(CN)).toBe(240)
  })

  test('已过交易分钟按开盘不晚于它的最后一段线性延伸', () => {
    const minutes = (hour: number, minute: number) => hour * 60 + minute
    expect(elapsedTradingMinutes(CN, minutes(9, 25))).toBe(-5)
    expect(elapsedTradingMinutes(CN, minutes(11, 45))).toBe(135)
    expect(elapsedTradingMinutes(CN, minutes(13, 0))).toBe(120)
    expect(elapsedTradingMinutes(CN, minutes(14, 55))).toBe(235)
  })

  test('收盘后游标为当天收盘后一分钟', () => {
    expect(afterCloseCursorMillis(CN, '2026-07-27')).toBe(Date.parse('2026-07-27T15:01:00+08:00'))
  })
})

describe('带夏令时的时区', () => {
  // 2026-03-08 美东进入夏令时：03-06（周五）为 UTC-5，03-09（周一）为 UTC-4
  test('当地日期、星期与 0 点随夏令时切换', () => {
    expect(marketClock(NY, Date.UTC(2026, 2, 6, 14, 31))).toEqual({
      dateKey: '2026-03-06', weekday: 5, minutes: 9 * 60 + 31, dayStartMillis: Date.UTC(2026, 2, 6, 5),
    })
    expect(marketClock(NY, Date.UTC(2026, 2, 9, 13, 31))).toEqual({
      dateKey: '2026-03-09', weekday: 1, minutes: 9 * 60 + 31, dayStartMillis: Date.UTC(2026, 2, 9, 4),
    })
  })

  test('交易分钟、数据时间与状态按当地时段计算', () => {
    expect(tradingMinuteOf(NY, Date.UTC(2026, 2, 9, 13, 31))).toEqual({
      dayStartMillis: Date.UTC(2026, 2, 9, 4), closeTimeMillis: Date.UTC(2026, 2, 9, 13, 31), slot: 1,
    })
    expect(tradingMinuteOf(NY, Date.UTC(2026, 2, 9, 22)).closeTimeMillis).toBe(Date.UTC(2026, 2, 9, 20))
    expect(tradingMinutesPerDay(NY)).toBe(390)
    expect(quoteDataTimeMillis(NY, Date.UTC(2026, 2, 9, 21, 30))).toBe(Date.UTC(2026, 2, 9, 20))
    expect(resolveMarketStatus(NY, Date.UTC(2026, 2, 9, 14), Date.UTC(2026, 2, 9, 15))).toBe('trading')
    expect(resolveMarketStatus(NY, Date.UTC(2026, 2, 9, 14), Date.UTC(2026, 2, 9, 12))).toBe('preOpen')
    expect(resolveMarketStatus(NY, Date.UTC(2026, 2, 9, 14), Date.UTC(2026, 2, 9, 20, 30))).toBe('closed')
  })

  test('自然月的起止为当地 0 点', () => {
    expect(marketMonthRange(NY, Date.UTC(2026, 2, 15))).toEqual({ start: Date.UTC(2026, 2, 1, 5), end: Date.UTC(2026, 3, 1, 4) })
  })
})

test('数据时间就是报价时刻的市场，盘前盘后与夜盘原样显示', () => {
  const night = Date.UTC(2026, 11, 23, 7, 46, 15)
  expect(quoteDataTimeMillis(MARKETS.us, night)).toBe(night)
})

describe('市场注册表', () => {
  test('后缀认短写与长写、不分大小写，标准写法为短后缀；代码格式不对或市场未登记时为 null', () => {
    expect(parseMarketSymbol('600000.XSHG')).toMatchObject({ code: '600000', symbol: '600000.SH', exchange: { suffix: 'SH' } })
    expect(parseMarketSymbol('000001.sz')?.symbol).toBe('000001.SZ')
    expect(parseMarketSymbol('830799.BJSE')?.market.id).toBe('cn')
    expect(parseMarketSymbol('BRK.B.us')).toMatchObject({ code: 'BRK.B', symbol: 'BRK.B.US', market: { id: 'us' } })
    for (const symbol of ['12345.SH', '600000', '.SH', '00700.HK', '600000.SH.SZ', '600000.US', 'BRK..US', '.US']) {
      expect(marketOfSymbol(symbol)).toBeNull()
    }
  })

  test('价格位数按标的类型取，表外的类型用缺省', () => {
    expect(priceDecimalsOf(CN, 'etf')).toBe(3)
    expect(priceDecimalsOf(CN, 'stock')).toBe(2)
    expect(priceDecimalsOf(CN, null)).toBe(2)
  })
})
