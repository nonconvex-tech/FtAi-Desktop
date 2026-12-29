import { useCallback, useMemo } from 'react'
import { useStore } from 'zustand'
import type { AppChat } from '@ftai/plugin-sdk/app'
import type { StartChatOptions } from '@ftai/plugin-sdk-internal/app'
import { onRemoteDevice } from '@/lib/session-location'
import { useApplication } from './useApplication'
import { useShell } from './useShell'
import { useMainSessionId } from './useMainSessionId'
import { hostSessionIdOf, useLive } from './usePluginWorkspace'

/** SDK 只读标量，不能拿内部 Session 改状态；操作按显式 id 寻址，不随当前选择漂移。 */
export function usePluginChat(): AppChat {
  const app = useApplication(), mounted = useLive()
  // 插件看到的是主列会话：已安排页里是右栏显示的那条，首页不变。
  const sessionId = useMainSessionId()
  const hostSessionId = useStore(app.workspace.store, state => {
    const session = sessionId ? state.sessions.get(sessionId) : undefined
    return hostSessionIdOf(session)
  })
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

/**
 * 从功能页新建一个还没发消息的对话并切过去。没给项目时沿用当前会话的项目；当前会话在远程设备上时（不论在不在项目里）
 * 不跟过去，新对话在本机、不带项目：功能页的数据与工具在本机。
 */
export function usePluginNewChat() {
  const app = useApplication(), shell = useShell(), mounted = useLive()
  return useCallback((projectId?: string | null) => {
    const { getSession, store } = app.workspace, current = getSession(store.getState().currentSessionId)
    const project = projectId !== undefined ? projectId : onRemoteDevice(current) ? null : current?.projectId ?? null
    if (!mounted.current || app.store.getState().phase !== 'ready' || !app.chatNavigation.newChat(project)) return null
    return store.getState().currentSessionId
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
  return useCallback((content: string, options?: StartChatOptions) => {
    if (!content.trim()) return false
    const id = newChat(options?.projectId)
    if (!id) return false
    if (options?.autoSend !== true) {
      app.composer.setText(id, content, [])
      app.threads.requestFocus(id)
      return true
    }
    const keepDraft = () => {
      // 还没开始发就被拒（比如没选模型）时没有气泡，内容留在输入框，这次点击不落空。
      if (!app.workspace.messages.get(id).length) app.composer.setText(id, content, [])
    }
    void Promise.resolve(app.composer.requestSubmit(id, { content })).then(sent => { if (!sent) keepDraft() }, keepDraft)
    return true
  }, [app, newChat])
}

/** 往指定会话的输入框里接一句话并聚焦，不发送。用户已写的内容不动，另起一行接在后面。 */
export function usePluginFillComposer() {
  const app = useApplication(), mounted = useLive()
  return useCallback((sessionId: string, text: string, paths: readonly string[] = []) => {
    if (!mounted.current || app.store.getState().phase !== 'ready' || !text.trim()) return false
    const session = app.workspace.getSession(sessionId)
    if (!session || session.archived) return false
    const draft = app.composer.draft(sessionId)?.draft ?? ''
    if (!draft.endsWith(text) && !app.composer.setText(sessionId, draft.trim() ? `${draft.trimEnd()}\n${text}` : text)) return false
    if (paths.length) {
      const { notices, messages } = app.foundation
      void app.composer.addPaths(sessionId, paths).then(notice => { if (notice) notices.showNotice('error', notice) })
        .catch(() => notices.showNotice('error', messages.t('chat.attachments.addFailed')))
    }
    app.threads.requestFocus(sessionId)
    return true
  }, [app])
}
