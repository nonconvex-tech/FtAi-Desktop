import { useSyncExternalStore } from 'react'
import type { MessageScope } from '@/i18n/react'

/** 显式订阅语言；命令标签等闭包取文案也由消费它们的组件调用此 hook。 */
export function useMessages(scope: MessageScope): MessageScope {
  useSyncExternalStore(scope.subscribe, scope.getSnapshot, scope.getSnapshot)
  return scope
}
