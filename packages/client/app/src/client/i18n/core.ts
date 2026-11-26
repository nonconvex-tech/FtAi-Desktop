import { compile, createCoreContext, datetime, fallbackWithLocaleChain, number, resolveValue, translate } from '@intlify/core-base'
import type { CoreOptions, LocaleMessage } from '@intlify/core-base'
import { resolveSystemLocale, type AppLocale, type LocalePreference } from './locale'
import enUS from './messages/en-US'
import zhCN from './messages/zh-CN'

export type MessageResources = Record<AppLocale, LocaleMessage>
export interface LocaleSnapshot { preference: LocalePreference; locale: AppLocale }
export interface MessageScope {
  t(key: string, named?: Record<string, unknown>, plural?: number): string
  n(value: number, options?: Intl.NumberFormatOptions): string
  d(value: number | Date, options?: Intl.DateTimeFormatOptions): string
  locale(): AppLocale
  getSnapshot(): LocaleSnapshot
  subscribe(listener: () => void): () => void
}

/**
 * 每个应用持有语言状态，每份文案持有私有 Intlify 上下文；不把插件文案并进全局树。
 * 显式传编译器/解析器，不依赖 Intlify 的进程级默认注册。升级锁定的 11.4.6 时要重跑文案对照。
 */
export function createMessages(initial: LocalePreference = 'system') {
  let snapshot: LocaleSnapshot = { preference: initial, locale: initial === 'system' ? resolveSystemLocale() : initial }
  const listeners = new Set<() => void>()
  let disposed = false
  const getSnapshot = () => snapshot
  const subscribe = (listener: () => void) => {
    if (!disposed) listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  function scope(messages: MessageResources): MessageScope {
    // 此适配只使用语言字符串，不接受低层 API 也支持的 locale detector。
    const context = createCoreContext<string, CoreOptions<string>, MessageResources, {}, {}, string>({
      locale: snapshot.locale, fallbackLocale: false, messages,
      messageCompiler: compile, messageResolver: resolveValue, localeFallbacker: fallbackWithLocaleChain,
      missingWarn: false, fallbackWarn: false, warnHtmlMessage: false,
    })
    return {
      t(key, named = {}, plural) {
        context.locale = snapshot.locale
        return String(translate(context, key, named, plural === undefined ? {} : { plural }))
      },
      n(value, options = {}) { context.locale = snapshot.locale; return String(number(context, value, options)) },
      d(value, options = {}) { context.locale = snapshot.locale; return String(datetime(context, value, options)) },
      locale: () => snapshot.locale,
      getSnapshot, subscribe,
    }
  }
  return {
    ...scope({ 'zh-CN': zhCN, 'en-US': enUS }),
    scope,
    apply(preference: LocalePreference) {
      if (disposed) return
      const locale = preference === 'system' ? resolveSystemLocale() : preference
      // useSyncExternalStore 的快照只有真实变化时才能换引用。
      if (snapshot.preference === preference && snapshot.locale === locale) return
      snapshot = { preference, locale }
      for (const listener of listeners) listener()
    },
    dispose() { disposed = true; listeners.clear() },
  }
}
export type Messages = ReturnType<typeof createMessages>
