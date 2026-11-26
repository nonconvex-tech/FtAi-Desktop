import { useLayoutEffect, useMemo, useRef } from 'react'
import { useStore } from 'zustand'
import type { AppSidePanel } from '@ftai/plugin-sdk/app'
import { useShell } from './useShell'

/** 只公开插件自己的标签操作；卸载后旧 hook 句柄不再修改应用。 */
export function usePluginPanels(): AppSidePanel {
  const { panels } = useShell(),
    alive = useRef(false)
  const scopeKey = useStore(panels.store, (state) => state.scopeKey)
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [panels])
  return useMemo(
    () => ({
      scopeKey,
      openFeatureTab: (featureId, surface, data) =>
        alive.current && panels.openFeature(featureId, surface, data),
      updateFeatureTab: (featureId, tabId, update) => {
        if (alive.current) panels.updateFeature(featureId, tabId, update)
      }
    }),
    [panels, scopeKey]
  )
}
