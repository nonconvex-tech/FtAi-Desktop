import { useMemo } from 'react'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { endedInError, isUnread } from '@/lib/sidebar-sessions'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { RemoteDeviceState } from '@/services/remote-devices.service'

/** 没有远程设备功能时（应用没给）的空状态，免得条件调用 hook。 */
export const NO_REMOTE_DEVICES = createStore<{ supported: boolean | null; devices: readonly RemoteDeviceState[]; loadFailed: boolean }>(() => ({
  supported: false,
  devices: [],
  loadFailed: false
}))

/**
 * 订阅侧栏要显示的会话状态（docs/features/sidebar-session-list.md「状态优先级与宿主已读算法」）。各来源只取会影响状态的那一部分拼成签名，
 * 正文流式输出不会让整个侧栏重排；签名变了才重算。
 */
export function useSessionStates(app: ReactApplication, shell: ReactShell, ids: readonly string[]) {
  const running = useStore(app.chat.store, (state) =>
    [...state.sessions].flatMap(([id, s]) => (s.running || s.queue.running ? [id] : [])).join('\n')
  )
  const requests = useStore(app.interactions.store, (state) =>
    state.requests.map((request) => `${request.sessionId}:${request.type}`).join('\n')
  )
  const local = useStore(app.workspace.store, (state) =>
    [...state.sessions.values()]
      .flatMap((s) => {
        const unread = isUnread(s.readState), error = endedInError(s.readState) || !!s.worktreeCreationFailure
        return unread || error ? [`${s.id}:${unread}:${error}`] : []
      })
      .join('\n')
  )
  const tabs = useStore(app.sideChats.store, (state) =>
    [...state.tabs.values()].map((tab) => `${tab.sourceId}:${tab.sessionId ?? ''}`).join('\n')
  )
  const devices = useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (state) =>
    state.devices.map((device) => `${device.serverId}:${device.status.kind}`).join('\n')
  )
  return useMemo(() => shell.sidebar.sessionStates(ids), [shell, ids, running, requests, local, tabs, devices])
}
