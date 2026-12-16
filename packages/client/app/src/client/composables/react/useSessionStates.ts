import { useMemo } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { createStore } from 'zustand/vanilla'
import { endedInError, isUnread } from '@/lib/sidebar-sessions'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { RemoteDeviceState } from '@/services/remote-devices.service'

/** 没有远程设备功能时（应用没给）的空状态，免得条件调用 hook。 */
const NO_REMOTE_DEVICES = createStore<{ supported: boolean | null; devices: readonly RemoteDeviceState[]; loadFailed: boolean }>(() => ({
  supported: false,
  devices: [],
  loadFailed: false
}))

/** 订阅远程设备状态；应用没有该功能时读到空状态，调用方不必判空。 */
export function useRemoteDevicesState<T>(app: ReactApplication, select: (state: ReturnType<typeof NO_REMOTE_DEVICES.getState>) => T): T {
  return useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, select)
}

/**
 * 订阅侧栏要显示的会话状态。各来源只取会影响状态的那一部分拼成签名，
 * 正文流式输出不会让整个侧栏重排；签名变了才重算。
 */
export function useSessionStates(app: ReactApplication, shell: ReactShell, ids: readonly string[]) {
  const running = useStore(app.chat.store, useShallow((state) =>
    [...state.sessions].flatMap(([id, s]) => (s.running || s.queue.running ? [id] : []))
  ))
  const requests = useStore(app.interactions.store, useShallow((state) =>
    state.requests.map((request) => `${request.sessionId}:${request.type}`)
  ))
  const local = useStore(app.workspace.store, useShallow((state) =>
    [...state.sessions.values()].flatMap((s) => {
      const unread = isUnread(s.readState), error = endedInError(s.readState) || !!s.worktreeCreationFailure
      return unread || error ? [`${s.id}:${unread}:${error}`] : []
    })
  ))
  const tabs = useStore(app.sideChats.store, useShallow((state) =>
    [...state.tabs.values()].map((tab) => `${tab.sourceId}:${tab.sessionId ?? ''}`)
  ))
  const devices = useRemoteDevicesState(app, useShallow((state) =>
    state.devices.map((device) => `${device.serverId}:${device.status.kind}`)
  ))
  return useMemo(() => shell.sidebar.sessionStates(ids), [shell, ids, running, requests, local, tabs, devices])
}
