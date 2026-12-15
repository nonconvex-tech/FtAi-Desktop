import Decimal from 'decimal.js'
import type { StockTradingStatus } from '@ftai/market-data'

type DecimalInput = Decimal.Value | null | undefined

/** 列表原始值与详情 Decimal 值共用同一分时基准，不要求先补齐整份行情。 */
export interface IntradayQuote {
  close?: DecimalInput
  change?: DecimalInput
  prev_close?: DecimalInput
  float_a_shares?: DecimalInput
  type?: unknown
}

export function finiteDecimal(value: DecimalInput): Decimal | null {
  if (value === null || value === undefined) return null
  try {
    const decimal = new Decimal(value)
    return decimal.isFinite() ? decimal : null
  } catch { return null }
}

/** 上游 prev_close 偶发与涨跌不同基准，优先按最新价减涨跌；开盘前等缺值时才退回昨收。 */
export function intradayReferenceClose(close: DecimalInput, change: DecimalInput, prevClose: DecimalInput): Decimal | null {
  const price = finiteDecimal(close), delta = finiteDecimal(change)
  const derived = price && delta ? price.minus(delta) : null
  if (derived?.gt(0)) return derived
  const fallback = finiteDecimal(prevClose)
  return fallback?.gt(0) ? fallback : null
}

/**
 * 新交易日开盘前（9:30 之前的几个交易状态）上游已清空前一日分时、当日还没有分钟数据，分时接口返回空；
 * 这时空分时显示「即将开盘」，不显示「暂无数据」，免得用户以为出错了。状态未知（null）时按普通空态处理。
 */
export function isBeforeOpen(status: StockTradingStatus | null | undefined): boolean {
  return status === 'closed_pre_open' || status === 'open_call_auction' || status === 'pre_open'
}

/** 指数没有成交均价；资料尚未到达时也先隐藏，避免加载期间闪现均价线。 */
export function showsIntradayVwap(info: { type?: unknown } | null | undefined): boolean {
  return !!info && info.type !== 'index'
}
