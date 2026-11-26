import { createMessages, type MessageScope } from './core'
import type { LocalePreference } from './locale'

export { APP_LOCALES, isLocalePreference, type AppLocale, type LocalePreference } from './locale'

// 服务实例仍是进程级窄端口；只在调用时读取当前应用的语言，不安装监听或持有 React 状态。
const fallback = createMessages()
type ServiceMessages = Pick<MessageScope, 't' | 'locale' | 'getSnapshot'>
let current: { messages: ServiceMessages } | undefined

/** 应用卸载时归还语言桥；旧代清理不得撤掉已接手的新代。 */
export function bindServiceMessages(messages: ServiceMessages): () => void {
  const owner = { messages }
  current = owner
  return () => { if (current === owner) current = undefined }
}

/** 无应用时的纯服务翻译入口；正式应用通过 bindServiceMessages 提供实例。 */
export function applyLocale(preference: LocalePreference): void { fallback.apply(preference) }

function messages() {
  if (current) return current.messages
  // 无应用时仍正确跟随系统；此处分配的上下文没有全局监听，也不写 DOM 或持久化。
  if (fallback.getSnapshot().preference === 'system') fallback.apply('system')
  return fallback
}

export function getLocalePreference(): LocalePreference { return messages().getSnapshot().preference }
export function getEffectiveLocale() { return messages().locale() }
export function translate(key: string, params?: Record<string, unknown>): string { return messages().t(key, params) }
