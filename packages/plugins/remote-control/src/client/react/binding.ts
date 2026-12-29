import { useLayoutEffect, useSyncExternalStore } from 'react'
import type { StatusTone } from '@ftai/plugin-sdk/app'
import { useAccount, usePermissionPreference } from '@ftai/plugin-sdk-internal/app'
import type { RemoteControlConnection, RemoteControlState } from '../host-types.ts'
import type { ControlSnapshot, RemoteControlRuntime } from './runtime.ts'

/** 连接态对应的状态色：设备页的状态点与徽标、导航栏入口的角标共用这一张表。 */
export const CONNECTION_TONE = {
  disabled: 'neutral',
  connecting: 'warning',
  connected: 'success',
  errored: 'danger',
  replaced: 'warning',
  paused: 'warning',
} satisfies Record<RemoteControlConnection, StatusTone>

/**
 * 把登录身份与默认权限交给运行时，返回快照与当前身份下的宿主状态（没登录或身份刚换时为 null）。
 * 导航栏、设备页、设置页与配对弹层都用它：哪个先挂上都能让运行时连上宿主，重复给的相同值运行时会忽略。
 */
export function useRemoteControl(runtime: RemoteControlRuntime) {
  const account = useAccount(),
    preference = usePermissionPreference()
  const identity = account.user ? JSON.stringify([account.user.id, account.user.activeCompanyId]) : null
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
  useLayoutEffect(() => {
    runtime.setIdentity(identity)
  }, [identity])
  useLayoutEffect(() => {
    runtime.setPreference(preference.mode, preference.ready, preference.remember)
  }, [preference])
  return { state, identity, host: state.identity === identity ? state.host : null }
}

/**
 * 等本机确认的来访配对：正要处理的一台、排在它后面的几台，以及一共几台。`request` 为 null 而 `count` 不为 0 时，
 * 都是用户放到稍后处理的。确认弹层、设备页与导航栏入口同一口径；`host` 取 {@link useRemoteControl} 给的，换了身份时为 null。
 */
export function incomingPairings(state: ControlSnapshot, host: RemoteControlState | null) {
  const request = host && state.currentPairing
  if (!request) return { request: null, queued: 0, count: host ? state.deferredPairings : 0 }
  const queued = host.pairingRequests.filter((other) => other.requestId !== request.requestId).length
  return { request, queued, count: queued + 1 }
}
