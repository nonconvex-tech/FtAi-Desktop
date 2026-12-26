import type Decimal from "decimal.js";

/** 额度金额，固定两位小数。 */
export function formatCredits(credits: Decimal, locale: string): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(credits.toNumber());
}

/** 带收支方向的额度金额。不到 0.01 的写成「<0.01」：四舍五入成 0.00 会被当成没有扣费。 */
export function formatSignedCredits(credits: Decimal, locale: string): string {
  if (credits.isZero()) return formatCredits(credits, locale);
  const amount = credits.abs(),
    sign = credits.isNegative() ? "−" : "+";
  return amount.lessThan("0.01")
    ? `${sign}<${new Intl.NumberFormat(locale).format(0.01)}`
    : sign + formatCredits(amount, locale);
}

/** 完整精度的额度，详情里用。以字符串交给 Intl：转成 number 会丢掉末尾几位；运行时支持，只是所用的类型库还没收录这种参数。 */
export function formatExactCredits(credits: Decimal, locale: string): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 20 }).format(
    credits.toFixed() as unknown as number,
  );
}

/** 完整精度、带收支方向的额度，悬停与详情里用。 */
export function formatFullCredits(credits: Decimal, locale: string): string {
  const sign = credits.isZero() ? "" : credits.isNegative() ? "−" : "+";
  return sign + formatExactCredits(credits.abs(), locale);
}
