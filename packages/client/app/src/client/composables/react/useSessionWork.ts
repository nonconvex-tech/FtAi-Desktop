import { useEffect } from 'react'
import { useStore } from 'zustand'
import { useApplication } from './useApplication'
import type { WorkState } from '@/stores/react/session-work'

const LOADING: WorkState = { connection: 'loading' }

/** 远程控制端和未创建的草稿没有工作管理协议。隐藏标签不额外维持后台订阅。 */
export function useSessionWork(sessionId: string, visible = true) {
  const { subAgents: { work }, workspace } = useApplication()
  const local = useStore(workspace.store, state => {
    const session = state.sessions.get(sessionId)
    return !!session && !session.device && !session.pending && !session.archived
  })
  useEffect(() => {
    if (visible && local) return work.retain(sessionId)
  }, [work, sessionId, visible, local])
  return useStore(work.store, state => local && visible ? state.get(sessionId) ?? LOADING : undefined)
}
