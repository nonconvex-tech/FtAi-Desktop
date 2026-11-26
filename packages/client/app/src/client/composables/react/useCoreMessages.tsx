import { createContext, useContext, type PropsWithChildren } from 'react'
import type { MessageScope } from '@/i18n/react'
import { useMessages } from './useMessages'

const CoreMessagesContext = createContext<MessageScope | null>(null)

/** 只传递当前应用的核心文案作用域，不在组件挂载时创建另一份语言状态。 */
export function CoreMessagesProvider({ messages, children }: PropsWithChildren<{ messages: MessageScope }>) {
  return <CoreMessagesContext.Provider value={messages}>{children}</CoreMessagesContext.Provider>
}

export function useCoreMessages() {
  const messages = useContext(CoreMessagesContext)
  if (!messages) throw new Error('CoreMessagesProvider is required')
  return useMessages(messages)
}
