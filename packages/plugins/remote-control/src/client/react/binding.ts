import { useLayoutEffect, useSyncExternalStore } from 'react'
import { useAccount, usePermissionPreference } from '@ftai/plugin-sdk-internal/app'
import type { RemoteControlRuntime } from './runtime.ts'

/**
 * 把登录身份与默认权限交给运行时，返回快照与当前身份下的宿主状态（没登录或身份刚换时为 null）。导航栏与设置页都用它：
 * 哪个先挂上都能让运行时连上宿主；两处给的是同样的值，运行时会忽略重复的。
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
