import type { MessageScope } from '@ftai/plugin-sdk/features'

/** 往前多久之内用相对时间（「3 分钟前」「昨天」），更早的写日期。 */
const RELATIVE_WITHIN_DAYS = 7

/**
 * 「最近连接」这类时间：一周内按当前语言写相对时间，更早的写日期；`full` 是带时分的完整时间，给 title。
 * 12/24 小时制交给语言环境，不写死。作用域只给了 `d`，相对时间按作用域的语言用 Intl.RelativeTimeFormat。
 */
export function sinceLabel(scope: Pick<MessageScope, 'd' | 'locale'>, at: number, now = Date.now()) {
  const full = scope.d(at, { dateStyle: 'medium', timeStyle: 'short' })
  const seconds = Math.round((at - now) / 1000)
  const relative = new Intl.RelativeTimeFormat(scope.locale(), { numeric: 'auto' })
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [['second', 60], ['minute', 60], ['hour', 24], ['day', RELATIVE_WITHIN_DAYS]]
  let value = seconds
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) return { text: unit === 'second' ? relative.format(0, 'second') : relative.format(value, unit), full }
    value = Math.round(value / size)
  }
  return { text: scope.d(at, { dateStyle: 'medium' }), full }
}
