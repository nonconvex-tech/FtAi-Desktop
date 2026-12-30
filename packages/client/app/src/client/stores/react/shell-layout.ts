import { createStore } from 'zustand/vanilla'
import {
  NAVIGATION_SIDEBAR_DEFAULT_WIDTH, NAVIGATION_SIDEBAR_MIN_WIDTH, NAVIGATION_SIDEBAR_COLLAPSE_THRESHOLD,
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
    rootWidth: 0,
    /** 用户能拖到的最窄宽度；窗口顶部有模式切换器时更宽，见 `navigationSidebarMinWidthFor`。 */
    minWidth: NAVIGATION_SIDEBAR_MIN_WIDTH,
    available: true, open: initial.open, autoCollapsed: false, peeking: false,
  }))
  // Codex 的左栏开合不落盘、每次启动都开着；我们记住了上次关着，把它当成用户的选择，
  // 否则窗口一拉宽就会把用户关掉的左栏又弹出来。
  let disposed = false, manual = !initial.open
  let drag: { x: number; width: number; preferred: number } | undefined
  // 上限由窗口宽度派生，不另存一份。
  const widthLimit = () => Math.max(store.getState().minWidth, navigationSidebarWidthLimitFor(store.getState().rootWidth))
  const width = () => Math.max(store.getState().minWidth, Math.min(store.getState().preferredWidth, widthLimit()))
  function persist(run: () => void) {
    try { run() } catch (error) { logger.warn('[react:layout] saving preference failed', error) }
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
    persist(() => preferences?.writeWidth(store.getState().preferredWidth))
  }
  function beginResize(x: number) {
    const state = store.getState()
    if (disposed || !state.open || !state.available || !Number.isFinite(x)) return false
    drag = { x, width: width(), preferred: state.preferredWidth }; return true
  }
  function resize(x: number) {
    if (disposed || !drag || !Number.isFinite(x)) return false
    const next = drag.width + x - drag.x
    if (next < NAVIGATION_SIDEBAR_COLLAPSE_THRESHOLD) {
      // 过阈值是关闭意图，恢复手势开始前的偏好，不能把临时最小宽度落盘。
      store.setState({ preferredWidth: drag.preferred }); drag = undefined; setOpen(false); return false
    }
    store.setState({ preferredWidth: Math.max(store.getState().minWidth, Math.min(next, widthLimit())) })
    return true
  }
  return {
    store, width, widthLimit,
    configure(available: boolean) {
      if (disposed) return
      if (!available) finishResize()
      store.setState({ available, ...(!available ? { peeking: false } : {}) })
    },
    measure(value: number) {
      if (disposed || !Number.isFinite(value) || value <= 0) return
      const rootWidth = Math.round(value)
      if (store.getState().rootWidth === rootWidth) return
      store.setState({ rootWidth })
    },
    /** 抬高或放回最窄宽度：只影响显示，不改用户的首选宽度。 */
    setMinWidth(minWidth: number) { if (!disposed && store.getState().minWidth !== minWidth) store.setState({ minWidth }) },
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
      if (clientX >= 0 && clientX <= EDGE_REVEAL_WIDTH) store.setState({ peeking: true })
      else if (state.peeking && (clientX < 0 || clientX > width() + LEAVE_BUFFER)) store.setState({ peeking: false })
    },
    beginResize, resize,
    finishResize,
    /** 键盘调宽：一次性的完整手势（开始、位移、落盘）；不可调时什么也不做。 */
    nudge(delta: number) {
      if (!beginResize(0)) return
      resize(delta); finishResize()
    },
    dispose() { if (disposed) return; finishResize(); disposed = true; store.setState({ peeking: false }) },
  }
}
export type ShellLayout = ReturnType<typeof createShellLayout>
