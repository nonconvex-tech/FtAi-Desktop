import { useMemo } from 'react'
import { useStore } from 'zustand'
import type { AppSidePanel } from '@ftai/plugin-sdk/app'
import { useShell } from './useShell'
import { useLive } from './usePluginWorkspace'

/** 只公开插件自己的标签操作；卸载后旧 hook 句柄不再修改应用。 */
export function usePluginPanels(): AppSidePanel {
  const { panels } = useShell(),
    alive = useLive()
  const scopeKey = useStore(panels.store, (state) => state.scopeKey)
  return useMemo(
    () => ({
      scopeKey,
      // 只在 SDK 边界接收旧位置参数，应用内不再传递面板位置。
      openFeatureTab: (featureId, surface = 'side', data) =>
        alive.current && (surface === 'side' || surface === 'bottom') && panels.openFeature(featureId, data),
      updateFeatureTab: (featureId, tabId, update) => {
        if (alive.current) panels.updateFeature(featureId, tabId, update)
      }
    }),
    [panels, scopeKey]
  )
}
