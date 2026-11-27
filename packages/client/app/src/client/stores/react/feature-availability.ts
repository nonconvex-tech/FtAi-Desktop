import { createStore } from 'zustand/vanilla'
import type { FeatureAvailability, FeatureAvailabilityService } from '@/services/feature-availability.service'

/**
 * 受远程开关管控的一方功能行在界面的投影，按包名。不受管控的行不在表里：照常列出、不加标记。
 * 宿主停用不可用的行时注册随之撤销，这里只决定「功能与插件」页列不列它、入口旁加不加「内部」标记。
 */
export function createFeatureAvailability(service: FeatureAvailabilityService) {
  // `ready`：第一份快照到了。之前 features 为空，与「都不受管控」分不开；要按它决定连不连的（远程设备）等它
  const store = createStore(() => ({ features: {} as Readonly<Record<string, FeatureAvailability>>, ready: false }))
  let stop: (() => void) | undefined
  let disposed = false
  return {
    store,
    connect() {
      if (disposed || stop) return
      stop = service.watch(features => { if (!disposed) store.setState({ features, ready: true }) })
    },
    dispose() {
      disposed = true
      stop?.()
      stop = undefined
    },
  }
}
export type FeatureAvailabilityStore = ReturnType<typeof createFeatureAvailability>

/**
 * 能力键（不是插件行，如 Chrome 扩展的 `@ftai/browser-extension`）此刻可用：只认快照里明确可用的，缺键或快照还没到都按不可用
 * （fail-closed）。与 {@link remotelyUnavailable} 不同：插件行缺键时照常列出，能力键缺键时不开放。
 */
export const remotelyAvailable = (features: Readonly<Record<string, FeatureAvailability>>, key: string) =>
  features[key]?.available === true

/** 远程停用着：「功能与插件」页不列。 */
export const remotelyUnavailable = (features: Readonly<Record<string, FeatureAvailability>>, plugin: string) =>
  features[plugin]?.available === false

/** 配置的受众只有内部用户。标记只给内部用户看：受众之外额外放行的外部账号不显示。 */
export const remotelyInternalOnly = (features: Readonly<Record<string, FeatureAvailability>>, plugin: string) =>
  features[plugin]?.internalOnly === true
