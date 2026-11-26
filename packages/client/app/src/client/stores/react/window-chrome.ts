import { createStore } from 'zustand/vanilla'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import type { windowChromeService, TrafficLightGeometry } from '@/services/window-chrome.service'

export type WindowChromePort = Pick<typeof windowChromeService, 'getTrafficLightGeometry' | 'minimize' | 'toggleMaximize' | 'close' | 'isMaximized' | 'isFullscreen' | 'isFocused' | 'ensureMinWidth' | 'onFocusChanged' | 'onResized' | 'onMaximizedChanged'>

/** 窗口订阅与异步读取由 shell 持有；组件重挂不会重订阅或让旧读取覆盖新窗口状态。 */
export function createWindowChrome(service?: WindowChromePort) {
  const lifetime = createLifetime(error => logger.warn('[react:window] cleanup failed', error))
  // 原生焦点首读完成前按未聚焦处理，避免启动就误消费后台提示。
  const store = createStore(() => ({ focused: !service, fullscreen: false, maximized: false, geometry: null as TrafficLightGeometry | null }))
  let revision = 0, focusRevision = 0, geometryRevision = 0
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  const run = (action: () => Promise<unknown>) => { if (!lifetime.disposed) void action().catch(error => { if (!lifetime.disposed) logger.warn('[react:window] operation failed', error) }) }
  async function geometry() {
    if (!service) return
    const version = ++geometryRevision
    const value = await service.getTrafficLightGeometry()
    if (!lifetime.disposed && version === geometryRevision && !store.getState().fullscreen) store.setState({ geometry: value })
  }
  async function refresh() {
    if (!service || lifetime.disposed) return
    const version = ++revision
    const [fullscreen, maximized] = await Promise.all([service.isFullscreen(), service.isMaximized()])
    if (lifetime.disposed || version !== revision) return
    const wasFullscreen = store.getState().fullscreen
    store.setState({ fullscreen, maximized })
    if (fullscreen) { geometryRevision++; if (refreshTimer !== undefined) clearTimeout(refreshTimer); refreshTimer = undefined; return }
    if (wasFullscreen) {
      if (refreshTimer !== undefined) clearTimeout(refreshTimer)
      refreshTimer = undefined
      await geometry()
      // 退出全屏时系统可能尚未摆好红绿灯；只在此转换补读，普通 resize 不读中间态几何。
      if (!lifetime.disposed && version === revision) refreshTimer = setTimeout(() => { refreshTimer = undefined; run(geometry) }, 600)
    }
  }
  if (service) {
    try {
      lifetime.add(service.onFocusChanged(focused => { if (!lifetime.disposed) { focusRevision++; store.setState({ focused }) } }))
      lifetime.add(service.onResized(() => run(refresh)))
      lifetime.add(service.onMaximizedChanged(maximized => { if (!lifetime.disposed) { revision++; store.setState({ maximized }); run(refresh) } }))
      const focusVersion = focusRevision
      run(async () => { const focused = await service.isFocused(); if (!lifetime.disposed && focusVersion === focusRevision) store.setState({ focused }) })
      run(async () => { await refresh(); if (!lifetime.disposed && !store.getState().fullscreen) await geometry() })
    } catch (error) { lifetime.dispose(); logger.warn('[react:window] initialization failed', error) }
  }
  return {
    store,
    minimize() { if (service) run(() => service.minimize()) },
    toggleMaximize() { if (service) run(() => service.toggleMaximize()) },
    close() { if (service) run(() => service.close()) },
    ensureWidth(width: number) { if (service) run(() => service.ensureMinWidth(Math.ceil(width), 'left')) },
    dispose() { lifetime.dispose(); revision++; geometryRevision++; if (refreshTimer !== undefined) clearTimeout(refreshTimer); refreshTimer = undefined },
  }
}
export type ReactWindowChrome = ReturnType<typeof createWindowChrome>
