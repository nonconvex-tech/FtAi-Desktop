import { useLayoutEffect, useSyncExternalStore } from 'react'
import type { StatusTone } from '@ftai/plugin-sdk/app'
import { useAccount, usePermissionPreference } from '@ftai/plugin-sdk-internal/app'
import type { RemoteControlConnection } from '../host-types.ts'
import type { RemoteControlRuntime } from './runtime.ts'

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
