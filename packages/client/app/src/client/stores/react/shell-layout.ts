import { createStore } from 'zustand/vanilla'
import {
  APP_NAVIGATION_RAIL_WIDTH, APP_SHELL_RESERVED_WIDTH, AUTO_COLLAPSE_BUFFER,
  CHAT_PANE_MIN_WIDTH, NAVIGATION_SIDEBAR_DEFAULT_WIDTH, NAVIGATION_SIDEBAR_MAX_WIDTH,
  NAVIGATION_SIDEBAR_MIN_WIDTH, NAVIGATION_SIDEBAR_COLLAPSE_THRESHOLD,
  contextualSidebarWidthFromStored, navigationSidebarWidthLimitFor,
} from '@/lib/app-layout'
import { logger } from '@/lib/logger'
import type { LayoutPreferencesService } from '@/services/layout-preferences.service'

const RESTORE_HYSTERESIS = 32
const EDGE_REVEAL_WIDTH = 10
const LEAVE_BUFFER = 16

/** 布局归应用实例；窗口测量只改渲染上限，用户手势才有权写偏好。 */
export function createShellLayout(preferences?: LayoutPreferencesService, ensureWidth: (width: number) => void = () => {}) {
  let initial = { width: null as string | null, open: true }
  try { initial = preferences?.read() ?? initial }
  catch (error) { logger.warn('[react:layout] preferences unavailable', error) }
  const store = createStore(() => ({
    preferredWidth: initial.width === null ? NAVIGATION_SIDEBAR_DEFAULT_WIDTH : contextualSidebarWidthFromStored(initial.width),
    widthLimit: NAVIGATION_SIDEBAR_MAX_WIDTH, rootWidth: 0, requiredWidth: CHAT_PANE_MIN_WIDTH,
    available: true, open: initial.open, autoCollapsed: false, peeking: false,
  }))
  let disposed = false, forcedOpen = false
  let drag: { x: number; width: number; preferred: number } | undefined
  const width = () => Math.min(store.getState().preferredWidth, store.getState().widthLimit)
  function persist(run: () => void) {
    try { run() } catch (error) { logger.warn('[react:layout] saving preference failed', error) }
  }
  function evaluate(shrinking: boolean) {
    const state = store.getState()
    if (disposed || !state.available || state.rootWidth <= 0) return
    const collapseAt = state.requiredWidth + width() + APP_SHELL_RESERVED_WIDTH + AUTO_COLLAPSE_BUFFER
    if (state.open && state.rootWidth <= collapseAt) {
      if (forcedOpen && state.rootWidth >= collapseAt - AUTO_COLLAPSE_BUFFER) return
      // 打开另一块内容增加需求不等于用户缩窄窗口；只能由真实宽度变化触发收起。
      if (shrinking) {
        forcedOpen = false
        store.setState({ open: false, autoCollapsed: true, peeking: false })
      }
    } else if (state.open) forcedOpen = false
    else if (state.autoCollapsed && state.rootWidth >= collapseAt + RESTORE_HYSTERESIS) {
      store.setState({ open: true, autoCollapsed: false, peeking: false })
    }
  }
  function updateLimit() {
    const state = store.getState()
    store.setState({ widthLimit: navigationSidebarWidthLimitFor(state.rootWidth, state.requiredWidth, APP_SHELL_RESERVED_WIDTH) })
  }
  function setOpen(open: boolean) {
    const state = store.getState()
    if (disposed || !state.available) return
    if (!open) finishResize()
    forcedOpen = open
    store.setState({ open, autoCollapsed: false, peeking: false })
    persist(() => preferences?.writeOpen(open))
    if (open && state.rootWidth > 0) {
      const needed = state.requiredWidth + width() + APP_SHELL_RESERVED_WIDTH + AUTO_COLLAPSE_BUFFER
      // 显式展开必须有结果；异步撑宽期间保持展开，不自动收走其他面板。
      if (state.rootWidth <= needed) ensureWidth(needed + RESTORE_HYSTERESIS)
    }
  }
  function finishResize() {
    if (!drag) return
    drag = undefined
    persist(() => preferences?.writeWidth(store.getState().preferredWidth + APP_NAVIGATION_RAIL_WIDTH))
  }
  return {
    store, width,
    configure(available: boolean, requiredWidth: number) {
      if (disposed || !Number.isFinite(requiredWidth)) return
      if (!available) finishResize()
      store.setState({ available, requiredWidth: Math.max(CHAT_PANE_MIN_WIDTH, requiredWidth), ...(!available ? { peeking: false } : {}) })
      updateLimit(); evaluate(false)
    },
    measure(value: number) {
      if (disposed || !Number.isFinite(value) || value <= 0) return
      const before = store.getState().rootWidth, rootWidth = Math.round(value)
      if (before === rootWidth) return
      store.setState({ rootWidth }); updateLimit(); evaluate(before > 0 && rootWidth < before)
    },
    setOpen, toggle() { setOpen(!store.getState().open) },
    peek(clientX: number | null) {
      const state = store.getState()
      if (disposed) return
      if (clientX === null || !state.available || !state.autoCollapsed) { if (state.peeking) store.setState({ peeking: false }); return }
      const x = clientX - APP_NAVIGATION_RAIL_WIDTH
      if (x >= 0 && x <= EDGE_REVEAL_WIDTH) store.setState({ peeking: true })
      else if (state.peeking && (x < 0 || x > width() + LEAVE_BUFFER)) store.setState({ peeking: false })
    },
    beginResize(x: number) {
      const state = store.getState()
      if (disposed || !state.open || !state.available || !Number.isFinite(x)) return false
      drag = { x, width: width(), preferred: state.preferredWidth }; return true
    },
    resize(x: number) {
      if (disposed || !drag || !Number.isFinite(x)) return false
      const next = drag.width + x - drag.x
      if (next < NAVIGATION_SIDEBAR_COLLAPSE_THRESHOLD) {
        // 过阈值是关闭意图，恢复手势开始前的偏好，不能把临时最小宽度落盘。
        store.setState({ preferredWidth: drag.preferred }); drag = undefined; setOpen(false); return false
      }
      store.setState({ preferredWidth: Math.max(NAVIGATION_SIDEBAR_MIN_WIDTH, Math.min(next, store.getState().widthLimit)) })
      return true
    },
    finishResize,
    dispose() { if (disposed) return; finishResize(); disposed = true; store.setState({ peeking: false }) },
  }
}
export type ShellLayout = ReturnType<typeof createShellLayout>
