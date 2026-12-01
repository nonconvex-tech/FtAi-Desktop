import type { FeatureTrayMenu } from '@ftai/plugin-sdk/features'
import { featureKey } from '@/lib/feature-ids'
import type { FeatureRegistration, FeatureRegistry } from './features'

/**
 * 托盘（菜单栏图标）菜单：把功能注册表里插件给的托盘块（`FeatureDefinition.trayMenu`）登记进应用的托盘。
 *
 * - 功能注册时登记，块 id 是 `feature:<功能 id>`，按注册顺序排；功能撤销（停用、卸载、热替换）时随之撤销，
 *   这一块从托盘里消失、退订它的快照；同一份注册只登记一次；
 * - 主进程推回的点击由应用自己订阅（不随这里起停），按块 id 送到登记的那一份；
 * - 返回停止同步的函数：撤销全部已登记的块，不再跟随注册表。
 *
 * 由 `FeatureHost.start` 接线（与画中画的画面源同处）。
 */
export function connectFeatureTrayMenus(
  registry: FeatureRegistry,
  tray: { addTraySection(id: string, menu: FeatureTrayMenu): () => void },
): () => void {
  // 每份注册（不是每个功能 id）登记一次：热替换是撤销旧注册、登记新注册，托盘里始终只有一份。
  const registered = new Map<FeatureRegistration, () => void>()
  let stopped = false
  function sync() {
    if (stopped) return
    const registrations = registry.store.getState().registrations
    const current = new Set(registrations)
    for (const [registration, remove] of registered) {
      if (current.has(registration)) continue
      registered.delete(registration)
      remove()
    }
    for (const registration of registrations) {
      const menu = registration.feature.trayMenu
      if (!menu || registered.has(registration)) continue
      registered.set(registration, tray.addTraySection(featureKey(registration.feature.id), menu))
    }
  }
  const unsubscribe = registry.store.subscribe(sync)
  sync()
  return () => {
    if (stopped) return
    stopped = true
    unsubscribe()
    for (const remove of registered.values()) remove()
    registered.clear()
  }
}
