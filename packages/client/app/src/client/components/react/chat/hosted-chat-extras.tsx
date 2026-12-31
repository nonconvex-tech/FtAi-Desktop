import { createContext, useContext, type ReactNode } from 'react'

/**
 * 托管会话视图（`SessionChat`）给对话补的内容：只对视图托管的那条会话生效，同一工作区里的侧聊、子 agent 面板不受影响。
 * `header` 画在对话开头、第一条消息之前；`replyFooter` 画在最后一条回复的正文之后、操作行之前（如回复选项）；`footer` 画在最后一条消息之后（如结束标记）；`interruptedAction` 跟在最后一条消息的中断标记后面（如「继续」）；
 * `status` 是输入框上方状态卡里的一行（如做好了什么与回复选项），给了时代替这条会话的待办清单；
 * `timestamps` 在消息上方居中常显发送时间，紧跟提问的回复不重复写。
 */
export interface HostedChatExtras {
  readonly header?: ReactNode
  readonly replyFooter?: ReactNode
  readonly footer?: ReactNode
  readonly interruptedAction?: ReactNode
  readonly status?: ReactNode
  readonly timestamps?: boolean
}

const HostedChatExtrasContext = createContext<(HostedChatExtras & { sessionId: string }) | null>(null)

export const HostedChatExtrasProvider = HostedChatExtrasContext.Provider

/** 这条会话是视图托管的那条时，取视图给的内容。 */
export function useHostedChatExtras(sessionId: string | null | undefined): HostedChatExtras | null {
  const extras = useContext(HostedChatExtrasContext)
  return extras && sessionId && extras.sessionId === sessionId ? extras : null
}
