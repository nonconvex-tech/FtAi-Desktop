import { createStore } from 'zustand/vanilla'
import {
  APP_NAVIGATION_RAIL_WIDTH, NAVIGATION_SIDEBAR_DEFAULT_WIDTH, NAVIGATION_SIDEBAR_MAX_WIDTH,
  NAVIGATION_SIDEBAR_MIN_WIDTH, NAVIGATION_SIDEBAR_COLLAPSE_THRESHOLD,
  contextualSidebarWidthFromStored, navigationSidebarWidthLimitFor,
} from '@/lib/app-layout'
import { logger } from '@/lib/logger'
import type { LayoutPreferencesService } from '@/services/layout-preferences.service'

const EDGE_REVEAL_WIDTH = 10
const LEAVE_BUFFER = 16

/**
 * 布局归应用实例；窗口测量只改渲染上限，用户手势才有权写偏好。
 * 窗口越过阈值时的自动开合由应用外壳统一判断（见 `resolveWindowResizeLayout`），这里只提供
 * 不写偏好的 `setAutoOpen` 和「用户这次运行里还没手动开合过」的 `autoManaged`（照 Codex）。
 * 展开左栏不撑宽窗口（照 Codex），窗口窄时压窄其余内容。
 */
export function createShellLayout(preferences?: LayoutPreferencesService) {
  let initial = { width: null as string | null, open: true }
  try { initial = preferences?.read() ?? initial }
  catch (error) { logger.warn('[react:layout] preferences unavailable', error) }
  const store = createStore(() => ({
    preferredWidth: initial.width === null ? NAVIGATION_SIDEBAR_DEFAULT_WIDTH : contextualSidebarWidthFromStored(initial.width),
    widthLimit: NAVIGATION_SIDEBAR_MAX_WIDTH, rootWidth: 0,
    available: true, open: initial.open, autoCollapsed: false, peeking: false,
  }))
  // Codex 的左栏开合不落盘、每次启动都开着；我们记住了上次关着，把它当成用户的选择，
  // 否则窗口一拉宽就会把用户关掉的左栏又弹出来。
  let disposed = false, manual = !initial.open
  let drag: { x: number; width: number; preferred: number } | undefined
  const width = () => Math.min(store.getState().preferredWidth, store.getState().widthLimit)
  function persist(run: () => void) {
    try { run() } catch (error) { logger.warn('[react:layout] saving preference failed', error) }
  }
  function updateLimit() {
    store.setState({ widthLimit: navigationSidebarWidthLimitFor(store.getState().rootWidth) })
  }
  /** 用户的开合（按钮、快捷键、拖到收起）：写偏好，之后窗口越线不再自动开合（照 Codex）。 */
  function setOpen(open: boolean) {
    const state = store.getState()
    if (disposed || !state.available) return
    if (!open) finishResize()
    manual = true
    store.setState({ open, autoCollapsed: false, peeking: false })
    persist(() => preferences?.writeOpen(open))
  }
  function finishResize() {
    if (!drag) return
    drag = undefined
    persist(() => preferences?.writeWidth(store.getState().preferredWidth + APP_NAVIGATION_RAIL_WIDTH))
  }
  return {
    store, width,
    configure(available: boolean) {
      if (disposed) return
      if (!available) finishResize()
      store.setState({ available, ...(!available ? { peeking: false } : {}) })
      updateLimit()
    },
    measure(value: number) {
      if (disposed || !Number.isFinite(value) || value <= 0) return
      const rootWidth = Math.round(value)
      if (store.getState().rootWidth === rootWidth) return
      // 先收紧上限再写宽度：订阅宽度变化的窗口越线判断读到的是同一帧的左栏状态。
      store.setState({ rootWidth, widthLimit: navigationSidebarWidthLimitFor(rootWidth) })
    },
    setOpen, toggle() { setOpen(!store.getState().open) },
    /** 窗口越过阈值时自动开合：不写偏好，也不算用户手动开合；自动收起的可以贴边窥视。 */
    setAutoOpen(open: boolean) {
      const state = store.getState()
      if (disposed || !state.available || state.open === open) return
      if (!open) finishResize()
      store.setState({ open, autoCollapsed: !open, peeking: false })
    },
    /** 用户这次运行里还没手动开合过左栏，窗口越过 720 时可以自动开合（照 Codex）。 */
    autoManaged() { return !manual },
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
