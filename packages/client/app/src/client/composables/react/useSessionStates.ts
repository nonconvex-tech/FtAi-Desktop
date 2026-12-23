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
 * 会影响会话状态的各个来源。每个来源只取相关的那一部分拼成签名，正文流式输出不会让订阅方跟着重算；签名变了引用才变。
 */
function useSessionStateSources(app: ReactApplication) {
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
  return [running, requests, local, tabs, devices] as const
}

/** 订阅一批会话在侧栏上的状态。 */
export function useSessionStates(app: ReactApplication, shell: ReactShell, ids: readonly string[]) {
  const sources = useSessionStateSources(app)
  return useMemo(() => shell.sidebar.sessionStates(ids), [shell, ids, ...sources])
}

/** 订阅侧栏的列表结构（lib/sidebar-list.ts）。 */
export function useSidebarList(app: ReactApplication, shell: ReactShell) {
  const sources = useSessionStateSources(app)
  const directory = useStore(app.workspace.store, useShallow(({ sessions, sessionIds, projects, pinnedOrder, currentSessionId }) =>
    ({ sessions, sessionIds, projects, pinnedOrder, currentSessionId })
  ))
  const view = useStore(shell.sidebar.store, useShallow(({ organization, attention, attentionKept, collapsed, expansion }) =>
    ({ organization, attention, attentionKept, collapsed, expansion })
  ))
  const features = useStore(shell.features.registry.store, useShallow(({ registrations, revision }) => ({ registrations, revision })))
  return useMemo(() => shell.sidebar.list(), [shell, directory, view, features, ...sources])
}
