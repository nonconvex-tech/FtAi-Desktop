import { createStore } from 'zustand/vanilla'
import type { ChatReference, MessageReferenceSelection } from '@/lib/chat-reference'
import { referenceSourceMessage } from '@/services/chat.service'
import type { ReactWorkspace } from './workspace'

/** 一次「滚到某条消息并标出其中的文字」：跳回引用原文，或定位搜索命中。由那个会话的消息列表执行，完成后清掉。 */
export interface QuoteRevealRequest {
  sessionId: string
  messageId: string
  selection?: MessageReferenceSelection
  /** 引用当时的内容，用来核对找到的确实是原文。 */
  content?: string
  /** 搜索命中：标出这些关键词。`textIndex` 是命中在助手消息的第几段正文，用户消息没有。 */
  match?: { terms: readonly string[]; textIndex?: number }
}

/** 已发送引用的查找与跳转：正文里的引用链接、已发送的引用卡片都从这里回到原文；搜索命中的定位走同一条。 */
export function createQuoteSources(workspace: ReactWorkspace, notifyMissing: () => void) {
  const store = createStore<{ request: QuoteRevealRequest | null }>(() => ({ request: null }))
  /** 会话里已发送的引用；链接里的 id 对不上（模型写错，或那条消息已被编辑掉）时为 undefined。 */
  function find(sessionId: string, referenceId: string): ChatReference | undefined {
    for (const message of workspace.messages.get(sessionId) ?? []) {
      const reference = message.references?.find(item => item.id === referenceId)
      if (reference) return reference
    }
    return undefined
  }
  return {
    store, find,
    reveal(sessionId: string, referenceId: string) {
      const reference = find(sessionId, referenceId), origin = reference?.origin
      const owner = origin?.type === 'message' ? origin.sessionId ?? sessionId : undefined
      const source = origin?.type === 'message' && owner ? referenceSourceMessage(workspace.messages.get(owner) ?? [], origin) : undefined
      if (!reference || origin?.type !== 'message' || !owner || !source) { notifyMissing(); return }
      store.setState({ request: { sessionId: owner, messageId: source.id, selection: origin.selection, content: reference.content } })
    },
    revealMatch(sessionId: string, messageId: string, match: NonNullable<QuoteRevealRequest['match']>) {
      store.setState({ request: { sessionId, messageId, match } })
    },
    finish(request: QuoteRevealRequest) { if (store.getState().request === request) store.setState({ request: null }) },
  }
}
