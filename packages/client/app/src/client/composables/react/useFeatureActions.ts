import { createFeatureActions } from '@/stores/react/feature-actions'
import { useLayoutEffect, useMemo, useRef } from 'react'
import { useStore } from 'zustand'
import type { FeatureActions } from '@ftai/plugin-sdk/app'
import { useApplication } from './useApplication'
import { useShell } from './useShell'

/** 句柄绑定功能注册对象；同 id 换代、组件卸载后不再导航，也不消费旧通知的点击。 */
export function useFeatureActions(featureId: string): FeatureActions {
  const app = useApplication(),
    shell = useShell(),
    mounted = useRef(false)
  const registration = useStore(shell.features.registry.store, (state) =>
    state.registrations.find(({ feature }) => feature.id === featureId),
  )
  const owner = useMemo(() => ({}), [registration])
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (registration) app.foundation.notifications.clearFeature(owner)
    }
  }, [app, registration, owner])
  return useMemo(
    () =>
      createFeatureActions(
        app,
        shell,
        registration,
        owner,
        () => mounted.current,
      ),
    [app, shell, registration, owner],
  )
}
export function useWindowFocus() {
  const shell = useShell()
  return useStore(shell.windowChrome.store, (state) => state.focused)
}
