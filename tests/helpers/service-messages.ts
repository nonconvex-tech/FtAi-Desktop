import { applyLocale, getEffectiveLocale, translate } from '@/i18n'
export { applyLocale, getEffectiveLocale, getLocalePreference, type LocalePreference } from '@/i18n'

/** 协议/服务回归只需切换纯翻译端口；此读写形状承接原夹具，不持有框架响应式状态。 */
export const i18n = { global: { t: translate, locale: {
  get value() { return getEffectiveLocale() },
  set value(locale: 'zh-CN' | 'en-US') { applyLocale(locale) },
} } }
