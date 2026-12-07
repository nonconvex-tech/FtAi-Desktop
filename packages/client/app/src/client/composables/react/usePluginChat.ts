import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useStore } from 'zustand'
import type { AppChat } from '@ftai/plugin-sdk/app'
import { useApplication } from './useApplication'
import { useShell } from './useShell'
import { useMainSessionId } from './useMainSessionId'

/** SDK 只读标量，不能拿内部 Session 改状态；操作按显式 id 寻址，不随当前选择漂移。 */
export function usePluginChat(): AppChat {
  const app = useApplication(), mounted = useRef(false)
  // 插件看到的是主列会话：已安排页里是右栏显示的那条，首页不变。
  const sessionId = useMainSessionId()
  const hostSessionId = useStore(app.workspace.store, state => {
    const session = sessionId ? state.sessions.get(sessionId) : undefined
    return session && !session.pending && !session.archived ? session.id : null
  })
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [app])
  const actions = useMemo(() => ({
    openSession: (id: string) => mounted.current && typeof id === 'string' && app.chatNavigation.openSession(id),
    async sendMessage(id: string, content: string) {
      if (!mounted.current || app.store.getState().phase !== 'ready' || typeof id !== 'string' || typeof content !== 'string' || !content.trim()) return false
      const session = app.workspace.getSession(id)
      if (!session || session.archived || (session.ephemeralKind === 'sideChat' && !app.sideChats.owns(id))) return false
      // 独立输入不消费草稿/Goal，不清除 Chrome 的人工取消；锁及历史/执行器门禁仍由 sending 负责。
      return !!await app.composer.requestSubmit(id, { content })
    },
  }), [app])
  return useMemo(() => ({ sessionId, hostSessionId, ...actions }), [sessionId, hostSessionId, actions])
}

/** 从功能页新建一个还没发消息的对话并切过去。 */
export function usePluginNewChat() {
  const app = useApplication(), shell = useShell(), mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [app, shell])
  return useCallback(() => {
    if (!mounted.current || app.store.getState().phase !== 'ready') return null
    shell.openHome()
    if (!app.chatNavigation.newChat()) return null
    return app.workspace.store.getState().currentSessionId
  }, [app, shell])
}

/**
 * 从功能页发起一个新对话。
 * 默认只把内容填入输入框并请求聚焦（`autoSend: false`），让用户审阅、补充后再按下发送，
 * 遵守「除非用户已明确知情，否则插件不得静默触发产生费用的模型调用」原则；
 * 仅当显式传入 `{ autoSend: true }` 时直接提交发送（发不出去时退回草稿，避免点击落空）。
 */
export function usePluginStartChat() {
  const app = useApplication(), newChat = usePluginNewChat()
  return useCallback((content: string, options?: { readonly autoSend?: boolean }) => {
    if (!content.trim()) return false
    const id = newChat()
    if (!id) return false
    if (options?.autoSend !== true) {
      app.composer.applyContent(id, content, [])
      app.threads.requestFocus(id)
      return true
    }
    const keepDraft = () => {
      // 还没开始发就被拒（比如没选模型）时没有气泡，内容留在输入框，这次点击不落空。
      if (!app.workspace.messages.get(id).length) app.composer.applyContent(id, content, [])
    }
    void Promise.resolve(app.composer.requestSubmit(id, { content })).then(sent => { if (!sent) keepDraft() }, keepDraft)
    return true
  }, [app, newChat])
}
