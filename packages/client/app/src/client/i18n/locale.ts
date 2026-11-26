export const APP_LOCALES = ['zh-CN', 'en-US'] as const
export type AppLocale = (typeof APP_LOCALES)[number]
export type LocalePreference = 'system' | AppLocale

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || APP_LOCALES.some(locale => locale === value)
}

/** 沿用原规则：系统语言列表包含中文即用简体中文，其余归到英文，不新增区域变体。 */
export function resolveSystemLocale(): AppLocale {
  const languages = typeof navigator === 'undefined' ? []
    : navigator.languages.length ? navigator.languages : [navigator.language]
  return languages.some(language => language.toLowerCase().startsWith('zh')) ? 'zh-CN' : 'en-US'
}
