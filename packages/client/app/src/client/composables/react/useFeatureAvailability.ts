import { useMemo } from 'react'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { FeatureAvailability } from '@/services/feature-availability.service'
import { remotelyAvailable, remotelyInternalOnly, remotelyUnavailable } from '@/stores/react/feature-availability'
import { useApplication } from './useApplication'

const NONE = createStore(() => ({ features: {} as Readonly<Record<string, FeatureAvailability>> }))

/**
 * 远程开关在界面上的判断，按插件包名或能力键：`unavailable` 时「功能与插件」页不列这一行；
 * `available` 是能力键开不开放（缺键按不开放）；`internalMark` 时入口与页标题旁加「内部」标记，只对内部用户为真。
 */
export function useFeatureAvailability() {
  const app = useApplication()
  const features = useStore(app.featureAvailability?.store ?? NONE, state => state.features)
  const internal = useStore(app.identity, state => state.account?.internal ?? false)
  // 注册时没给插件名的（如测试里直接注册的）不受管控
  return useMemo(() => ({
    unavailable: (plugin: string | undefined) => plugin !== undefined && remotelyUnavailable(features, plugin),
    available: (key: string) => remotelyAvailable(features, key),
    internalMark: (plugin: string | undefined) => internal && plugin !== undefined && remotelyInternalOnly(features, plugin),
  }), [features, internal])
}
