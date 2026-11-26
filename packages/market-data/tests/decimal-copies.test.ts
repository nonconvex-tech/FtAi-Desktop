/**
 * 应用与插件各自打进一份 decimal.js，插件算出的 Decimal 会交给应用的图表组件与另一份的 Decimal 一起运算。
 * decimal.js 不靠 instanceof 认实例（按原型上的 `toStringTag`），所以两份之间的运算、比较与构造照常；
 * 两份都用默认配置（应用与插件都不改 precision / rounding），结果一致。这里用 ESM 与 CJS 两个入口得到两份实现来确认。
 */
import { createRequire } from 'node:module'
import Decimal from 'decimal.js'
import { expect, test } from 'vitest'

const Other = createRequire(import.meta.url)('decimal.js') as typeof Decimal

test('两份 decimal.js 是不同的实现', () => {
  expect(Other).not.toBe(Decimal)
  expect(new Other(1)).not.toBeInstanceOf(Decimal)
})

test('两份之间的运算、比较与构造照常', () => {
  const a = new Decimal('1.1')
  const b = new Other('2.2')
  expect(a.plus(b).toString()).toBe('3.3')
  expect(b.minus(a).toString()).toBe('1.1')
  expect(a.mul(b).div(new Other(2)).toString()).toBe('1.21')
  expect(Decimal.max(a, b).toString()).toBe('2.2')
  expect(Other.min(a, b).toString()).toBe('1.1')
  expect(b.gt(a)).toBe(true)
  expect(a.eq(new Other('1.10'))).toBe(true)
  expect(new Decimal(b).toString()).toBe('2.2')
  expect(new Other(a).toNumber()).toBe(1.1)
})
