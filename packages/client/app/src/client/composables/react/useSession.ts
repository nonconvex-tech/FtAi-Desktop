import { useStore } from 'zustand'
import { useSubscriptionProvider, useSubscriptionProviders } from '@/lib/subscription-providers'
import { sessionModelOf } from '@/stores/react/workspace'
import type { Session } from '@/types'
import { useApplication } from './useApplication'

/** 只取会话的一部分，其他字段变了不重绘；会话不在时是 undefined。`select` 返回的引用要稳定。 */
export function useSessionValue<T>(sessionId: string, select: (session: Session) => T): T | undefined {
  const { workspace } = useApplication()
  return useStore(workspace.store, (state) => {
    const session = state.sessions.get(sessionId)
    return session && select(session)
  })
}

/** 会话此刻用的模型、所属服务商，以及这家服务商的订阅扩展；没有可用的选择时都是 undefined。 */
export function useSessionModel(sessionId: string) {
  const { workspace } = useApplication()
  const provider = useStore(workspace.store, (state) => sessionModelOf(state, sessionId).provider),
    model = useStore(workspace.store, (state) => sessionModelOf(state, sessionId).model)
  return { provider, model, subscription: useSubscriptionProvider(provider?.subscription ? provider.name : undefined) }
}

/**
 * `busy`：这一轮还没跑完。`locked`：宿主运行中固定了订阅来源，此时换不了模型；
 * 当前路由已撤下时也按会话记着的服务商判断，不能利用「暂无选择」绕开。
 */
export function useModelLock(sessionId: string) {
  const { chat } = useApplication(), subscriptions = useSubscriptionProviders()
  const busy = useStore(chat.store, (state) => {
    const session = state.sessions.get(sessionId)
    return !!(session?.running || session?.queue.running)
  })
  const device = useSessionValue(sessionId, (session) => session.device),
    chosen = useSessionValue(sessionId, (session) => session.selectedProviderName),
    { provider } = useSessionModel(sessionId)
  return { busy, locked: busy && device === undefined && (!!provider?.subscription || subscriptions.some((item) => item.provider === chosen)) }
}
