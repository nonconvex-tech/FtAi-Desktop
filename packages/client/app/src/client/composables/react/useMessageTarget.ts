import { useEffect } from 'react'
import { useStore } from 'zustand'
import type { Message } from '@/types'
import { findMessageTarget } from '@/lib/session-search'
import type { ReactApplication } from '@/stores/react/application'

/**
 * 打开搜索命中的会话后滚到命中的那条消息：等历史读完、所在视图显示出来再找，找到后交给「跳回引用原文」的同一条路去滚动并标出。
 * 请求只用一次；消息已经不在了（被编辑掉）就停在正常打开的位置。
 */
export function useMessageTarget(application: ReactApplication, sessionId: string | null, messages: readonly Message[], ready: boolean) {
  const { chatNavigation, quoteSources } = application
  const target = useStore(chatNavigation.store, state => state.target?.sessionId === sessionId ? state.target : null)
  useEffect(() => {
    if (!target || !ready) return
    chatNavigation.finishTarget(target)
    const found = findMessageTarget(messages, target)
    if (found) quoteSources.revealMatch(target.sessionId, found.messageId, { terms: target.terms, textIndex: found.textIndex })
  }, [target, ready, messages, chatNavigation, quoteSources])
}
